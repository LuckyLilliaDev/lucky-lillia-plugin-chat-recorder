import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecordRow, ChatScope, MediaKind } from './types.js'

export const TABLE_NAME = 'chat_recorder_messages'
export type { ChatRecordRow }

interface SqliteStatementLike {
  all(...params: unknown[]): Record<string, unknown>[]
  get(...params: unknown[]): Record<string, unknown> | undefined
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike
}

interface SqliteDriverLike {
  db?: SqliteDatabaseLike
  _all?(sql: string, params?: unknown[]): Record<string, unknown>[]
  _get?(sql: string, params?: unknown[]): Record<string, unknown> | undefined
}

interface DatabaseApi {
  extend(table: string, fields: Record<string, unknown>, config?: Record<string, unknown>): void
  upsert(table: string, rows: Record<string, unknown>[], keys?: string[]): Promise<unknown>
  get<T = Record<string, unknown>>(table: string, query?: Record<string, unknown>, options?: Record<string, unknown>): Promise<T[]>
  set(table: string, query: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>
  remove(table: string, query: Record<string, unknown>): Promise<unknown>
  prepared?(): Promise<void>
  drivers?: SqliteDriverLike[]
}

export interface RecordFilterOptions {
  platform?: string
  botSid?: string
  channelId?: string
  senderId?: string
  senderName?: string
  scope?: ChatScope
  since?: number
  until?: number
  beforeTs?: number
  afterTs?: number
  includeSelf?: boolean
  hasMedia?: boolean
  mediaKind?: MediaKind
  onlyRecalled?: boolean
}

export interface QueryRecordsOptions extends RecordFilterOptions {
  order?: 'asc' | 'desc'
  limit?: number
}

export interface SearchRecordsOptions extends RecordFilterOptions {
  keyword: string
  matchMode?: 'all' | 'any'
  excludeKeyword?: string
  limit?: number
}

export interface ContextRecordsOptions {
  recordId?: string
  botSid?: string
  channelId?: string
  messageId?: string
  aroundTs?: number
  before?: number
  after?: number
}

export interface ContextRecordsResult {
  anchor?: ChatRecordRow
  quoted?: ChatRecordRow
  items: ChatRecordRow[]
}

export interface ListChannelsOptions {
  platform?: string
  botSid?: string
  scope?: ChatScope
  keyword?: string
  since?: number
  until?: number
  sortBy?: 'recent' | 'count'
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
  firstTimestamp: number
  lastTimestamp: number
  lastPreview: string
}

export interface ChannelStats {
  totalMessages: number
  topSpeakers: Array<{ senderId: string; senderName: string; senderRole: string; count: number }>
  firstTimestamp?: number
  lastTimestamp?: number
}

export type StatsGroupBy = 'speaker' | 'channel' | 'day' | 'hour' | 'platform'

export interface StatsOptions extends RecordFilterOptions {
  groupBy?: StatsGroupBy
  topN?: number
}

export interface StatsGroupRow {
  key: string
  label: string
  count: number
  meta?: Record<string, string | number | undefined>
}

export interface ChatStatsResult {
  totalMessages: number
  uniqueSpeakers: number
  uniqueChannels: number
  mediaMessages: number
  recalledMessages: number
  selfMessages: number
  firstTimestamp?: number
  lastTimestamp?: number
  groupBy?: StatsGroupBy
  groups: StatsGroupRow[]
}

export interface ExportRecordsOptions extends RecordFilterOptions {
  maxRows?: number
}

const TRIM_BATCH_INTERVAL = 50
const FALLBACK_PAGE_SIZE = 1000

const escapeLike = (raw: string): string => raw.replace(/[\\%_]/g, ch => `\\${ch}`)

function toChatRecordRow(raw: Record<string, unknown>): ChatRecordRow {
  return {
    id: String(raw.id ?? ''),
    botSid: String(raw.botSid ?? ''),
    platform: String(raw.platform ?? ''),
    selfId: String(raw.selfId ?? ''),
    channelId: String(raw.channelId ?? ''),
    guildId: String(raw.guildId ?? ''),
    guildName: String(raw.guildName ?? ''),
    channelName: String(raw.channelName ?? ''),
    scope: (raw.scope === 'direct' || raw.scope === 'channel' ? raw.scope : 'group') as ChatScope,
    isDirect: Boolean(raw.isDirect),
    messageId: String(raw.messageId ?? ''),
    senderId: String(raw.senderId ?? ''),
    senderName: String(raw.senderName ?? ''),
    senderRole: String(raw.senderRole ?? ''),
    isSelf: Boolean(raw.isSelf),
    quoteId: String(raw.quoteId ?? ''),
    quoteText: String(raw.quoteText ?? ''),
    text: String(raw.text ?? ''),
    hasMedia: Boolean(raw.hasMedia),
    mediaJson: String(raw.mediaJson ?? ''),
    recalled: Boolean(raw.recalled),
    timestamp: Number(raw.timestamp ?? 0),
  }
}

function formatDayBucket(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatHourBucket(ts: number): string {
  return String(new Date(ts).getHours()).padStart(2, '0')
}

function splitTerms(raw?: string): string[] {
  return (raw ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function rowMatchesMediaKind(row: ChatRecordRow, mediaKind?: MediaKind): boolean {
  if (!mediaKind) return true
  if (!row.hasMedia || !row.mediaJson) return false
  return row.mediaJson.includes(`"kind":"${mediaKind}"`)
}

function rowMatchesExtraFilters(row: ChatRecordRow, opts: RecordFilterOptions): boolean {
  if (opts.scope && (row.scope || (row.isDirect ? 'direct' : 'group')) !== opts.scope) return false
  if (opts.hasMedia === true && !row.hasMedia) return false
  if (opts.hasMedia === false && row.hasMedia) return false
  if (opts.mediaKind && !rowMatchesMediaKind(row, opts.mediaKind)) return false
  if (opts.onlyRecalled && !row.recalled) return false
  const nameFilter = opts.senderName?.trim().toLowerCase()
  if (nameFilter) {
    const matchName = row.senderName.toLowerCase().includes(nameFilter)
      || row.senderId.toLowerCase().includes(nameFilter)
    if (!matchName) return false
  }
  return true
}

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

  /**
   * Returns the underlying SQLite connection when running on `@cordisjs/database-sqlite`,
   * allowing true SQL COUNT/GROUP BY/LIKE pushdown with zero row-scan cap.
   */
  private async sqlite(): Promise<SqliteDatabaseLike | undefined> {
    const drivers = this.db.drivers
    if (!Array.isArray(drivers)) return undefined
    const driver = drivers.find(item => item?.db && typeof item.db.prepare === 'function')
    if (!driver?.db) return undefined
    try {
      if (typeof this.db.prepared === 'function') await this.db.prepared()
      return driver.db
    } catch {
      return undefined
    }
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

  private buildBaseQuery(opts: RecordFilterOptions): Record<string, unknown> {
    const query: Record<string, unknown> = {}
    if (opts.platform && opts.platform !== '*') query.platform = opts.platform
    if (opts.botSid && opts.botSid !== '*') query.botSid = opts.botSid
    if (opts.channelId && opts.channelId !== '*') query.channelId = opts.channelId
    if (opts.senderId) query.senderId = opts.senderId
    if (opts.scope) query.scope = opts.scope
    if (opts.includeSelf === false) query.isSelf = false
    if (opts.hasMedia === true) query.hasMedia = true
    else if (opts.hasMedia === false) query.hasMedia = false
    if (opts.mediaKind) query.hasMedia = true
    if (opts.onlyRecalled) query.recalled = true

    const tsFilter: Record<string, number> = {}
    if (opts.since !== undefined) tsFilter.$gte = opts.since
    if (opts.until !== undefined) tsFilter.$lte = opts.until
    if (opts.beforeTs !== undefined) {
      tsFilter.$lt = tsFilter.$lte !== undefined ? Math.min(opts.beforeTs, tsFilter.$lte + 1) : opts.beforeTs
      delete tsFilter.$lte
    }
    if (opts.afterTs !== undefined) {
      tsFilter.$gt = tsFilter.$gte !== undefined ? Math.max(opts.afterTs, tsFilter.$gte - 1) : opts.afterTs
      delete tsFilter.$gte
    }
    if (Object.keys(tsFilter).length) query.timestamp = tsFilter
    return query
  }

  private buildSqlWhere(
    opts: RecordFilterOptions,
    search?: { terms: string[]; matchMode: 'all' | 'any'; excludeTerms: string[] },
  ): { where: string; params: unknown[] } {
    const clauses: string[] = []
    const params: unknown[] = []

    if (opts.platform && opts.platform !== '*') {
      clauses.push('`platform` = ?')
      params.push(opts.platform)
    }
    if (opts.botSid && opts.botSid !== '*') {
      clauses.push('`botSid` = ?')
      params.push(opts.botSid)
    }
    if (opts.channelId && opts.channelId !== '*') {
      clauses.push('`channelId` = ?')
      params.push(opts.channelId)
    }
    if (opts.senderId) {
      clauses.push('`senderId` = ?')
      params.push(opts.senderId)
    }
    const nameFilter = opts.senderName?.trim().toLowerCase()
    if (nameFilter) {
      const pattern = `%${escapeLike(nameFilter)}%`
      clauses.push("(LOWER(`senderName`) LIKE ? ESCAPE '\\' OR LOWER(`senderId`) LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern)
    }
    if (opts.scope) {
      clauses.push('`scope` = ?')
      params.push(opts.scope)
    }
    if (opts.includeSelf === false) {
      clauses.push('`isSelf` = 0')
    }
    if (opts.hasMedia === true || opts.mediaKind) {
      clauses.push('`hasMedia` != 0')
    } else if (opts.hasMedia === false) {
      clauses.push('`hasMedia` = 0')
    }
    if (opts.mediaKind) {
      clauses.push("`mediaJson` LIKE ? ESCAPE '\\'")
      params.push(`%${escapeLike(`"kind":"${opts.mediaKind}"`)}%`)
    }
    if (opts.onlyRecalled) {
      clauses.push('`recalled` != 0')
    }
    if (opts.since !== undefined) {
      clauses.push('`timestamp` >= ?')
      params.push(opts.since)
    }
    if (opts.until !== undefined) {
      clauses.push('`timestamp` <= ?')
      params.push(opts.until)
    }
    if (opts.beforeTs !== undefined) {
      clauses.push('`timestamp` < ?')
      params.push(opts.beforeTs)
    }
    if (opts.afterTs !== undefined) {
      clauses.push('`timestamp` > ?')
      params.push(opts.afterTs)
    }

    if (search) {
      if (search.terms.length) {
        const termClauses: string[] = []
        for (const term of search.terms) {
          const pattern = `%${escapeLike(term)}%`
          termClauses.push("(LOWER(`text`) LIKE ? ESCAPE '\\' OR LOWER(`quoteText`) LIKE ? ESCAPE '\\' OR LOWER(`senderName`) LIKE ? ESCAPE '\\')")
          params.push(pattern, pattern, pattern)
        }
        const joiner = search.matchMode === 'any' ? ' OR ' : ' AND '
        clauses.push(`(${termClauses.join(joiner)})`)
      }
      for (const term of search.excludeTerms) {
        const pattern = `%${escapeLike(term)}%`
        clauses.push("NOT (LOWER(`text`) LIKE ? ESCAPE '\\' OR LOWER(`quoteText`) LIKE ? ESCAPE '\\')")
        params.push(pattern, pattern)
      }
    }

    return {
      where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
    }
  }

  /**
   * Streams every matching row via paginated `db.get()` when native SQLite pushdown is unavailable
   * (e.g. in-memory test database or non-SQLite drivers). No artificial 5000-row ceiling.
   */
  private async scanAllFallback(
    opts: RecordFilterOptions,
    onRow: (row: ChatRecordRow) => boolean | void,
    direction: 'asc' | 'desc' = 'desc',
  ): Promise<void> {
    const query = this.buildBaseQuery(opts)
    let offset = 0
    for (;;) {
      const batch = await this.db.get<ChatRecordRow>(TABLE_NAME, query, {
        sort: { timestamp: direction },
        offset,
        limit: FALLBACK_PAGE_SIZE,
      })
      if (!batch.length) break
      for (const row of batch) {
        if (!rowMatchesExtraFilters(row, opts)) continue
        if (onRow(row) === false) return
      }
      if (batch.length < FALLBACK_PAGE_SIZE) break
      offset += batch.length
    }
  }

  async count(opts: RecordFilterOptions = {}): Promise<number> {
    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const { where, params } = this.buildSqlWhere(opts)
      const row = sqlDb.prepare(`SELECT COUNT(*) AS cnt FROM \`${TABLE_NAME}\` ${where}`).get(...params)
      return Number(row?.cnt ?? 0)
    }
    let total = 0
    await this.scanAllFallback(opts, () => { total++ })
    return total
  }

  async query(opts: QueryRecordsOptions): Promise<{ items: ChatRecordRow[]; total: number; next?: string }> {
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50))
    const order = opts.order === 'asc' ? 'asc' : 'desc'
    const totalFilter: RecordFilterOptions = { ...opts, beforeTs: undefined, afterTs: undefined }

    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const total = await this.count(totalFilter)
      const { where, params } = this.buildSqlWhere(opts)
      const sortSql = order === 'asc' ? 'ASC' : 'DESC'
      const rawRows = sqlDb
        .prepare(`SELECT * FROM \`${TABLE_NAME}\` ${where} ORDER BY \`timestamp\` ${sortSql}, \`id\` ${sortSql} LIMIT ?`)
        .all(...params, limit + 1)
      const hasMore = rawRows.length > limit
      const slice = (hasMore ? rawRows.slice(0, limit) : rawRows).map(toChatRecordRow)
      const items = order === 'desc' ? [...slice].reverse() : slice
      const cursorTs = order === 'desc' ? items[0]?.timestamp : items.at(-1)?.timestamp
      return { items, total, next: hasMore && cursorTs ? `ts:${cursorTs}` : undefined }
    }

    const total = await this.count(totalFilter)
    const matched: ChatRecordRow[] = []
    await this.scanAllFallback(opts, (row) => {
      matched.push(row)
      if (matched.length > limit) return false
    }, order)
    const hasMore = matched.length > limit
    const slice = hasMore ? matched.slice(0, limit) : matched
    const items = order === 'desc' ? [...slice].reverse() : slice
    const cursorTs = order === 'desc' ? items[0]?.timestamp : items.at(-1)?.timestamp
    return { items, total, next: hasMore && cursorTs ? `ts:${cursorTs}` : undefined }
  }

  async search(opts: SearchRecordsOptions): Promise<{ items: ChatRecordRow[]; total: number; scanned: number; next?: string }> {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30))
    const terms = splitTerms(opts.keyword)
    if (!terms.length) return { items: [], total: 0, scanned: 0 }
    const matchMode: 'all' | 'any' = opts.matchMode === 'any' ? 'any' : 'all'
    const excludeTerms = splitTerms(opts.excludeKeyword)

    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const searchSpec = { terms, matchMode, excludeTerms }
      const totalWhere = this.buildSqlWhere({ ...opts, beforeTs: undefined, afterTs: undefined }, searchSpec)
      const totalRow = sqlDb
        .prepare(`SELECT COUNT(*) AS cnt FROM \`${TABLE_NAME}\` ${totalWhere.where}`)
        .get(...totalWhere.params)
      const total = Number(totalRow?.cnt ?? 0)

      const pageWhere = this.buildSqlWhere(opts, searchSpec)
      const rawRows = sqlDb
        .prepare(`SELECT * FROM \`${TABLE_NAME}\` ${pageWhere.where} ORDER BY \`timestamp\` DESC, \`id\` DESC LIMIT ?`)
        .all(...pageWhere.params, limit + 1)
      const hasMore = rawRows.length > limit
      const slice = (hasMore ? rawRows.slice(0, limit) : rawRows).map(toChatRecordRow)
      const items = [...slice].reverse()
      const oldest = items[0]?.timestamp
      return {
        items,
        total,
        scanned: total,
        next: hasMore && oldest ? `ts:${oldest}` : undefined,
      }
    }

    const rowMatchesKeyword = (row: ChatRecordRow) => {
      const hay = `${row.text}\n${row.quoteText}\n${row.senderName}`.toLowerCase()
      const positive = matchMode === 'any'
        ? terms.some(term => hay.includes(term))
        : terms.every(term => hay.includes(term))
      if (!positive) return false
      if (excludeTerms.length) {
        const bodyHay = `${row.text}\n${row.quoteText}`.toLowerCase()
        if (excludeTerms.some(term => bodyHay.includes(term))) return false
      }
      return true
    }

    let total = 0
    let scanned = 0
    const matched: ChatRecordRow[] = []
    await this.scanAllFallback({ ...opts, beforeTs: undefined, afterTs: undefined }, (row) => {
      scanned++
      if (!rowMatchesKeyword(row)) return
      total++
      if (opts.beforeTs !== undefined && !(row.timestamp < opts.beforeTs)) return
      if (matched.length <= limit) matched.push(row)
    }, 'desc')

    const hasMore = matched.length > limit
    const slice = hasMore ? matched.slice(0, limit) : matched
    const items = [...slice].reverse()
    const oldest = items[0]?.timestamp
    return {
      items,
      total,
      scanned,
      next: hasMore && oldest ? `ts:${oldest}` : undefined,
    }
  }

  async context(opts: ContextRecordsOptions): Promise<ContextRecordsResult> {
    const beforeCount = Math.min(50, Math.max(0, opts.before ?? 10))
    const afterCount = Math.min(50, Math.max(0, opts.after ?? 10))

    let anchor: ChatRecordRow | undefined
    if (opts.recordId?.trim()) {
      anchor = await this.getById(opts.recordId.trim())
    } else if (opts.messageId?.trim()) {
      anchor = await this.getByMessageId({
        botSid: opts.botSid,
        channelId: opts.channelId,
        messageId: opts.messageId.trim(),
      })
    }

    const botSid = anchor?.botSid ?? opts.botSid
    const channelId = anchor?.channelId ?? opts.channelId
    const centerTs = anchor?.timestamp ?? opts.aroundTs
    if (!channelId || channelId === '*' || centerTs === undefined) {
      return { anchor, items: anchor ? [anchor] : [] }
    }

    let quoted: ChatRecordRow | undefined
    if (anchor?.quoteId) {
      quoted = await this.getByMessageId({
        botSid: anchor.botSid,
        channelId: anchor.channelId,
        messageId: anchor.quoteId,
      })
    }

    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const scopeClauses = ['`channelId` = ?']
      const scopeParams: unknown[] = [channelId]
      if (botSid && botSid !== '*') {
        scopeClauses.push('`botSid` = ?')
        scopeParams.push(botSid)
      }
      const scopeSql = scopeClauses.join(' AND ')

      const beforeRows = beforeCount > 0
        ? sqlDb
          .prepare(
            anchor
              ? `SELECT * FROM \`${TABLE_NAME}\` WHERE ${scopeSql} AND (\`timestamp\` < ? OR (\`timestamp\` = ? AND \`id\` < ?)) ORDER BY \`timestamp\` DESC, \`id\` DESC LIMIT ?`
              : `SELECT * FROM \`${TABLE_NAME}\` WHERE ${scopeSql} AND \`timestamp\` <= ? ORDER BY \`timestamp\` DESC, \`id\` DESC LIMIT ?`,
          )
          .all(...(anchor ? [...scopeParams, centerTs, centerTs, anchor.id, beforeCount] : [...scopeParams, centerTs, beforeCount]))
          .map(toChatRecordRow)
          .reverse()
        : []

      const afterRows = afterCount > 0
        ? sqlDb
          .prepare(
            anchor
              ? `SELECT * FROM \`${TABLE_NAME}\` WHERE ${scopeSql} AND (\`timestamp\` > ? OR (\`timestamp\` = ? AND \`id\` > ?)) ORDER BY \`timestamp\` ASC, \`id\` ASC LIMIT ?`
              : `SELECT * FROM \`${TABLE_NAME}\` WHERE ${scopeSql} AND \`timestamp\` > ? ORDER BY \`timestamp\` ASC, \`id\` ASC LIMIT ?`,
          )
          .all(...(anchor ? [...scopeParams, centerTs, centerTs, anchor.id, afterCount] : [...scopeParams, centerTs, afterCount]))
          .map(toChatRecordRow)
        : []

      const items = anchor ? [...beforeRows, anchor, ...afterRows] : [...beforeRows, ...afterRows]
      return { anchor, quoted, items }
    }

    const channelRows: ChatRecordRow[] = []
    await this.scanAllFallback({ botSid, channelId }, (row) => {
      channelRows.push(row)
    }, 'asc')
    channelRows.sort((a, b) => (a.timestamp - b.timestamp) || a.id.localeCompare(b.id))

    if (!channelRows.length) return { anchor, quoted, items: anchor ? [anchor] : [] }
    let idx = anchor ? channelRows.findIndex(r => r.id === anchor!.id) : -1
    if (idx < 0) {
      idx = channelRows.findIndex(r => r.timestamp >= centerTs)
      if (idx < 0) idx = channelRows.length - 1
    }
    const start = Math.max(0, idx - beforeCount)
    const end = Math.min(channelRows.length, idx + afterCount + 1)
    return { anchor, quoted, items: channelRows.slice(start, end) }
  }

  async listChannels(opts: ListChannelsOptions = {}): Promise<{ items: ChannelSummary[]; totalChannels: number }> {
    const max = Math.min(100, Math.max(1, opts.limit ?? 30))
    const keyword = opts.keyword?.trim().toLowerCase()
    const sortBy = opts.sortBy === 'count' ? 'count' : 'recent'

    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const { where, params } = this.buildSqlWhere({
        platform: opts.platform,
        botSid: opts.botSid,
        scope: opts.scope,
        since: opts.since,
        until: opts.until,
      })

      const grouped = sqlDb.prepare(`
        SELECT
          \`botSid\`,
          \`platform\`,
          \`channelId\`,
          MAX(\`guildId\`) AS guildId,
          MAX(CASE WHEN \`guildName\` != '' THEN \`guildName\` ELSE NULL END) AS guildName,
          MAX(CASE WHEN \`channelName\` != '' THEN \`channelName\` ELSE NULL END) AS channelName,
          MAX(CASE WHEN \`isDirect\` != 0 AND \`isSelf\` = 0 AND \`senderName\` != '' THEN \`senderName\` ELSE NULL END) AS directName,
          MAX(\`scope\`) AS scope,
          MAX(\`isDirect\`) AS isDirect,
          COUNT(*) AS messageCount,
          MIN(\`timestamp\`) AS firstTimestamp,
          MAX(\`timestamp\`) AS lastTimestamp
        FROM \`${TABLE_NAME}\`
        ${where}
        GROUP BY \`botSid\`, \`channelId\`
      `).all(...params)

      let summaries: ChannelSummary[] = grouped.map((row) => {
        const isDirect = Boolean(row.isDirect)
        const name = String(row.guildName || row.channelName || (isDirect ? row.directName || '' : ''))
        return {
          botSid: String(row.botSid ?? ''),
          platform: String(row.platform ?? ''),
          channelId: String(row.channelId ?? ''),
          guildId: String(row.guildId ?? ''),
          name,
          scope: String(row.scope || (isDirect ? 'direct' : 'group')),
          isDirect,
          messageCount: Number(row.messageCount ?? 0),
          firstTimestamp: Number(row.firstTimestamp ?? 0),
          lastTimestamp: Number(row.lastTimestamp ?? 0),
          lastPreview: '',
        }
      })

      if (keyword) {
        summaries = summaries.filter(ch =>
          ch.channelId.toLowerCase().includes(keyword)
          || ch.name.toLowerCase().includes(keyword)
          || ch.botSid.toLowerCase().includes(keyword),
        )
      }

      summaries.sort((a, b) =>
        sortBy === 'count'
          ? (b.messageCount - a.messageCount) || (b.lastTimestamp - a.lastTimestamp)
          : (b.lastTimestamp - a.lastTimestamp) || (b.messageCount - a.messageCount),
      )

      const totalChannels = summaries.length
      const top = summaries.slice(0, max)
      const latestStmt = sqlDb.prepare(
        `SELECT \`senderName\`, \`senderId\`, \`text\` FROM \`${TABLE_NAME}\` WHERE \`botSid\` = ? AND \`channelId\` = ? ORDER BY \`timestamp\` DESC, \`id\` DESC LIMIT 1`,
      )
      for (const ch of top) {
        const last = latestStmt.get(ch.botSid, ch.channelId)
        if (last) {
          const sender = String(last.senderName || last.senderId || '')
          const text = String(last.text || '').replace(/\s+/g, ' ').slice(0, 60)
          ch.lastPreview = sender ? `${sender}: ${text}` : text
        }
      }
      return { items: top, totalChannels }
    }

    const byKey = new Map<string, ChannelSummary>()
    await this.scanAllFallback({
      platform: opts.platform,
      botSid: opts.botSid,
      scope: opts.scope,
      since: opts.since,
      until: opts.until,
    }, (row) => {
      const key = `${row.botSid}::${row.channelId}`
      const existing = byKey.get(key)
      if (!existing) {
        byKey.set(key, {
          botSid: row.botSid,
          platform: row.platform,
          channelId: row.channelId,
          guildId: row.guildId,
          name: row.guildName || row.channelName || (row.isDirect && !row.isSelf ? row.senderName : ''),
          scope: row.scope || (row.isDirect ? 'direct' : 'group'),
          isDirect: row.isDirect,
          messageCount: 1,
          firstTimestamp: row.timestamp,
          lastTimestamp: row.timestamp,
          lastPreview: `${row.senderName || row.senderId}: ${row.text.replace(/\s+/g, ' ').slice(0, 60)}`,
        })
      } else {
        existing.messageCount++
        if (row.timestamp < existing.firstTimestamp) existing.firstTimestamp = row.timestamp
        if (row.timestamp > existing.lastTimestamp) existing.lastTimestamp = row.timestamp
        if (!existing.name) {
          existing.name = row.guildName || row.channelName || (row.isDirect && !row.isSelf ? row.senderName : '')
        }
      }
    }, 'desc')

    let summaries = [...byKey.values()]
    if (keyword) {
      summaries = summaries.filter(ch =>
        ch.channelId.toLowerCase().includes(keyword)
        || ch.name.toLowerCase().includes(keyword)
        || ch.botSid.toLowerCase().includes(keyword),
      )
    }
    summaries.sort((a, b) =>
      sortBy === 'count'
        ? (b.messageCount - a.messageCount) || (b.lastTimestamp - a.lastTimestamp)
        : (b.lastTimestamp - a.lastTimestamp) || (b.messageCount - a.messageCount),
    )
    return { items: summaries.slice(0, max), totalChannels: summaries.length }
  }

  async stats(opts: StatsOptions = {}): Promise<ChatStatsResult> {
    const topN = Math.min(100, Math.max(1, opts.topN ?? 20))
    const sqlDb = await this.sqlite()

    if (sqlDb) {
      const { where, params } = this.buildSqlWhere(opts)
      const summary = sqlDb.prepare(`
        SELECT
          COUNT(*) AS totalMessages,
          COUNT(DISTINCT CASE WHEN \`senderId\` != '' THEN \`senderId\` ELSE \`senderName\` END) AS uniqueSpeakers,
          COUNT(DISTINCT \`botSid\` || '::' || \`channelId\`) AS uniqueChannels,
          COALESCE(SUM(CASE WHEN \`hasMedia\` != 0 THEN 1 ELSE 0 END), 0) AS mediaMessages,
          COALESCE(SUM(CASE WHEN \`recalled\` != 0 THEN 1 ELSE 0 END), 0) AS recalledMessages,
          COALESCE(SUM(CASE WHEN \`isSelf\` != 0 THEN 1 ELSE 0 END), 0) AS selfMessages,
          MIN(\`timestamp\`) AS firstTimestamp,
          MAX(\`timestamp\`) AS lastTimestamp
        FROM \`${TABLE_NAME}\`
        ${where}
      `).get(...params)

      const totalMessages = Number(summary?.totalMessages ?? 0)
      const result: ChatStatsResult = {
        totalMessages,
        uniqueSpeakers: Number(summary?.uniqueSpeakers ?? 0),
        uniqueChannels: Number(summary?.uniqueChannels ?? 0),
        mediaMessages: Number(summary?.mediaMessages ?? 0),
        recalledMessages: Number(summary?.recalledMessages ?? 0),
        selfMessages: Number(summary?.selfMessages ?? 0),
        firstTimestamp: summary?.firstTimestamp != null ? Number(summary.firstTimestamp) : undefined,
        lastTimestamp: summary?.lastTimestamp != null ? Number(summary.lastTimestamp) : undefined,
        groupBy: opts.groupBy,
        groups: [],
      }

      if (!totalMessages || !opts.groupBy) return result

      if (opts.groupBy === 'speaker') {
        const rows = sqlDb.prepare(`
          SELECT
            CASE WHEN \`senderId\` != '' THEN \`senderId\` ELSE \`senderName\` END AS speakerKey,
            MAX(\`senderId\`) AS senderId,
            MAX(CASE WHEN \`senderName\` != '' THEN \`senderName\` ELSE NULL END) AS senderName,
            MAX(CASE WHEN \`senderRole\` != '' THEN \`senderRole\` ELSE NULL END) AS senderRole,
            COUNT(*) AS cnt
          FROM \`${TABLE_NAME}\`
          ${where}
          GROUP BY speakerKey
          ORDER BY cnt DESC, speakerKey ASC
          LIMIT ?
        `).all(...params, topN)
        result.groups = rows.map(row => ({
          key: String(row.senderId || row.speakerKey || 'unknown'),
          label: String(row.senderName || row.senderId || 'unknown'),
          count: Number(row.cnt ?? 0),
          meta: {
            senderId: String(row.senderId || ''),
            senderRole: String(row.senderRole || ''),
          },
        }))
      } else if (opts.groupBy === 'channel') {
        const rows = sqlDb.prepare(`
          SELECT
            \`botSid\`,
            \`platform\`,
            \`channelId\`,
            MAX(CASE WHEN \`guildName\` != '' THEN \`guildName\` ELSE NULL END) AS guildName,
            MAX(CASE WHEN \`channelName\` != '' THEN \`channelName\` ELSE NULL END) AS channelName,
            MAX(CASE WHEN \`isDirect\` != 0 AND \`isSelf\` = 0 AND \`senderName\` != '' THEN \`senderName\` ELSE NULL END) AS directName,
            MAX(\`scope\`) AS scope,
            COUNT(*) AS cnt,
            MAX(\`timestamp\`) AS lastTimestamp
          FROM \`${TABLE_NAME}\`
          ${where}
          GROUP BY \`botSid\`, \`channelId\`
          ORDER BY cnt DESC, lastTimestamp DESC
          LIMIT ?
        `).all(...params, topN)
        result.groups = rows.map(row => {
          const name = String(row.guildName || row.channelName || row.directName || '')
          const channelId = String(row.channelId ?? '')
          return {
            key: `${String(row.botSid ?? '')}/${channelId}`,
            label: name ? `${channelId} (${name})` : channelId,
            count: Number(row.cnt ?? 0),
            meta: {
              botSid: String(row.botSid ?? ''),
              platform: String(row.platform ?? ''),
              channelId,
              name,
              scope: String(row.scope || 'group'),
              lastTimestamp: Number(row.lastTimestamp ?? 0),
            },
          }
        })
      } else if (opts.groupBy === 'platform') {
        const rows = sqlDb.prepare(`
          SELECT \`platform\`, COUNT(*) AS cnt
          FROM \`${TABLE_NAME}\`
          ${where}
          GROUP BY \`platform\`
          ORDER BY cnt DESC, \`platform\` ASC
          LIMIT ?
        `).all(...params, topN)
        result.groups = rows.map(row => ({
          key: String(row.platform || 'unknown'),
          label: String(row.platform || 'unknown'),
          count: Number(row.cnt ?? 0),
        }))
      } else if (opts.groupBy === 'day') {
        const rows = sqlDb.prepare(`
          SELECT strftime('%Y-%m-%d', \`timestamp\` / 1000, 'unixepoch', 'localtime') AS bucket, COUNT(*) AS cnt
          FROM \`${TABLE_NAME}\`
          ${where}
          GROUP BY bucket
          ORDER BY bucket DESC
          LIMIT ?
        `).all(...params, topN)
        result.groups = rows.reverse().map(row => ({
          key: String(row.bucket ?? ''),
          label: String(row.bucket ?? ''),
          count: Number(row.cnt ?? 0),
        }))
      } else if (opts.groupBy === 'hour') {
        const rows = sqlDb.prepare(`
          SELECT strftime('%H', \`timestamp\` / 1000, 'unixepoch', 'localtime') AS bucket, COUNT(*) AS cnt
          FROM \`${TABLE_NAME}\`
          ${where}
          GROUP BY bucket
          ORDER BY bucket ASC
        `).all(...params)
        result.groups = rows.map(row => ({
          key: String(row.bucket ?? ''),
          label: `${String(row.bucket ?? '00')}:00-${String(row.bucket ?? '00')}:59`,
          count: Number(row.cnt ?? 0),
        }))
      }

      return result
    }

    // Fallback path: paginate through every matching record without any 5000-row cap.
    let totalMessages = 0
    let mediaMessages = 0
    let recalledMessages = 0
    let selfMessages = 0
    let firstTimestamp: number | undefined
    let lastTimestamp: number | undefined
    const speakerSet = new Set<string>()
    const channelSet = new Set<string>()
    const speakerMap = new Map<string, { senderId: string; senderName: string; senderRole: string; count: number }>()
    const channelMap = new Map<string, { botSid: string; platform: string; channelId: string; name: string; scope: string; count: number; lastTimestamp: number }>()
    const bucketMap = new Map<string, number>()

    await this.scanAllFallback(opts, (row) => {
      totalMessages++
      if (row.hasMedia) mediaMessages++
      if (row.recalled) recalledMessages++
      if (row.isSelf) selfMessages++
      if (firstTimestamp === undefined || row.timestamp < firstTimestamp) firstTimestamp = row.timestamp
      if (lastTimestamp === undefined || row.timestamp > lastTimestamp) lastTimestamp = row.timestamp

      const speakerKey = row.senderId || row.senderName || 'unknown'
      speakerSet.add(speakerKey)
      const channelKey = `${row.botSid}::${row.channelId}`
      channelSet.add(channelKey)

      if (opts.groupBy === 'speaker') {
        const cur = speakerMap.get(speakerKey)
        if (!cur) {
          speakerMap.set(speakerKey, {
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
      } else if (opts.groupBy === 'channel') {
        const cur = channelMap.get(channelKey)
        const name = row.guildName || row.channelName || (row.isDirect && !row.isSelf ? row.senderName : '')
        if (!cur) {
          channelMap.set(channelKey, {
            botSid: row.botSid,
            platform: row.platform,
            channelId: row.channelId,
            name,
            scope: row.scope || (row.isDirect ? 'direct' : 'group'),
            count: 1,
            lastTimestamp: row.timestamp,
          })
        } else {
          cur.count++
          if (row.timestamp > cur.lastTimestamp) cur.lastTimestamp = row.timestamp
          if (!cur.name && name) cur.name = name
        }
      } else if (opts.groupBy === 'platform') {
        const key = row.platform || 'unknown'
        bucketMap.set(key, (bucketMap.get(key) ?? 0) + 1)
      } else if (opts.groupBy === 'day') {
        const key = formatDayBucket(row.timestamp)
        bucketMap.set(key, (bucketMap.get(key) ?? 0) + 1)
      } else if (opts.groupBy === 'hour') {
        const key = formatHourBucket(row.timestamp)
        bucketMap.set(key, (bucketMap.get(key) ?? 0) + 1)
      }
    }, 'desc')

    let groups: StatsGroupRow[] = []
    if (opts.groupBy === 'speaker') {
      groups = [...speakerMap.values()]
        .sort((a, b) => (b.count - a.count) || a.senderId.localeCompare(b.senderId))
        .slice(0, topN)
        .map(s => ({
          key: s.senderId || s.senderName,
          label: s.senderName,
          count: s.count,
          meta: { senderId: s.senderId, senderRole: s.senderRole },
        }))
    } else if (opts.groupBy === 'channel') {
      groups = [...channelMap.values()]
        .sort((a, b) => (b.count - a.count) || (b.lastTimestamp - a.lastTimestamp))
        .slice(0, topN)
        .map(ch => ({
          key: `${ch.botSid}/${ch.channelId}`,
          label: ch.name ? `${ch.channelId} (${ch.name})` : ch.channelId,
          count: ch.count,
          meta: {
            botSid: ch.botSid,
            platform: ch.platform,
            channelId: ch.channelId,
            name: ch.name,
            scope: ch.scope,
            lastTimestamp: ch.lastTimestamp,
          },
        }))
    } else if (opts.groupBy === 'platform') {
      groups = [...bucketMap.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .slice(0, topN)
        .map(([key, count]) => ({ key, label: key, count }))
    } else if (opts.groupBy === 'day') {
      groups = [...bucketMap.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, topN)
        .reverse()
        .map(([key, count]) => ({ key, label: key, count }))
    } else if (opts.groupBy === 'hour') {
      groups = [...bucketMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([key, count]) => ({ key, label: `${key}:00-${key}:59`, count }))
    }

    return {
      totalMessages,
      uniqueSpeakers: speakerSet.size,
      uniqueChannels: channelSet.size,
      mediaMessages,
      recalledMessages,
      selfMessages,
      firstTimestamp,
      lastTimestamp,
      groupBy: opts.groupBy,
      groups,
    }
  }

  async channelStats(opts: { platform?: string; botSid?: string; channelId: string; since?: number; until?: number }): Promise<ChannelStats> {
    const result = await this.stats({ ...opts, groupBy: 'speaker', topN: 15 })
    return {
      totalMessages: result.totalMessages,
      topSpeakers: result.groups.map(group => ({
        senderId: String(group.meta?.senderId || group.key),
        senderName: group.label,
        senderRole: String(group.meta?.senderRole || ''),
        count: group.count,
      })),
      firstTimestamp: result.firstTimestamp,
      lastTimestamp: result.lastTimestamp,
    }
  }

  async exportRecords(opts: ExportRecordsOptions): Promise<{ rows: ChatRecordRow[]; total: number; truncated: boolean }> {
    const maxRows = Math.min(50_000, Math.max(1, opts.maxRows ?? 5_000))
    const total = await this.count(opts)

    const sqlDb = await this.sqlite()
    if (sqlDb) {
      const { where, params } = this.buildSqlWhere(opts)
      const rawRows = sqlDb
        .prepare(`SELECT * FROM \`${TABLE_NAME}\` ${where} ORDER BY \`timestamp\` ASC, \`id\` ASC LIMIT ?`)
        .all(...params, maxRows)
      const rows = rawRows.map(toChatRecordRow)
      return { rows, total, truncated: total > rows.length }
    }

    const rows: ChatRecordRow[] = []
    await this.scanAllFallback(opts, (row) => {
      rows.push(row)
      if (rows.length >= maxRows) return false
    }, 'asc')
    return { rows, total, truncated: total > rows.length }
  }
}
