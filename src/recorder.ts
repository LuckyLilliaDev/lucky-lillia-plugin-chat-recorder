import { randomUUID } from 'node:crypto'
import { h, type Bot, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import type { Config } from './config.js'
import type { ChatRecorderDb } from './db.js'
import { extractElementsSummary, extractSenderRole, scopeOfSession } from './extract.js'
import type { MediaManager } from './media.js'
import type { ChatRecordRow } from './types.js'

const SELF_ECHO_WINDOW_MS = 5_000
const SELF_ECHO_LIMIT = 100

interface RecentSelfSend {
  id: string
  botSid: string
  channelId: string
  fingerprint: string
  timestamp: number
}

function makeRecordId(botSid: string, channelId: string, messageId?: string): string {
  const cleanId = messageId?.trim() || `auto-${Date.now()}-${randomUUID().slice(0, 8)}`
  return `${botSid}::${channelId}::${cleanId}`.slice(0, 255)
}

function fingerprintOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 80)
}

export function attachRecorder(
  ctx: Context,
  db: ChatRecorderDb,
  mediaManager: MediaManager,
  state: { current: Config },
) {
  const logger = ctx.logger('chat-recorder')
  const recentSelf: RecentSelfSend[] = []

  const isIgnored = (channelId: string): boolean => {
    const list = state.current.ignoredChannels
    return list.length > 0 && list.includes(channelId)
  }

  const pruneRecentSelf = (now: number) => {
    while (recentSelf.length && (now - recentSelf[0].timestamp > SELF_ECHO_WINDOW_MS || recentSelf.length > SELF_ECHO_LIMIT)) {
      recentSelf.shift()
    }
  }

  const maybeArchiveMedia = (row: ChatRecordRow) => {
    const saveCfg = state.current.saveMedia
    if (!saveCfg || !row.mediaJson) return
    let items: Array<{ index: number; kind: string; size?: number }>
    try {
      items = JSON.parse(row.mediaJson)
    } catch {
      return
    }
    if (!Array.isArray(items) || !items.length) return
    const allowedKinds = new Set<string>(saveCfg.kinds)
    void (async () => {
      for (const item of items) {
        if (!allowedKinds.has(item.kind)) continue
        if (typeof item.size === 'number' && item.size > saveCfg.maxBytes) continue
        try {
          await mediaManager.downloadMedia(row.id, item.index, { save: true, maxBytes: saveCfg.maxBytes })
        } catch (err) {
          logger.warn(`failed to archive media #${item.index} for ${row.id}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    })()
  }

  // Captures all incoming messages, recalls, and edits across every protocol before middleware routing
  ctx.on('bot/session', (session: Session) => {
    const cfg = state.current
    if (!cfg.enabled || !session.channelId) return
    if (isIgnored(session.channelId)) return
    if (session.isDirect && !cfg.recordDirect) return
    if (!session.isDirect && !cfg.recordGroups) return

    if (session.type === 'message-deleted') {
      if (session.messageId) {
        void db.markRecalled(session.bot.sid, session.channelId, session.messageId).catch((err) => {
          logger.warn(`failed to mark recalled message: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      return
    }

    if (session.type === 'message-updated') {
      if (session.messageId) {
        const elements = session.elements?.length ? session.elements : h.parse(session.content || '')
        const extracted = extractElementsSummary(elements, session.event?.message?.quote, cfg.maxTextLength)
        if (extracted.text || extracted.media.length) {
          const mediaJson = extracted.media.length ? JSON.stringify(extracted.media) : ''
          void db.updateText(session.bot.sid, session.channelId, session.messageId, extracted.text, extracted.hasMedia, mediaJson).catch((err) => {
            logger.warn(`failed to update edited message: ${err instanceof Error ? err.message : String(err)}`)
          })
        }
      }
      return
    }

    if (session.type !== 'message-created') return
    const isSelf = !!session.userId && session.userId === session.selfId
    if (isSelf && !cfg.recordBotSelf) return

    const elements = session.elements?.length ? session.elements : h.parse(session.content || '')
    const extracted = extractElementsSummary(elements, session.event?.message?.quote, cfg.maxTextLength)
    if (!extracted.text && !extracted.hasMedia && !extracted.quoteText) return

    const senderName = String(
      session.event?.member?.nick
      || session.event?.user?.nick
      || session.event?.user?.name
      || session.userId
      || '',
    )
    const now = session.timestamp || Date.now()
    const row: ChatRecordRow = {
      id: makeRecordId(session.bot.sid, session.channelId, session.messageId),
      botSid: session.bot.sid,
      platform: session.platform,
      selfId: session.selfId,
      channelId: session.channelId,
      guildId: session.guildId || (!session.isDirect ? session.channelId : ''),
      guildName: String(session.event?.guild?.name ?? ''),
      channelName: String(session.event?.channel?.name ?? ''),
      scope: scopeOfSession(session),
      isDirect: session.isDirect,
      messageId: session.messageId || '',
      senderId: session.userId || '',
      senderName,
      senderRole: extractSenderRole(session),
      isSelf,
      quoteId: extracted.quoteId,
      quoteText: extracted.quoteText,
      text: extracted.text || (extracted.hasMedia ? '[媒体]' : ''),
      hasMedia: extracted.hasMedia,
      mediaJson: extracted.media.length ? JSON.stringify(extracted.media) : '',
      recalled: false,
      timestamp: now,
    }

    // Deduplicate platforms (e.g. NTQQ) that echo bot's own sent messages back through bot/session
    if (isSelf) {
      pruneRecentSelf(Date.now())
      const fp = fingerprintOf(row.text)
      const matchIdx = recentSelf.findIndex(item => item.botSid === row.botSid && item.channelId === row.channelId && item.fingerprint === fp)
      if (matchIdx >= 0) {
        const prev = recentSelf.splice(matchIdx, 1)[0]
        void db.replaceId(prev.id, row).catch((err) => {
          logger.warn(`failed to reconcile echoed self message: ${err instanceof Error ? err.message : String(err)}`)
        })
        return
      }
    }

    void db.save(row, cfg.maxMessagesPerChannel).then(() => {
      maybeArchiveMedia(row)
    }).catch((err) => {
      logger.warn(`failed to record incoming message: ${err instanceof Error ? err.message : String(err)}`)
    })
  })

  // Captures bot's own outgoing replies on protocols that do not echo self messages (e.g. QQ official, Telegram, Feishu)
  ctx.on('bot/before-send', async (bot: Bot, channelId: string, content: h[], next) => {
    const out = await next()
    const cfg = state.current
    if (!cfg.enabled || !cfg.recordBotSelf || !channelId || !out.length || isIgnored(channelId)) {
      return out
    }
    const isDirect = channelId.startsWith('private:')
    if (isDirect && !cfg.recordDirect) return out
    if (!isDirect && !cfg.recordGroups) return out

    const extracted = extractElementsSummary(out, undefined, cfg.maxTextLength)
    if (!extracted.text && !extracted.hasMedia) return out

    const now = Date.now()
    const id = makeRecordId(bot.sid, channelId)
    const row: ChatRecordRow = {
      id,
      botSid: bot.sid,
      platform: bot.platform,
      selfId: bot.selfId,
      channelId,
      guildId: isDirect ? '' : channelId,
      guildName: '',
      channelName: '',
      scope: isDirect ? 'direct' : 'group',
      isDirect,
      messageId: '',
      senderId: bot.selfId,
      senderName: String(bot.user?.nick || bot.user?.name || bot.selfId),
      senderRole: '',
      isSelf: true,
      quoteId: extracted.quoteId,
      quoteText: extracted.quoteText,
      text: extracted.text || '[媒体]',
      hasMedia: extracted.hasMedia,
      mediaJson: extracted.media.length ? JSON.stringify(extracted.media) : '',
      recalled: false,
      timestamp: now,
    }

    pruneRecentSelf(now)
    recentSelf.push({ id, botSid: bot.sid, channelId, fingerprint: fingerprintOf(row.text), timestamp: now })

    void db.save(row, cfg.maxMessagesPerChannel).then(() => {
      maybeArchiveMedia(row)
    }).catch((err) => {
      logger.warn(`failed to record outgoing message: ${err instanceof Error ? err.message : String(err)}`)
    })
    return out
  })
}
