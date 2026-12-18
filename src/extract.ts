import { h, type Session } from '@luckylillia-dev/plugin-sdk'
import type { ChatScope, MediaItem, MediaKind } from './types.js'

const OWNER_ROLES = new Set(['owner', 'creator'])
const ADMIN_ROLES = new Set(['owner', 'admin', 'administrator', 'creator'])

export interface ExtractedElements {
  text: string
  hasMedia: boolean
  media: MediaItem[]
  quoteId: string
  quoteText: string
}

function numAttr(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function strAttr(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

function pushMedia(list: MediaItem[], kind: MediaKind, el: h) {
  const url = strAttr(el.attrs.src) ?? strAttr(el.attrs.url)
  const fileId = strAttr(el.attrs.id) ?? strAttr(el.attrs.fileId) ?? strAttr(el.attrs.fileUuid)
  const name = strAttr(el.attrs.title) ?? strAttr(el.attrs.name) ?? strAttr(el.attrs.filename)
  const mime = strAttr(el.attrs.type) ?? strAttr(el.attrs.mime)
  const width = numAttr(el.attrs.width)
  const height = numAttr(el.attrs.height)
  const size = numAttr(el.attrs.size)
  if (!url && !fileId && !name) return
  list.push({
    index: list.length,
    kind,
    ...url ? { url } : {},
    ...fileId ? { fileId } : {},
    ...name ? { name } : {},
    ...mime && mime.includes('/') ? { mime } : {},
    ...width ? { width } : {},
    ...height ? { height } : {},
    ...size ? { size } : {},
  })
}

function collectText(elements: readonly h[], media: MediaItem[] | undefined, state: { hasMedia: boolean }, inQuote = false): string {
  let out = ''
  for (const el of elements) {
    if (el.type === 'text') {
      out += String(el.attrs.content ?? '')
    } else if (el.type === 'br') {
      out += '\n'
    } else if (el.type === 'quote') {
      if (!inQuote) continue
      out += collectText(el.children, undefined, state, true)
    } else if (el.type === 'author') {
      continue
    } else if (el.type === 'at') {
      const target = el.attrs.name || el.attrs.id || el.attrs.type
      if (target) out += `@${String(target)}`
    } else if (el.type === 'img' || el.type === 'image') {
      state.hasMedia = true
      if (media && !inQuote) pushMedia(media, 'image', el)
      out += '[图片]'
    } else if (el.type === 'video') {
      state.hasMedia = true
      if (media && !inQuote) pushMedia(media, 'video', el)
      out += '[视频]'
    } else if (el.type === 'audio' || el.type === 'record') {
      state.hasMedia = true
      if (media && !inQuote) pushMedia(media, 'audio', el)
      out += '[语音]'
    } else if (el.type === 'file') {
      state.hasMedia = true
      if (media && !inQuote) pushMedia(media, 'file', el)
      const title = el.attrs.title || el.attrs.name
      out += title ? `[文件:${String(title)}]` : '[文件]'
    } else if (el.type === 'face') {
      const name = el.attrs.name || el.attrs.id
      out += name ? `[表情:${String(name)}]` : '[表情]'
    } else if (el.type === 'card') {
      const parts = [el.attrs.title, el.attrs.desc, el.attrs.url]
        .filter(v => typeof v === 'string' && v.trim())
        .map(v => String(v).trim())
      out += parts.length ? `[卡片:${parts.join(' | ')}]` : '[卡片]'
    } else if (el.type === 'a') {
      const href = typeof el.attrs.href === 'string' ? el.attrs.href.trim() : ''
      const label = collectText(el.children, media, state, inQuote).trim()
      if (label && href && label !== href) out += `${label} (${href})`
      else out += label || href
    } else if (el.type === 'markdown') {
      out += collectText(el.children, media, state, inQuote)
    } else if (el.type === 'button' || el.type === 'button-group') {
      continue
    } else if (el.type === 'p' || el.type === 'message') {
      if (out && !out.endsWith('\n')) out += '\n'
      const author = el.type === 'message' ? el.children.find(c => c.type === 'author') : undefined
      const authorName = author && (author.attrs.nickname || author.attrs.name || author.attrs.id)
      if (authorName) out += `${String(authorName)}: `
      out += collectText(el.children, media, state, inQuote)
      if (!out.endsWith('\n')) out += '\n'
    } else if (el.children.length) {
      out += collectText(el.children, media, state, inQuote)
    }
  }
  return out
}

export function extractElementsSummary(
  elements: readonly h[],
  eventQuote?: Record<string, any>,
  maxTextLength = 2000,
): ExtractedElements {
  const state = { hasMedia: false }
  const media: MediaItem[] = []
  let text = collectText(elements, media, state).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

  const quoteEl = elements.find(el => el.type === 'quote')
  const quoteId = (typeof quoteEl?.attrs?.id === 'string' && quoteEl.attrs.id.trim())
    || (typeof eventQuote?.id === 'string' && eventQuote.id.trim())
    || ''

  let quoteText = ''
  if (quoteEl?.children?.length) {
    const qState = { hasMedia: false }
    quoteText = collectText(quoteEl.children, undefined, qState, true).replace(/\s+/g, ' ').trim()
  } else if (typeof eventQuote?.content === 'string' && eventQuote.content.trim()) {
    const qState = { hasMedia: false }
    quoteText = collectText(h.parse(eventQuote.content), undefined, qState, true).replace(/\s+/g, ' ').trim()
  }
  if (quoteText.length > 160) quoteText = `${quoteText.slice(0, 160)}…`

  if (text.length > maxTextLength) {
    text = `${text.slice(0, maxTextLength)}…`
  }
  return { text, hasMedia: state.hasMedia || media.length > 0, media, quoteId, quoteText }
}

export function parseMediaJson(raw?: string): MediaItem[] {
  if (!raw || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is MediaItem => !!item && typeof item === 'object' && typeof item.kind === 'string')
  } catch {
    return []
  }
}

export function scopeOfSession(session: Session): ChatScope {
  if (session.isDirect) return 'direct'
  if (session.guildId && session.channelId && session.guildId !== session.channelId) return 'channel'
  return 'group'
}

/** Normalizes cross-protocol group role (`owner` | `admin` | `member` | '') from Satori event fields. */
export function extractSenderRole(session: Session): string {
  const roles = session.event?.member?.roles
  if (Array.isArray(roles) && roles.length) {
    const labels = roles.map((r) => {
      const val = typeof r === 'string'
        ? r
        : r && typeof r === 'object'
          ? (r as { name?: unknown; id?: unknown }).name ?? (r as { id?: unknown }).id ?? ''
          : ''
      return String(val).trim().toLowerCase()
    }).filter(Boolean)
    if (labels.some(l => OWNER_ROLES.has(l))) return 'owner'
    if (labels.some(l => ADMIN_ROLES.has(l))) return 'admin'
    if (labels.includes('member')) return 'member'
    if (labels[0]) return labels[0]
  }
  const rawRole = (session.event?._data as { author?: { member_role?: unknown } } | undefined)?.author?.member_role
  if (typeof rawRole === 'string' && rawRole.trim()) {
    const norm = rawRole.trim().toLowerCase()
    if (OWNER_ROLES.has(norm)) return 'owner'
    if (ADMIN_ROLES.has(norm)) return 'admin'
    return norm
  }
  return ''
}

export function roleLabelOf(role: string): string {
  if (role === 'owner') return '群主'
  if (role === 'admin') return '管理员'
  if (role === 'member') return '群成员'
  return role
}

export function formatLocalTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Parses flexible time expressions into epoch milliseconds:
 * - `"today"` (local 00:00:00 today), `"yesterday"` (local 00:00:00 yesterday)
 * - Relative durations: `"30m"`, `"2h"`, `"24h"`, `"7d"`
 * - Epoch ms/seconds, or `"YYYY-MM-DD"` / `"YYYY-MM-DD HH:mm:ss"` / ISO 8601
 */
export function parseTimeInput(raw?: string, now = Date.now()): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const s = raw.trim()
  const lower = s.toLowerCase()

  if (lower === 'today' || lower === '今天') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    return d.getTime()
  }
  if (lower === 'yesterday' || lower === '昨天') {
    const d = new Date(now)
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() - 1)
    return d.getTime()
  }

  const rel = /^(\d+)\s*(s|sec|m|min|h|hr|d|day|w)s?$/i.exec(lower)
  if (rel) {
    const amount = Number(rel[1])
    const unit = rel[2]
    const mult = unit.startsWith('s') ? 1000
      : unit.startsWith('m') ? 60_000
      : unit.startsWith('h') ? 3_600_000
      : unit.startsWith('d') ? 86_400_000
      : 7 * 86_400_000
    return now - amount * mult
  }

  if (lower.startsWith('ts:')) {
    const n = Number(lower.slice(3))
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s)
    return s.length === 10 ? n * 1000 : n
  }

  const dateOnly = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (dateOnly) {
    const d = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 0, 0, 0, 0)
    return Number.isFinite(d.getTime()) ? d.getTime() : undefined
  }

  const localDt = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(s)
  if (localDt) {
    const d = new Date(
      Number(localDt[1]),
      Number(localDt[2]) - 1,
      Number(localDt[3]),
      Number(localDt[4]),
      Number(localDt[5]),
      Number(localDt[6] ?? '0'),
      0,
    )
    return Number.isFinite(d.getTime()) ? d.getTime() : undefined
  }

  const parsed = Date.parse(s)
  return Number.isFinite(parsed) ? parsed : undefined
}
