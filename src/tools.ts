import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Schema, type Context } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecorderDb } from './db.js'
import { formatLocalTime, parseMediaJson, parseTimeInput, roleLabelOf } from './extract.js'
import type { MediaManager } from './media.js'
import type { ChatRecordRow } from './types.js'

const MAX_INLINE_IMAGE_BYTES = 3_600_000
const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

// Minimal shape of Harness's optional `ctx.tools` service, avoiding a hard package dependency.
interface HarnessSessionLike {
  chat?: string
  workspace?: string
  origin?: {
    botSid?: string
    channelId?: string
    guildId?: string
  }
}

interface HarnessToolContext {
  session?: HarnessSessionLike
  signal: AbortSignal
  progress(text: string): void
}

interface HarnessToolResult {
  content: string | Array<{ type: 'text'; text: string } | { type: 'image'; url: string }>
  details?: unknown
  isError?: boolean
}

interface HarnessToolDefinition<A = any> {
  name: string
  description: string
  parameters: Schema<any, A>
  policy?: 'allow' | 'ask' | 'deny'
  readonly?: boolean
  timeout?: number
  execute(args: A, call: HarnessToolContext): Promise<HarnessToolResult>
}

interface HarnessToolsService {
  register<A>(tool: HarnessToolDefinition<A>): () => void
}

const fail = (content: string): HarnessToolResult => ({ content, isError: true })

function parseChatKey(chat?: string): { botSid?: string; channelId?: string } {
  if (!chat) return {}
  const base = chat.includes('#u:') ? chat.slice(0, chat.indexOf('#u:')) : chat
  const slash = base.indexOf('/')
  if (slash < 0) return { botSid: base || undefined }
  return {
    botSid: base.slice(0, slash) || undefined,
    channelId: base.slice(slash + 1) || undefined,
  }
}

function resolveScope(
  session: HarnessSessionLike | undefined,
  rawBot?: string,
  rawChannel?: string,
  rawPlatform?: string,
): { platform?: string; botSid?: string; channelId?: string } {
  const platform = rawPlatform?.trim() || undefined
  const parsed = parseChatKey(session?.chat)
  // When platform is explicitly passed without bot, do not restrict to the current botSid
  const botSid = rawBot?.trim() || (platform ? undefined : (session?.origin?.botSid || parsed.botSid))
  const channelId = rawChannel?.trim() || (platform ? undefined : (session?.origin?.channelId || parsed.channelId))
  return { platform, botSid, channelId }
}

function formatRecordLine(row: ChatRecordRow, includeIds: boolean, showChannel = false): string {
  const time = row.timestamp > 0 ? `[${formatLocalTime(row.timestamp)}]` : ''
  const channelTag = showChannel ? `[${row.platform}/${row.guildName || row.channelName || row.channelId}]` : ''
  const idTag = includeIds ? (row.messageId ? `#${row.messageId}` : `id:${row.id}`) : ''
  const roleTag = row.senderRole ? `[${roleLabelOf(row.senderRole)}]` : row.isSelf ? '[机器人]' : ''
  const baseAuthor = row.senderName || row.senderId || 'unknown'
  const author = includeIds && row.senderId && row.senderId !== baseAuthor
    ? `${baseAuthor}(${row.senderId})${roleTag}`
    : `${baseAuthor}${roleTag}`
  const quotePrefix = row.quoteText ? `[引用:${row.quoteText.slice(0, 60)}] ` : ''
  const mediaItems = parseMediaJson(row.mediaJson)
  const mediaTag = mediaItems.length
    ? ` {media:${mediaItems.length}${includeIds ? ` recordId=${row.id}` : ''}}`
    : ''
  const body = row.recalled ? '[已撤回]' : row.text.replace(/\s+/g, ' ').trim().slice(0, 300)
  const head = [time, channelTag, idTag, author].filter(Boolean).join(' ')
  return `- ${head}: ${quotePrefix}${body || '（空消息）'}${mediaTag}`
}

async function saveToWorkspace(workspace: string, relTarget: string, buffer: Buffer): Promise<string | { error: string }> {
  const cleaned = relTarget.trim()
  if (!cleaned || cleaned.includes('\0')) return { error: '保存路径不合法' }
  const root = await realpath(workspace)
  const full = path.resolve(root, cleaned)
  const rel = path.relative(root, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { error: `只能保存到开发区内：${cleaned}` }
  }
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, buffer)
  return rel.split(path.sep).join('/')
}

/**
 * Registers cross-protocol chat-history query & media download tools into Harness's `ctx.tools` when Harness is installed.
 */
export function registerRecorderTools(ctx: Context, db: ChatRecorderDb, media: MediaManager): void {
  ctx.inject(['tools' as never], (scope) => {
    const tools = ((scope as any).tools ?? scope.get('tools' as never)) as HarnessToolsService | undefined
    if (!tools || typeof tools.register !== 'function') return

    const add = <A>(def: HarnessToolDefinition<A>) => {
      const dispose = tools.register(def)
      scope.effect(() => () => dispose())
    }

    add({
      name: 'chat_log_query',
      description: '按协议、时间范围、群/频道或发言人查询本地持久化的跨协议聊天记录（兼容 NTQQ、QQ 官方机器人、Telegram、Discord、飞书等全部协议）。省略参数默认查当前对话；since 支持 today、yesterday、1h、24h、7d 或 YYYY-MM-DD HH:mm:ss。含媒体的消息会标注 {media:N}，传 includeIds: true 可拿到 recordId 供 chat_log_media 读取图片/文件。',
      parameters: Schema.object({
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram、discord、feishu）'),
        bot: Schema.string().description('机器人 sid，例如 qq:1905402647；省略用当前会话机器人，传 * 查全部机器人'),
        channelId: Schema.string().description('群或频道 ID；省略用当前会话频道，传 * 查全部频道'),
        senderId: Schema.string().description('可选：只查某位用户 ID 的发言'),
        senderName: Schema.string().description('可选：按发送者昵称关键字筛选'),
        since: Schema.string().description('可选：起始时间，支持 today、yesterday、1h、6h、24h、7d 或 2026-12-15 00:00:00'),
        until: Schema.string().description('可选：结束时间，格式同 since'),
        limit: Schema.natural().min(1).max(200).default(50).description('最多返回条数，默认 50，最大 200'),
        before: Schema.string().description('分页游标（上一次返回的 next，用于继续往前翻页）'),
        includeSelf: Schema.boolean().default(true).description('是否包含机器人自己的回复（默认 true）'),
        includeIds: Schema.boolean().default(false).description('是否附带消息 ID、用户 ID 和媒体 recordId（默认 false，更省篇幅）'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ platform, bot, channelId, senderId, senderName, since, until, limit, before, includeSelf, includeIds }, call) {
        const resolved = resolveScope(call.session, bot, channelId, platform)
        const sinceTs = parseTimeInput(since)
        if (since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${since}`)
        const untilTs = parseTimeInput(until)
        if (until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${until}`)
        const beforeTs = parseTimeInput(before)
        if (before?.trim() && beforeTs === undefined) return fail(`无效的分页游标 before：${before}`)

        const result = await db.query({
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          senderId: senderId?.trim() || undefined,
          senderName: senderName?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          beforeTs,
          includeSelf: includeSelf ?? true,
          limit: limit ?? 50,
        })

        if (!result.items.length) {
          return { content: '未查到符合条件的聊天记录。' }
        }
        const multiChannel = !resolved.channelId || resolved.channelId === '*'
        const header = `聊天记录（共 ${result.items.length} 条${result.next ? '，可传 before 继续往前翻页' : ''}）：`
        const lines = [header, ...result.items.map(row => formatRecordLine(row, !!includeIds, multiChannel))]
        if (result.next) lines.push('', `分页游标 next: ${result.next}`)
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_search',
      description: '按关键词搜索本地持久化的跨协议聊天记录（支持空格分隔多关键词同时匹配）。省略 channelId 默认搜当前群/会话，传 * 可跨群全局搜索。',
      parameters: Schema.object({
        keyword: Schema.string().required().min(1).max(100).description('搜索关键词（多个词用空格分隔，表示同时包含）'),
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram）'),
        bot: Schema.string().description('机器人 sid；省略用当前会话机器人，传 * 搜全部机器人'),
        channelId: Schema.string().description('群或频道 ID；省略搜当前会话，传 * 跨所有群/频道搜索'),
        senderId: Schema.string().description('可选：限定某位发言人 ID'),
        since: Schema.string().description('可选：起始时间（today、yesterday、24h、7d、YYYY-MM-DD 等）'),
        until: Schema.string().description('可选：结束时间'),
        limit: Schema.natural().min(1).max(100).default(30).description('最多返回条数，默认 30'),
        includeIds: Schema.boolean().default(false).description('是否附带消息 ID、用户 ID 和媒体 recordId'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ keyword, platform, bot, channelId, senderId, since, until, limit, includeIds }, call) {
        const resolved = resolveScope(call.session, bot, channelId, platform)
        const sinceTs = parseTimeInput(since)
        if (since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${since}`)
        const untilTs = parseTimeInput(until)
        if (until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${until}`)

        const { items, scanned } = await db.search({
          keyword,
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          senderId: senderId?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          limit: limit ?? 30,
        })
        if (!items.length) {
          return { content: `未搜到包含「${keyword.trim()}」的聊天记录（已扫描 ${scanned} 条）。` }
        }
        const multiChannel = !resolved.channelId || resolved.channelId === '*'
        const lines = [
          `包含「${keyword.trim()}」的聊天记录（命中 ${items.length} 条）：`,
          ...items.map(row => formatRecordLine(row, !!includeIds, multiChannel)),
        ]
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_channels',
      description: '列出已记录聊天记录的所有群聊/私聊频道，或查看指定群在某时间段内的消息数与发言排行（例如统计今天谁最活跃）。',
      parameters: Schema.object({
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram）'),
        bot: Schema.string().description('可选：限定机器人 sid，传 * 查全部'),
        channelId: Schema.string().description('可选：指定群/频道 ID 时，返回该频道的消息总数和活跃发言人排行'),
        since: Schema.string().description('可选：统计起始时间（如 today、24h、7d）'),
        limit: Schema.natural().min(1).max(100).default(30).description('列表模式最多返回多少个频道，默认 30'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ platform, bot, channelId, since, limit }, call) {
        const sinceTs = parseTimeInput(since)
        if (since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${since}`)

        if (channelId?.trim()) {
          const resolved = resolveScope(call.session, bot, channelId, platform)
          const stats = await db.channelStats({
            platform: resolved.platform,
            botSid: resolved.botSid,
            channelId: resolved.channelId!,
            since: sinceTs,
          })
          if (!stats.totalMessages) {
            return { content: `频道 ${resolved.channelId} 在该时间范围内暂无记录。` }
          }
          const range = stats.firstTimestamp && stats.lastTimestamp
            ? `（${formatLocalTime(stats.firstTimestamp)} ~ ${formatLocalTime(stats.lastTimestamp)}）`
            : ''
          const lines = [
            `频道 ${resolved.channelId} 聊天统计：共 ${stats.totalMessages} 条消息${range}`,
            '活跃发言排行：',
            ...stats.topSpeakers.map((s, idx) => {
              const role = s.senderRole ? `[${roleLabelOf(s.senderRole)}]` : ''
              return `${idx + 1}. ${s.senderName}${role}：${s.count} 条`
            }),
          ]
          return { content: lines.join('\n') }
        }

        const channels = await db.listChannels({
          platform: platform?.trim() || undefined,
          botSid: bot?.trim() || undefined,
          since: sinceTs,
          limit: limit ?? 30,
        })
        if (!channels.length) return { content: '当前还没有记录到任何聊天频道。' }
        const lines = [
          `已记录的聊天频道（共 ${channels.length} 个）：`,
          ...channels.map((ch) => {
            const kind = ch.scope === 'direct' ? '私聊' : ch.scope === 'channel' ? '子频道' : '群聊'
            const name = ch.name ? ` (${ch.name})` : ''
            return `- [${ch.botSid}] ${ch.channelId}${name} | ${kind} | 近期 ${ch.messageCount} 条 | 最新 ${formatLocalTime(ch.lastTimestamp)}`
          }),
        ]
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_media',
      description: '读取或下载某条历史聊天记录里的多媒体（图片/视频/语音/文件）。自动按协议处理下载（例如 NTQQ 自动刷新 rkey）；图片会自动直接回传给模型查看，也可通过 savePath 保存到开发区。',
      parameters: Schema.object({
        recordId: Schema.string().description('记录主键 id（chat_log_query 传 includeIds: true 得到的 recordId）；与 messageId 二选一'),
        messageId: Schema.string().description('原始消息 ID（如 m123）；与 recordId 二选一'),
        bot: Schema.string().description('可选：配合 messageId 使用的机器人 sid'),
        channelId: Schema.string().description('可选：配合 messageId 使用的频道 ID'),
        index: Schema.natural().default(0).description('消息内第几个媒体项（从 0 开始，默认 0）'),
        savePath: Schema.string().description('可选：将下载到的媒体保存到 Harness 开发区的相对路径，例如 media/img.png'),
      }),
      readonly: true,
      policy: 'allow',
      timeout: 60_000,
      async execute({ recordId, messageId, bot, channelId, index, savePath }, call) {
        let record: ChatRecordRow | undefined
        if (recordId?.trim()) {
          record = await db.getById(recordId.trim())
        } else if (messageId?.trim()) {
          const resolved = resolveScope(call.session, bot, channelId)
          record = await db.getByMessageId({
            botSid: resolved.botSid,
            channelId: resolved.channelId,
            messageId: messageId.trim(),
          })
        } else {
          return fail('请提供 recordId 或 messageId')
        }
        if (!record) return fail('找不到对应的聊天记录')

        const items = parseMediaJson(record.mediaJson)
        if (!items.length) return fail(`消息 ${record.id} 不包含媒体记录`)

        const mediaIdx = index ?? 0
        if (mediaIdx >= items.length) {
          return fail(`消息只有 ${items.length} 个媒体项，索引 ${mediaIdx} 超出范围`)
        }

        call.progress(`正在下载 ${record.platform} 媒体 #${mediaIdx}`)
        let downloaded
        try {
          downloaded = await media.downloadMedia(record, mediaIdx, { signal: call.signal })
        } catch (err) {
          return fail(`读取历史媒体失败：${err instanceof Error ? err.message : String(err)}`)
        }

        let savedNote = ''
        if (savePath?.trim()) {
          if (!call.session?.workspace) return fail('当前会话没有可用的开发区路径，无法保存文件')
          const saved = await saveToWorkspace(call.session.workspace, savePath, downloaded.buffer)
          if (typeof saved !== 'string') return fail(saved.error)
          savedNote = `\n已保存到开发区：${saved}`
        }

        const summary = [
          `媒体读取成功（${record.platform} / ${items[mediaIdx].kind}）`,
          `文件名：${downloaded.filename}`,
          `类型：${downloaded.mime}，大小：${downloaded.buffer.length} 字节${downloaded.fromCache ? '（来自本地缓存）' : ''}`,
        ].join('\n') + savedNote

        if (INLINE_IMAGE_MIMES.has(downloaded.mime) && downloaded.buffer.length <= MAX_INLINE_IMAGE_BYTES) {
          return {
            content: [
              { type: 'text', text: summary },
              { type: 'image', url: `data:${downloaded.mime};base64,${downloaded.buffer.toString('base64')}` },
            ],
            details: { recordId: record.id, index: mediaIdx, mime: downloaded.mime, bytes: downloaded.buffer.length },
          }
        }

        return {
          content: `${summary}${downloaded.buffer.length > MAX_INLINE_IMAGE_BYTES ? '\n（文件较大未内联给模型，可传 savePath 保存到开发区后处理）' : ''}`,
          details: { recordId: record.id, index: mediaIdx, mime: downloaded.mime, bytes: downloaded.buffer.length },
        }
      },
    })
  })
}
