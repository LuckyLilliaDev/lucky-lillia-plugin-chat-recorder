import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Schema, type Context } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecorderDb, StatsGroupBy } from './db.js'
import { formatLocalTime, parseMediaJson, parseTimeInput, roleLabelOf } from './extract.js'
import type { MediaManager } from './media.js'
import type { ChatRecordRow, ChatScope, MediaKind } from './types.js'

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
  defaultAll = false,
): { platform?: string; botSid?: string; channelId?: string } {
  const platform = rawPlatform?.trim() || undefined
  const parsed = parseChatKey(session?.chat)
  const sessionBot = session?.origin?.botSid || parsed.botSid
  const sessionChannel = session?.origin?.channelId || parsed.channelId

  const resolveField = (raw: string | undefined, sessionVal: string | undefined, fallbackAll: boolean) => {
    const trimmed = raw?.trim()
    if (trimmed === 'current') return sessionVal
    if (trimmed) return trimmed
    return fallbackAll ? undefined : sessionVal
  }

  const botSid = resolveField(rawBot, sessionBot, defaultAll || !!platform)
  const channelId = resolveField(rawChannel, sessionChannel, defaultAll || !!platform || rawBot?.trim() === '*')
  return { platform, botSid, channelId }
}

function normalizeScopeArg(raw?: string): ChatScope | undefined {
  if (raw === 'group' || raw === 'direct' || raw === 'channel') return raw
  return undefined
}

function normalizeMediaKindArg(raw?: string): MediaKind | undefined {
  if (raw === 'image' || raw === 'video' || raw === 'audio' || raw === 'file') return raw
  return undefined
}

function formatRecordLine(
  row: ChatRecordRow,
  includeIds: boolean,
  showChannel = false,
  maxTextLength = 300,
  marker = '-',
): string {
  const time = row.timestamp > 0 ? `[${formatLocalTime(row.timestamp)}]` : ''
  const channelTag = showChannel ? `[${row.platform}/${row.guildName || row.channelName || row.channelId}]` : ''
  const idTag = includeIds ? (row.messageId ? `#${row.messageId}` : `id:${row.id}`) : ''
  const roleTag = row.senderRole ? `[${roleLabelOf(row.senderRole)}]` : row.isSelf ? '[机器人]' : ''
  const baseAuthor = row.senderName || row.senderId || 'unknown'
  const author = includeIds && row.senderId && row.senderId !== baseAuthor
    ? `${baseAuthor}(${row.senderId})${roleTag}`
    : `${baseAuthor}${roleTag}`
  const quotePrefix = row.quoteText ? `[引用:${row.quoteText.slice(0, 80)}] ` : ''
  const mediaItems = parseMediaJson(row.mediaJson)
  const mediaKinds = mediaItems.length ? [...new Set(mediaItems.map(m => m.kind))].join(',') : ''
  const mediaTag = mediaItems.length
    ? ` {media:${mediaItems.length}${mediaKinds ? `(${mediaKinds})` : ''}${includeIds ? ` recordId=${row.id}` : ''}}`
    : ''
  const clampedMax = Math.min(4000, Math.max(50, maxTextLength || 300))
  const rawBody = row.text.replace(/\s+/g, ' ').trim()
  const truncated = rawBody.length > clampedMax ? `${rawBody.slice(0, clampedMax)}…` : rawBody
  const body = row.recalled ? (truncated ? `[已撤回] ${truncated}` : '[已撤回]') : truncated
  const head = [time, channelTag, idTag, author].filter(Boolean).join(' ')
  return `${marker} ${head}: ${quotePrefix}${body || '（空消息）'}${mediaTag}`
}

async function saveToWorkspace(workspace: string, relTarget: string, data: Buffer | string): Promise<string | { error: string }> {
  const cleaned = relTarget.trim()
  if (!cleaned || cleaned.includes('\0')) return { error: '保存路径不合法' }
  const root = await realpath(workspace)
  const full = path.resolve(root, cleaned)
  const rel = path.relative(root, full)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { error: `只能保存到开发区内：${cleaned}` }
  }
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, data)
  return rel.split(path.sep).join('/')
}

/**
 * Registers cross-protocol chat-history query, stats, context, export & media tools into `ctx.tools`.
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
      description: '按协议、时间范围、群/频道、发言人、媒体类型或撤回状态查询本地持久化的跨协议聊天记录，并返回精确匹配总条数（无 5000 上限）。省略参数默认查当前对话；since/until 支持 today、yesterday、1h、24h、7d 或 YYYY-MM-DD HH:mm:ss。含媒体的消息会标注 {media:N}，传 includeIds: true 可拿到 recordId 供 chat_log_media / chat_log_context 使用。',
      parameters: Schema.object({
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram、discord、feishu）'),
        bot: Schema.string().description('机器人 sid，例如 qq:1905402647；省略用当前会话机器人，传 * 查全部机器人'),
        channelId: Schema.string().description('群或频道 ID；省略用当前会话频道，传 * 查全部频道'),
        scope: Schema.union([Schema.const('group'), Schema.const('direct'), Schema.const('channel')]).description('可选：只查群聊(group)、私聊(direct)或子频道(channel)'),
        senderId: Schema.string().description('可选：只查某位用户 ID 的发言'),
        senderName: Schema.string().description('可选：按发送者昵称或 ID 关键字筛选（无行数上限）'),
        since: Schema.string().description('可选：起始时间，支持 today、yesterday、1h、6h、24h、7d 或 2026-12-15 00:00:00'),
        until: Schema.string().description('可选：结束时间，格式同 since'),
        hasMedia: Schema.boolean().description('可选：true 只看含图片/视频/语音/文件的消息，false 只看纯文本'),
        mediaKind: Schema.union([Schema.const('image'), Schema.const('video'), Schema.const('audio'), Schema.const('file')]).description('可选：筛选指定媒体类型（image/video/audio/file）'),
        onlyRecalled: Schema.boolean().default(false).description('可选：true 只查已被撤回的消息'),
        order: Schema.union([Schema.const('desc'), Schema.const('asc')]).default('desc').description('排序与翻页方向：desc 取最新并配合 before 往前翻（默认），asc 从起始时间正序取并配合 after 往后翻'),
        limit: Schema.natural().min(1).max(200).default(50).description('最多返回条数，默认 50，最大 200'),
        before: Schema.string().description('往前翻页游标（order=desc 时使用上一次返回的 next）'),
        after: Schema.string().description('往后翻页游标（order=asc 时使用上一次返回的 next）'),
        includeSelf: Schema.boolean().default(true).description('是否包含机器人自己的回复（默认 true）'),
        includeIds: Schema.boolean().default(false).description('是否附带消息 ID、用户 ID 和媒体 recordId（默认 false，更省篇幅）'),
        maxTextLength: Schema.natural().min(50).max(4000).default(300).description('每条消息正文最大展示字数，默认 300，查看长消息可调大至 4000'),
      }),
      readonly: true,
      policy: 'allow',
      async execute(args: {
        platform?: string
        bot?: string
        channelId?: string
        scope?: ChatScope
        senderId?: string
        senderName?: string
        since?: string
        until?: string
        hasMedia?: boolean
        mediaKind?: MediaKind
        onlyRecalled?: boolean
        order?: 'desc' | 'asc'
        limit?: number
        before?: string
        after?: string
        includeSelf?: boolean
        includeIds?: boolean
        maxTextLength?: number
      }, call) {
        const resolved = resolveScope(call.session, args.bot, args.channelId, args.platform)
        const sinceTs = parseTimeInput(args.since)
        if (args.since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${args.since}`)
        const untilTs = parseTimeInput(args.until)
        if (args.until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${args.until}`)
        const beforeTs = parseTimeInput(args.before)
        if (args.before?.trim() && beforeTs === undefined) return fail(`无效的分页游标 before：${args.before}`)
        const afterTs = parseTimeInput(args.after)
        if (args.after?.trim() && afterTs === undefined) return fail(`无效的分页游标 after：${args.after}`)

        const order = args.order === 'asc' ? 'asc' : 'desc'
        const result = await db.query({
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          scope: normalizeScopeArg(args.scope),
          senderId: args.senderId?.trim() || undefined,
          senderName: args.senderName?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          beforeTs,
          afterTs,
          includeSelf: args.includeSelf ?? true,
          hasMedia: args.hasMedia,
          mediaKind: normalizeMediaKindArg(args.mediaKind),
          onlyRecalled: !!args.onlyRecalled,
          order,
          limit: args.limit ?? 50,
        })

        if (!result.items.length) {
          return { content: `未查到符合条件的聊天记录（总匹配 ${result.total} 条）。` }
        }
        const multiChannel = !resolved.channelId || resolved.channelId === '*'
        const nextHint = result.next
          ? (order === 'asc' ? '，可传 after 继续往后翻页' : '，可传 before 继续往前翻页')
          : ''
        const header = `聊天记录（共匹配 ${result.total} 条，本次展示 ${result.items.length} 条${nextHint}）：`
        const lines = [
          header,
          ...result.items.map(row => formatRecordLine(row, !!args.includeIds, multiChannel, args.maxTextLength ?? 300)),
        ]
        if (result.next) lines.push('', `分页游标 next: ${result.next}`)
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_search',
      description: '全库搜索本地持久化的跨协议聊天记录（无 5000 条扫描上限，支持多词 AND/OR 匹配、排除词、分页和附带前后文）。省略 channelId 默认搜当前群/会话，传 * 可跨群全局搜索。',
      parameters: Schema.object({
        keyword: Schema.string().required().min(1).max(100).description('搜索关键词（多个词用空格分隔）'),
        matchMode: Schema.union([Schema.const('all'), Schema.const('any')]).default('all').description('多词匹配模式：all 同时包含全部词（默认），any 包含任意一词'),
        excludeKeyword: Schema.string().max(100).description('可选：排除包含这些词的消息（空格分隔）'),
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram）'),
        bot: Schema.string().description('机器人 sid；省略用当前会话机器人，传 * 搜全部机器人'),
        channelId: Schema.string().description('群或频道 ID；省略搜当前会话，传 * 跨所有群/频道搜索'),
        scope: Schema.union([Schema.const('group'), Schema.const('direct'), Schema.const('channel')]).description('可选：按聊天类型筛选（group/direct/channel）'),
        senderId: Schema.string().description('可选：限定某位发言人 ID'),
        senderName: Schema.string().description('可选：按发言人昵称关键字筛选'),
        since: Schema.string().description('可选：起始时间（today、yesterday、24h、7d、YYYY-MM-DD 等）'),
        until: Schema.string().description('可选：结束时间'),
        hasMedia: Schema.boolean().description('可选：是否只搜含媒体或纯文本消息'),
        mediaKind: Schema.union([Schema.const('image'), Schema.const('video'), Schema.const('audio'), Schema.const('file')]).description('可选：限定媒体类型'),
        includeSelf: Schema.boolean().default(true).description('是否包含机器人自己的回复（默认 true）'),
        before: Schema.string().description('可选：分页游标（上一次返回的 next，用于继续往前搜更早的历史）'),
        limit: Schema.natural().min(1).max(100).default(30).description('最多返回条数，默认 30'),
        contextLines: Schema.natural().min(0).max(5).default(0).description('可选：为每条命中消息自动附带前后各 N 条上下文（0-5，默认 0）'),
        includeIds: Schema.boolean().default(false).description('是否附带消息 ID、用户 ID 和媒体 recordId'),
        maxTextLength: Schema.natural().min(50).max(4000).default(300).description('每条消息正文最大展示字数，默认 300'),
      }),
      readonly: true,
      policy: 'allow',
      async execute(args: {
        keyword: string
        matchMode?: 'all' | 'any'
        excludeKeyword?: string
        platform?: string
        bot?: string
        channelId?: string
        scope?: ChatScope
        senderId?: string
        senderName?: string
        since?: string
        until?: string
        hasMedia?: boolean
        mediaKind?: MediaKind
        includeSelf?: boolean
        before?: string
        limit?: number
        contextLines?: number
        includeIds?: boolean
        maxTextLength?: number
      }, call) {
        const resolved = resolveScope(call.session, args.bot, args.channelId, args.platform)
        const sinceTs = parseTimeInput(args.since)
        if (args.since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${args.since}`)
        const untilTs = parseTimeInput(args.until)
        if (args.until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${args.until}`)
        const beforeTs = parseTimeInput(args.before)
        if (args.before?.trim() && beforeTs === undefined) return fail(`无效的分页游标 before：${args.before}`)

        const result = await db.search({
          keyword: args.keyword,
          matchMode: args.matchMode === 'any' ? 'any' : 'all',
          excludeKeyword: args.excludeKeyword?.trim() || undefined,
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          scope: normalizeScopeArg(args.scope),
          senderId: args.senderId?.trim() || undefined,
          senderName: args.senderName?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          beforeTs,
          hasMedia: args.hasMedia,
          mediaKind: normalizeMediaKindArg(args.mediaKind),
          includeSelf: args.includeSelf ?? true,
          limit: args.limit ?? 30,
        })
        if (!result.items.length) {
          return { content: `未搜到包含「${args.keyword.trim()}」的聊天记录。` }
        }
        const multiChannel = !resolved.channelId || resolved.channelId === '*'
        const maxLen = args.maxTextLength ?? 300
        const ctxLines = Math.min(5, Math.max(0, args.contextLines ?? 0))
        const header = `包含「${args.keyword.trim()}」的聊天记录（共命中 ${result.total} 条，本次展示 ${result.items.length} 条${result.next ? '，可传 before 继续往前翻页' : ''}）：`
        const lines = [header]

        if (ctxLines > 0) {
          for (const hit of result.items) {
            const around = await db.context({ recordId: hit.id, before: ctxLines, after: ctxLines })
            lines.push('')
            for (const row of around.items) {
              const marker = row.id === hit.id ? '>' : ' '
              lines.push(formatRecordLine(row, !!args.includeIds, multiChannel, maxLen, marker))
            }
          }
        } else {
          for (const row of result.items) {
            lines.push(formatRecordLine(row, !!args.includeIds, multiChannel, maxLen))
          }
        }

        if (result.next) lines.push('', `分页游标 next: ${result.next}`)
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_context',
      description: '查看某条消息或某个时间点前后的完整聊天上下文（例如用 chat_log_search 找到关键消息后，查看当时前后大家在聊什么）。若锚点消息引用了其他消息，会自动展开被引用原文。',
      parameters: Schema.object({
        recordId: Schema.string().description('记录主键 id（includeIds: true 得到的 recordId）；与 messageId、aroundTime 三选一'),
        messageId: Schema.string().description('原始消息 ID；与 recordId、aroundTime 三选一'),
        aroundTime: Schema.string().description('指定时间点（如 2026-12-20 15:30:00）；与 recordId、messageId 三选一'),
        bot: Schema.string().description('可选：配合 messageId 或 aroundTime 使用的机器人 sid'),
        channelId: Schema.string().description('可选：配合 messageId 或 aroundTime 使用的群/频道 ID'),
        before: Schema.natural().min(0).max(50).default(10).description('锚点之前取多少条消息，默认 10，最大 50'),
        after: Schema.natural().min(0).max(50).default(10).description('锚点之后取多少条消息，默认 10，最大 50'),
        includeIds: Schema.boolean().default(true).description('是否附带消息 ID、用户 ID 和媒体 recordId（默认 true）'),
        maxTextLength: Schema.natural().min(50).max(4000).default(600).description('每条消息正文最大展示字数，默认 600'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ recordId, messageId, aroundTime, bot, channelId, before, after, includeIds, maxTextLength }, call) {
        if (!recordId?.trim() && !messageId?.trim() && !aroundTime?.trim()) {
          return fail('请至少提供 recordId、messageId 或 aroundTime 之一')
        }
        const aroundTs = parseTimeInput(aroundTime)
        if (aroundTime?.trim() && aroundTs === undefined) {
          return fail(`无法识别时间点 aroundTime：${aroundTime}`)
        }
        const resolved = resolveScope(call.session, bot, channelId)
        const result = await db.context({
          recordId: recordId?.trim() || undefined,
          messageId: messageId?.trim() || undefined,
          aroundTs,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          before: before ?? 10,
          after: after ?? 10,
        })
        if (!result.items.length) {
          return { content: '未找到对应的消息或上下文记录。' }
        }
        const maxLen = maxTextLength ?? 600
        const lines: string[] = []
        const titleTarget = result.anchor
          ? `${result.anchor.guildName || result.anchor.channelName || result.anchor.channelId}`
          : `${resolved.channelId}`
        lines.push(`上下文记录（频道 ${titleTarget}，共 ${result.items.length} 条，">" 为锚点消息）：`)
        if (result.quoted) {
          lines.push(`被引用原消息：${formatRecordLine(result.quoted, !!includeIds, false, maxLen, '*')}`)
        }
        for (const row of result.items) {
          const marker = result.anchor && row.id === result.anchor.id ? '>' : '-'
          lines.push(formatRecordLine(row, !!includeIds, false, maxLen, marker))
        }
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_stats',
      description: '对本地持久化的聊天记录做全量精确统计与分布分析（走数据库 SQL 聚合，无 5000 条上限）。省略 bot/channelId 时默认统计全库所有记录；可传 channelId: "current" 或具体群号统计单个群；支持按 speaker(发言人)/channel(频道)/day(按天)/hour(按小时)/platform(按协议) 分组排行。',
      parameters: Schema.object({
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram）'),
        bot: Schema.string().description('可选：按机器人 sid 筛选；省略查全部机器人，传 current 查当前会话机器人'),
        channelId: Schema.string().description('可选：按群/频道 ID 筛选；省略查全部频道，传 current 查当前会话频道'),
        scope: Schema.union([Schema.const('group'), Schema.const('direct'), Schema.const('channel')]).description('可选：按群聊(group)、私聊(direct)或子频道(channel)筛选'),
        senderId: Schema.string().description('可选：只统计某位用户 ID 的发言'),
        senderName: Schema.string().description('可选：按发送者昵称关键字筛选'),
        since: Schema.string().description('可选：起始时间（today、yesterday、24h、7d、30d 或 YYYY-MM-DD HH:mm:ss）'),
        until: Schema.string().description('可选：结束时间'),
        includeSelf: Schema.boolean().default(true).description('是否包含机器人自己的消息（默认 true，查活跃群友排行时可设为 false）'),
        hasMedia: Schema.boolean().description('可选：只统计含媒体(true)或纯文本(false)消息'),
        onlyRecalled: Schema.boolean().default(false).description('可选：true 只统计被撤回的消息'),
        groupBy: Schema.union([Schema.const('speaker'), Schema.const('channel'), Schema.const('day'), Schema.const('hour'), Schema.const('platform')]).description('可选：分组维度（speaker 发言排行 / channel 活跃频道排行 / day 每日趋势 / hour 24小时活跃分布 / platform 协议分布）'),
        topN: Schema.natural().min(1).max(100).default(20).description('分组最多返回前 N 项（默认 20，最大 100）'),
      }),
      readonly: true,
      policy: 'allow',
      async execute(args: {
        platform?: string
        bot?: string
        channelId?: string
        scope?: ChatScope
        senderId?: string
        senderName?: string
        since?: string
        until?: string
        includeSelf?: boolean
        hasMedia?: boolean
        onlyRecalled?: boolean
        groupBy?: StatsGroupBy
        topN?: number
      }, call) {
        const resolved = resolveScope(call.session, args.bot, args.channelId, args.platform, true)
        const sinceTs = parseTimeInput(args.since)
        if (args.since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${args.since}`)
        const untilTs = parseTimeInput(args.until)
        if (args.until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${args.until}`)

        const groupBy = args.groupBy as StatsGroupBy | undefined
        const stats = await db.stats({
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          scope: normalizeScopeArg(args.scope),
          senderId: args.senderId?.trim() || undefined,
          senderName: args.senderName?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          includeSelf: args.includeSelf ?? true,
          hasMedia: args.hasMedia,
          onlyRecalled: !!args.onlyRecalled,
          groupBy,
          topN: args.topN ?? 20,
        })

        if (!stats.totalMessages) {
          return { content: '符合条件的聊天记录为 0 条。' }
        }

        const scopeLabel = [
          resolved.platform ? `协议=${resolved.platform}` : '',
          resolved.botSid && resolved.botSid !== '*' ? `机器人=${resolved.botSid}` : '',
          resolved.channelId && resolved.channelId !== '*' ? `频道=${resolved.channelId}` : '',
          args.scope ? `类型=${args.scope}` : '',
        ].filter(Boolean).join('，') || '全库'

        const timeRange = stats.firstTimestamp && stats.lastTimestamp
          ? `${formatLocalTime(stats.firstTimestamp)} ~ ${formatLocalTime(stats.lastTimestamp)}`
          : '未知'

        const lines = [
          `聊天记录统计（范围：${scopeLabel}）：`,
          `- 总消息数：${stats.totalMessages} 条`,
          `- 涉及频道：${stats.uniqueChannels} 个 | 独立发言人：${stats.uniqueSpeakers} 人`,
          `- 含媒体：${stats.mediaMessages} 条 | 已撤回：${stats.recalledMessages} 条 | 机器人自身：${stats.selfMessages} 条`,
          `- 时间跨度：${timeRange}`,
        ]

        if (groupBy && stats.groups.length) {
          const titleMap: Record<StatsGroupBy, string> = {
            speaker: '发言人排行',
            channel: '活跃频道排行',
            day: '按天消息分布',
            hour: '按小时（00-23）消息分布',
            platform: '按协议消息分布',
          }
          lines.push('', `${titleMap[groupBy]}（共 ${stats.groups.length} 项）：`)
          stats.groups.forEach((group, idx) => {
            const pct = ((group.count / stats.totalMessages) * 100).toFixed(1)
            if (groupBy === 'speaker') {
              const role = group.meta?.senderRole ? `[${roleLabelOf(String(group.meta.senderRole))}]` : ''
              const idSuffix = group.meta?.senderId && group.meta.senderId !== group.label ? `(${group.meta.senderId})` : ''
              lines.push(`${idx + 1}. ${group.label}${idSuffix}${role}：${group.count} 条（${pct}%）`)
            } else if (groupBy === 'channel') {
              const botTag = group.meta?.botSid ? `[${group.meta.botSid}] ` : ''
              lines.push(`${idx + 1}. ${botTag}${group.label}：${group.count} 条（${pct}%）`)
            } else {
              lines.push(`- ${group.label}：${group.count} 条（${pct}%）`)
            }
          })
        }

        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_channels',
      description: '列出已记录聊天记录的所有群聊/私聊频道（走数据库精确汇总，无 5000 条截断，支持按群名关键字找频道、按类型筛选及按条数排序）。也可指定 channelId 查看单频道统计。',
      parameters: Schema.object({
        platform: Schema.string().description('可选：按协议筛选（如 ntqq、qq、telegram）'),
        bot: Schema.string().description('可选：限定机器人 sid，传 * 查全部'),
        channelId: Schema.string().description('可选：指定群/频道 ID 时，返回该频道的精确消息总数和活跃发言人排行'),
        scope: Schema.union([Schema.const('group'), Schema.const('direct'), Schema.const('channel')]).description('可选：只列群聊(group)、私聊(direct)或子频道(channel)'),
        keyword: Schema.string().description('可选：按群名、频道名或频道 ID 模糊搜索'),
        since: Schema.string().description('可选：统计起始时间（如 today、24h、7d）'),
        until: Schema.string().description('可选：统计结束时间'),
        sortBy: Schema.union([Schema.const('recent'), Schema.const('count')]).default('recent').description('排序方式：recent 按最新消息时间（默认），count 按消息总数降序'),
        limit: Schema.natural().min(1).max(100).default(30).description('列表模式最多返回多少个频道，默认 30'),
      }),
      readonly: true,
      policy: 'allow',
      async execute({ platform, bot, channelId, scope: chatScope, keyword, since, until, sortBy, limit }, call) {
        const sinceTs = parseTimeInput(since)
        if (since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${since}`)
        const untilTs = parseTimeInput(until)
        if (until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${until}`)

        if (channelId?.trim()) {
          const resolved = resolveScope(call.session, bot, channelId, platform)
          const stats = await db.channelStats({
            platform: resolved.platform,
            botSid: resolved.botSid,
            channelId: resolved.channelId!,
            since: sinceTs,
            until: untilTs,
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

        const { items: channels, totalChannels } = await db.listChannels({
          platform: platform?.trim() || undefined,
          botSid: bot?.trim() || undefined,
          scope: normalizeScopeArg(chatScope),
          keyword: keyword?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          sortBy: sortBy === 'count' ? 'count' : 'recent',
          limit: limit ?? 30,
        })
        if (!channels.length) return { content: '当前还没有记录到符合条件的聊天频道。' }
        const lines = [
          `已记录的聊天频道（共 ${totalChannels} 个${totalChannels > channels.length ? `，展示前 ${channels.length} 个` : ''}）：`,
          ...channels.map((ch) => {
            const kind = ch.scope === 'direct' ? '私聊' : ch.scope === 'channel' ? '子频道' : '群聊'
            const name = ch.name ? ` (${ch.name})` : ''
            return `- [${ch.botSid}] ${ch.channelId}${name} | ${kind} | 共 ${ch.messageCount} 条 | 最新 ${formatLocalTime(ch.lastTimestamp)}`
          }),
        ]
        return { content: lines.join('\n') }
      },
    })

    add({
      name: 'chat_log_export',
      description: '将符合条件的聊天记录按时间正序导出到 Harness 开发区文件（支持 text/markdown/jsonl，最多导出 50000 条），适合分析数千条超长对话或导出记录供后续处理。',
      parameters: Schema.object({
        savePath: Schema.string().required().min(1).description('保存到开发区的相对路径，例如 exports/group-today.md'),
        format: Schema.union([Schema.const('text'), Schema.const('markdown'), Schema.const('jsonl')]).default('text').description('导出格式：text（纯文本，默认）、markdown、jsonl（每行一条完整 JSON）'),
        platform: Schema.string().description('可选：按协议筛选'),
        bot: Schema.string().description('机器人 sid；省略用当前会话机器人，传 * 查全部'),
        channelId: Schema.string().description('群或频道 ID；省略用当前会话频道，传 * 查全部'),
        scope: Schema.union([Schema.const('group'), Schema.const('direct'), Schema.const('channel')]).description('可选：按聊天类型筛选'),
        senderId: Schema.string().description('可选：限定某位发言人 ID'),
        senderName: Schema.string().description('可选：按发送者昵称关键字筛选'),
        since: Schema.string().description('可选：起始时间'),
        until: Schema.string().description('可选：结束时间'),
        hasMedia: Schema.boolean().description('可选：是否只导出含媒体消息'),
        onlyRecalled: Schema.boolean().default(false).description('可选：是否只导出已撤回消息'),
        includeSelf: Schema.boolean().default(true).description('是否包含机器人自己的回复（默认 true）'),
        maxRows: Schema.natural().min(1).max(50000).default(5000).description('最多导出条数，默认 5000，最大 50000'),
      }),
      readonly: false,
      policy: 'allow',
      timeout: 60_000,
      async execute(args: {
        savePath: string
        format?: 'text' | 'markdown' | 'jsonl'
        platform?: string
        bot?: string
        channelId?: string
        scope?: ChatScope
        senderId?: string
        senderName?: string
        since?: string
        until?: string
        hasMedia?: boolean
        onlyRecalled?: boolean
        includeSelf?: boolean
        maxRows?: number
      }, call) {
        if (!call.session?.workspace) {
          return fail('当前会话没有可用的开发区路径，无法导出文件')
        }
        const resolved = resolveScope(call.session, args.bot, args.channelId, args.platform)
        const sinceTs = parseTimeInput(args.since)
        if (args.since?.trim() && sinceTs === undefined) return fail(`无法识别起始时间 since：${args.since}`)
        const untilTs = parseTimeInput(args.until)
        if (args.until?.trim() && untilTs === undefined) return fail(`无法识别结束时间 until：${args.until}`)

        const { rows, total, truncated } = await db.exportRecords({
          platform: resolved.platform,
          botSid: resolved.botSid,
          channelId: resolved.channelId,
          scope: normalizeScopeArg(args.scope),
          senderId: args.senderId?.trim() || undefined,
          senderName: args.senderName?.trim() || undefined,
          since: sinceTs,
          until: untilTs,
          hasMedia: args.hasMedia,
          onlyRecalled: !!args.onlyRecalled,
          includeSelf: args.includeSelf ?? true,
          maxRows: args.maxRows ?? 5000,
        })

        if (!rows.length) {
          return { content: '没有符合条件的聊天记录可供导出。' }
        }

        const multiChannel = !resolved.channelId || resolved.channelId === '*'
        const format = args.format ?? 'text'
        let output: string
        if (format === 'jsonl') {
          output = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
        } else if (format === 'markdown') {
          const header = [
            `# 聊天记录导出`,
            '',
            `- 匹配总数：${total} 条（已导出 ${rows.length} 条${truncated ? '，已达 maxRows 上限截断' : ''}）`,
            `- 时间范围：${formatLocalTime(rows[0].timestamp)} ~ ${formatLocalTime(rows[rows.length - 1].timestamp)}`,
            '',
          ]
          output = [...header, ...rows.map(row => formatRecordLine(row, true, multiChannel, 4000))].join('\n') + '\n'
        } else {
          output = rows.map(row => formatRecordLine(row, true, multiChannel, 4000)).join('\n') + '\n'
        }

        const saved = await saveToWorkspace(call.session.workspace, args.savePath, output)
        if (typeof saved !== 'string') return fail(saved.error)

        return {
          content: `已导出 ${rows.length} 条聊天记录到 ${saved}（共匹配 ${total} 条${truncated ? '，已按 maxRows 截断' : ''}，格式 ${format}，大小 ${Buffer.byteLength(output, 'utf8')} 字节）。`,
          details: { path: saved, exported: rows.length, total, truncated, format },
        }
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
