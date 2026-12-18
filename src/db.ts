import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecordRow } from './types.js'

export const TABLE_NAME = 'chat_recorder_messages'
export type { ChatRecordRow }

interface DatabaseApi {
  extend(table: string, fields: Record<string, unknown>, config?: Record<string, unknown>): void
  upsert(table: string, rows: Record<string, unknown>[], keys?: string[]): Promise<unknown>
  get<T = Record<string, unknown>>(table: string, query?: Record<string, unknown>, options?: Record<string, unknown>): Promise<T[]>
  set(table: string, query: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>
  remove(table: string, query: Record<string, unknown>): Promise<unknown>
}

export interface QueryRecordsOptions {
  platform?: string
  botSid?: string
  channelId?: string
  senderId?: string
  senderName?: string
  since?: number
  until?: number
  beforeTs?: number
  includeSelf?: boolean
  limit?: number
}

export interface SearchRecordsOptions {
  keyword: string
  platform?: string
  botSid?: string
  channelId?: string
  senderId?: string
  since?: number
  until?: number
  limit?: number
}

export interface ChannelSummary {
  botSid: string
  platform: string
  channelId: string
  guildId: string
  name: string
  scope: string
  isDirect: boolean
  messageCount: number
  lastTimestamp: number
  lastPreview: string
}

export interface ChannelStats {
  totalMessages: number
  topSpeakers: Array<{ senderId: string; senderName: string; senderRole: string; count: number }>
  firstTimestamp?: number
  lastTimestamp?: number
}

const TRIM_BATCH_INTERVAL = 50
const MAX_SCAN_ROWS = 5000

export class ChatRecorderDb {
  private readonly insertCounts = new Map<string, number>()

  constructor(private readonly ctx: Context) {
    this.db.extend(TABLE_NAME, {
      id: 'string(255)',
      botSid: 'string(64)',
      platform: 'string(32)',
      selfId: 'string(64)',
      channelId: 'string(160)',
      guildId: 'string(160)',
      guildName: 'string(255)',
      channelName: 'string(255)',
      scope: { type: 'string', length: 16, initial: 'group' },
      isDirect: { type: 'boolean', initial: false },
      messageId: 'string(192)',
      senderId: 'string(160)',
      senderName: 'string(255)',
      senderRole: 'string(32)',
      isSelf: { type: 'boolean', initial: false },
      quoteId: 'string(192)',
      quoteText: 'string(255)',
      text: 'text',
      hasMedia: { type: 'boolean', initial: false },
      mediaJson: { type: 'text', initial: '' },
      recalled: { type: 'boolean', initial: false },
      timestamp: { type: 'unsigned', initial: 0 },
    }, {
      primary: 'id',
      indexes: [
        ['botSid', 'channelId', 'timestamp'],
        ['platform', 'timestamp'],
        ['channelId', 'timestamp'],
        ['senderId', 'timestamp'],
        ['timestamp'],
      ],
    })
  }

  private get db(): DatabaseApi {
    return (this.ctx as unknown as { database?: DatabaseApi }).database
      ?? (this.ctx.get('database' as never) as unknown as DatabaseApi)
  }

  async save(row: ChatRecordRow, maxPerChannel: number): Promise<void> {
    await this.db.upsert(TABLE_NAME, [row as unknown as Record<string, unknown>], ['id'])
    if (maxPerChannel > 0) {
      const key = `${row.botSid}::${row.channelId}`
      const next = (this.insertCounts.get(key) ?? 0) + 1
      if (next >= TRIM_BATCH_INTERVAL) {
        this.insertCounts.set(key, 0)
        await this.trimChannel(row.botSid, row.channelId, maxPerChannel)
      } else {
        this.insertCounts.set(key, next)
      }
    }
  }

  async getById(id: string): Promise<ChatRecordRow | undefined> {
    if (!id.trim()) return undefined
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, { id: id.trim() }, { limit: 1 })
    return rows[0]
  }

  async getByMessageId(opts: { botSid?: string; channelId?: string; messageId: string }): Promise<ChatRecordRow | undefined> {
    const query: Record<string, unknown> = { messageId: opts.messageId.trim() }
    if (opts.botSid && opts.botSid !== '*') query.botSid = opts.botSid
    if (opts.channelId && opts.channelId !== '*') query.channelId = opts.channelId
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, query, { sort: { timestamp: 'desc' }, limit: 1 })
    return rows[0]
  }

  async updateMediaJson(id: string, mediaJson: string): Promise<void> {
    await this.db.set(TABLE_NAME, { id }, { mediaJson })
  }

  async markRecalled(botSid: string, channelId: string, messageId: string): Promise<boolean> {
    if (!messageId) return false
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, { botSid, channelId, messageId }, { limit: 1 })
    if (!rows.length) return false
    await this.db.set(TABLE_NAME, { id: rows[0].id }, { recalled: true })
    return true
  }

  async updateText(
    botSid: string,
    channelId: string,
    messageId: string,
    text: string,
    hasMedia: boolean,
    mediaJson?: string,
  ): Promise<boolean> {
    if (!messageId) return false
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, { botSid, channelId, messageId }, { limit: 1 })
    if (!rows.length) return false
    const patch: Record<string, unknown> = { text, hasMedia }
    if (mediaJson !== undefined) patch.mediaJson = mediaJson
    await this.db.set(TABLE_NAME, { id: rows[0].id }, patch)
    return true
  }

  async replaceId(oldId: string, updated: ChatRecordRow): Promise<void> {
    if (oldId !== updated.id) {
      await this.db.remove(TABLE_NAME, { id: oldId })
    }
    await this.db.upsert(TABLE_NAME, [updated as unknown as Record<string, unknown>], ['id'])
  }

  async trimChannel(botSid: string, channelId: string, maxPerChannel: number): Promise<number> {
    if (maxPerChannel <= 0) return 0
    const overflow = await this.db.get<ChatRecordRow>(
      TABLE_NAME,
      { botSid, channelId },
      { sort: { timestamp: 'desc' }, offset: maxPerChannel, limit: 500 },
    )
    if (!overflow.length) return 0
    await this.db.remove(TABLE_NAME, { id: { $in: overflow.map(r => r.id) } })
    return overflow.length
  }

  async pruneOlderThan(retentionDays: number): Promise<number> {
    if (retentionDays <= 0) return 0
    const cutoff = Date.now() - retentionDays * 86_400_000
    const stale = await this.db.get<ChatRecordRow>(
      TABLE_NAME,
      { timestamp: { $lt: cutoff } },
      { limit: 2000 },
    )
    if (!stale.length) return 0
    await this.db.remove(TABLE_NAME, { id: { $in: stale.map(r => r.id) } })
    return stale.length
  }

  private buildBaseQuery(opts: {
    platform?: string
    botSid?: string
    channelId?: string
    senderId?: string
    since?: number
    until?: number
    beforeTs?: number
    includeSelf?: boolean
  }): Record<string, unknown> {
    const query: Record<string, unknown> = {}
    if (opts.platform && opts.platform !== '*') query.platform = opts.platform
    if (opts.botSid && opts.botSid !== '*') query.botSid = opts.botSid
    if (opts.channelId && opts.channelId !== '*') query.channelId = opts.channelId
    if (opts.senderId) query.senderId = opts.senderId
    if (opts.includeSelf === false) query.isSelf = false

    const tsFilter: Record<string, number> = {}
    if (opts.since !== undefined) tsFilter.$gte = opts.since
    if (opts.until !== undefined) tsFilter.$lte = opts.until
    if (opts.beforeTs !== undefined) {
      tsFilter.$lt = tsFilter.$lte !== undefined ? Math.min(opts.beforeTs, tsFilter.$lte + 1) : opts.beforeTs
      delete tsFilter.$lte
    }
    if (Object.keys(tsFilter).length) query.timestamp = tsFilter
    return query
  }

  async query(opts: QueryRecordsOptions): Promise<{ items: ChatRecordRow[]; next?: string }> {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50))
    const query = this.buildBaseQuery(opts)
    const nameFilter = opts.senderName?.trim().toLowerCase()

    if (!nameFilter) {
      const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, query, {
        sort: { timestamp: 'desc' },
        limit: limit + 1,
      })
      const hasMore = rows.length > limit
      const slice = hasMore ? rows.slice(0, limit) : rows
      const items = [...slice].reverse()
      const oldest = items[0]?.timestamp
      return { items, next: hasMore && oldest ? `ts:${oldest}` : undefined }
    }

    const matched: ChatRecordRow[] = []
    let cursor = opts.beforeTs
    let scanned = 0
    while (matched.length <= limit && scanned < MAX_SCAN_ROWS) {
      const pageQuery = this.buildBaseQuery({ ...opts, beforeTs: cursor })
      const batch = await this.db.get<ChatRecordRow>(TABLE_NAME, pageQuery, {
        sort: { timestamp: 'desc' },
        limit: 400,
      })
      if (!batch.length) break
      scanned += batch.length
      for (const row of batch) {
        if (row.senderName.toLowerCase().includes(nameFilter) || row.senderId.toLowerCase().includes(nameFilter)) {
          matched.push(row)
          if (matched.length > limit) break
        }
      }
      if (batch.length < 400) break
      const lastTs = batch[batch.length - 1].timestamp
      if (cursor !== undefined && lastTs >= cursor) break
      cursor = lastTs
    }
    const hasMore = matched.length > limit
    const slice = hasMore ? matched.slice(0, limit) : matched
    const items = [...slice].reverse()
    const oldest = items[0]?.timestamp
    return { items, next: hasMore && oldest ? `ts:${oldest}` : undefined }
  }

  async search(opts: SearchRecordsOptions): Promise<{ items: ChatRecordRow[]; scanned: number }> {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30))
    const terms = opts.keyword.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return { items: [], scanned: 0 }

    const matched: ChatRecordRow[] = []
    let cursor: number | undefined
    let scanned = 0
    while (matched.length < limit && scanned < MAX_SCAN_ROWS) {
      const pageQuery = this.buildBaseQuery({
        platform: opts.platform,
        botSid: opts.botSid,
        channelId: opts.channelId,
        senderId: opts.senderId,
        since: opts.since,
        until: opts.until,
        beforeTs: cursor,
      })
      const batch = await this.db.get<ChatRecordRow>(TABLE_NAME, pageQuery, {
        sort: { timestamp: 'desc' },
        limit: 400,
      })
      if (!batch.length) break
      scanned += batch.length
      for (const row of batch) {
        const hay = `${row.text}\n${row.quoteText}\n${row.senderName}`.toLowerCase()
        if (terms.every(term => hay.includes(term))) {
          matched.push(row)
          if (matched.length >= limit) break
        }
      }
      if (batch.length < 400) break
      const lastTs = batch[batch.length - 1].timestamp
      if (cursor !== undefined && lastTs >= cursor) break
      cursor = lastTs
    }
    return { items: matched.reverse(), scanned }
  }

  async listChannels(opts: { platform?: string; botSid?: string; since?: number; limit?: number } = {}): Promise<ChannelSummary[]> {
    const query = this.buildBaseQuery({ platform: opts.platform, botSid: opts.botSid, since: opts.since })
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, query, {
      sort: { timestamp: 'desc' },
      limit: MAX_SCAN_ROWS,
    })
    const byKey = new Map<string, ChannelSummary>()
    for (const row of rows) {
      const key = `${row.botSid}::${row.channelId}`
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, {
          botSid: row.botSid,
          platform: row.platform,
          channelId: row.channelId,
          guildId: row.guildId,
          name: row.guildName || row.channelName || (row.isDirect ? row.senderName : ''),
          scope: row.scope || (row.isDirect ? 'direct' : 'group'),
          isDirect: row.isDirect,
          messageCount: 1,
          lastTimestamp: row.timestamp,
          lastPreview: `${row.senderName || row.senderId}: ${row.text.slice(0, 60)}`,
        })
      } else {
        existing.messageCount++
        if (!existing.name && (row.guildName || row.channelName)) {
          existing.name = row.guildName || row.channelName
        }
      }
    }
    const max = Math.min(100, Math.max(1, opts.limit ?? 30))
    return [...byKey.values()].sort((a, b) => b.lastTimestamp - a.lastTimestamp).slice(0, max)
  }

  async channelStats(opts: { platform?: string; botSid?: string; channelId: string; since?: number; until?: number }): Promise<ChannelStats> {
    const query = this.buildBaseQuery(opts)
    const rows = await this.db.get<ChatRecordRow>(TABLE_NAME, query, {
      sort: { timestamp: 'desc' },
      limit: MAX_SCAN_ROWS,
    })
    const speakers = new Map<string, { senderId: string; senderName: string; senderRole: string; count: number }>()
    for (const row of rows) {
      const key = row.senderId || row.senderName || 'unknown'
      const cur = speakers.get(key)
      if (!cur) {
        speakers.set(key, {
          senderId: row.senderId,
          senderName: row.senderName || row.senderId || 'unknown',
          senderRole: row.senderRole,
          count: 1,
        })
      } else {
        cur.count++
        if (row.senderName && !cur.senderName) cur.senderName = row.senderName
        if (row.senderRole && !cur.senderRole) cur.senderRole = row.senderRole
      }
    }
    return {
      totalMessages: rows.length,
      topSpeakers: [...speakers.values()].sort((a, b) => b.count - a.count).slice(0, 15),
      firstTimestamp: rows.at(-1)?.timestamp,
      lastTimestamp: rows[0]?.timestamp,
    }
  }
}
