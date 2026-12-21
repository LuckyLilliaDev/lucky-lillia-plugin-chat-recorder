import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Bot, Context, Http } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecorderDb } from './db.js'
import { parseMediaJson } from './extract.js'
import type {
  ChatRecordRow,
  DownloadedMedia,
  MediaItem,
  MediaResolveContext,
  PlatformMediaResolver,
  ResolvedMediaSource,
} from './types.js'

const DOWNLOAD_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024
const RKEY_CACHE_TTL_MS = 5 * 60_000
const QQ_CDN_HOST = /(?:^|\.)(?:nt\.qq\.com\.cn|qq\.com|qpic\.cn|qlogo\.cn)$/i

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'video/mp4': '.mp4',
  'audio/mpeg': '.mp3',
  'audio/amr': '.amr',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
}

interface CachedRKey {
  privateRKey: string
  groupRKey: string
  fetchedAt: number
  expiredAt?: number
}

interface NTQQInternalLike {
  files?: { getRKey?(): Promise<unknown> }
  getGroupFileUrl?(params: { group_id: string; file_id: string }): Promise<{ url?: string } | string>
  getPrivateFileUrl?(params: { file_id: string }): Promise<{ url?: string } | string>
}

export function sniffMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return 'video/mp4'
  return undefined
}

/**
 * Replaces or appends `rkey` in an NTQQ multimedia URL, matching NTQQ's `file.ts` rules.
 * Accepts raw rkey values with or without leading `&rkey=` / `?rkey=`.
 */
export function replaceNTQQRKey(rawUrl: string, rawRkey: string): string {
  const value = rawRkey.trim().replace(/^[?&]+/, '').replace(/^rkey=/i, '')
  if (!value) return rawUrl
  if (/[?&]rkey=/i.test(rawUrl)) {
    return rawUrl.replace(/([?&])rkey=[^&#]*/i, `$1rkey=${value}`)
  }
  const hashIdx = rawUrl.indexOf('#')
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ''
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}rkey=${value}${hash}`
}

function isNTQQMultimediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.hostname.endsWith('multimedia.nt.qq.com.cn')
      || /[?&]rkey=/i.test(url)
      || (parsed.hostname.endsWith('qq.com') && /[?&]appid=140[67]\b/i.test(url))
  } catch {
    return false
  }
}

function isDirectCdnUrl(url: string): boolean {
  try {
    return QQ_CDN_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

function normalizeRKeyResult(raw: unknown): { privateRKey: string; groupRKey: string; expiredAt?: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const privateRKey = typeof obj.privateRKey === 'string'
    ? obj.privateRKey.trim()
    : typeof obj.private_rkey === 'string' ? obj.private_rkey.trim() : ''
  const groupRKey = typeof obj.groupRKey === 'string'
    ? obj.groupRKey.trim()
    : typeof obj.group_rkey === 'string' ? obj.group_rkey.trim() : ''
  if (!privateRKey && !groupRKey) return undefined
  const exp = typeof obj.expiredTime === 'number' && Number.isFinite(obj.expiredTime) && obj.expiredTime > 0
    ? (obj.expiredTime < 1e12 ? obj.expiredTime * 1000 : obj.expiredTime)
    : undefined
  return { privateRKey, groupRKey, expiredAt: exp }
}

function parseDataUrl(url: string): { buffer: Buffer; mime: string } | undefined {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url.trim())
  if (!match) return undefined
  return { buffer: Buffer.from(match[2], 'base64'), mime: match[1].trim().toLowerCase() }
}

function safeFileName(name: string | undefined, mime: string, hash: string): string {
  const ext = (name && path.extname(name)) || MIME_EXT[mime] || '.bin'
  const cleanExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '.bin'
  const base = name ? path.basename(name, path.extname(name)).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_').slice(0, 40) : ''
  return base ? `${base}-${hash.slice(0, 10)}${cleanExt}` : `${hash.slice(0, 16)}${cleanExt}`
}

function dateFolder(ts: number): string {
  const d = new Date(ts || Date.now())
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * Platform-aware media resolver & downloader with local storage caching.
 * Built-in support for NTQQ rkey replacement and QQ direct CDN downloads, plus an extensible
 * `registerMediaResolver(platform, resolver)` registry for any future protocol requirements.
 */
export class MediaManager {
  private readonly resolvers = new Map<string, PlatformMediaResolver>()
  private readonly rkeyCache = new Map<string, CachedRKey>()
  private mediaDirPromise?: Promise<string>

  constructor(
    private readonly ctx: Context,
    private readonly db: ChatRecorderDb,
  ) {
    this.installBuiltins()
  }

  registerResolver(platform: string, resolver: PlatformMediaResolver): () => void {
    const key = platform.trim().toLowerCase()
    const previous = this.resolvers.get(key)
    this.resolvers.set(key, resolver)
    return () => {
      if (this.resolvers.get(key) === resolver) {
        if (previous) this.resolvers.set(key, previous)
        else this.resolvers.delete(key)
      }
    }
  }

  private installBuiltins() {
    // NTQQ: refresh expired rkey for multimedia.nt.qq.com.cn URLs; resolve group/private file URLs via bot.internal
    const ntqqResolver: PlatformMediaResolver = {
      resolve: async (context) => {
        const { record, media, bot, forceRefresh } = context
        let url = media.url

        if (!url && media.kind === 'file' && media.fileId && bot?.internal) {
          const internal = bot.internal as NTQQInternalLike
          try {
            if (!record.isDirect && record.guildId && typeof internal.getGroupFileUrl === 'function') {
              const res = await internal.getGroupFileUrl({ group_id: record.guildId, file_id: media.fileId })
              url = typeof res === 'string' ? res : res?.url
            } else if (record.isDirect && typeof internal.getPrivateFileUrl === 'function') {
              const res = await internal.getPrivateFileUrl({ file_id: media.fileId })
              url = typeof res === 'string' ? res : res?.url
            }
          } catch {
            // Fall through to error if no URL available
          }
        }

        if (!url) return undefined
        if (isNTQQMultimediaUrl(url)) {
          const rkey = await this.getNTQQRKey(bot, !!forceRefresh)
          if (rkey) {
            const isPrivate = /[?&]appid=1406\b/i.test(url) || record.isDirect
            const chosen = isPrivate ? (rkey.privateRKey || rkey.groupRKey) : (rkey.groupRKey || rkey.privateRKey)
            if (chosen) url = replaceNTQQRKey(url, chosen)
          }
        }
        return { url, direct: isDirectCdnUrl(url), mime: media.mime, filename: media.name }
      },
    }

    // QQ official bot: direct CDN fetch, with opportunistic NTQQ rkey fallback on retry if an NTQQ bot is online
    const qqResolver: PlatformMediaResolver = {
      resolve: async (context) => {
        const { record, media, forceRefresh } = context
        let url = media.url
        if (!url) return undefined
        if (forceRefresh && isNTQQMultimediaUrl(url)) {
          const rkey = await this.getNTQQRKey(undefined, true)
          if (rkey) {
            const isPrivate = /[?&]appid=1406\b/i.test(url) || record.isDirect
            const chosen = isPrivate ? (rkey.privateRKey || rkey.groupRKey) : (rkey.groupRKey || rkey.privateRKey)
            if (chosen) url = replaceNTQQRKey(url, chosen)
          }
        }
        return { url, direct: isDirectCdnUrl(url), mime: media.mime, filename: media.name }
      },
    }

    this.resolvers.set('ntqq', ntqqResolver)
    this.resolvers.set('luckylillia', ntqqResolver)
    this.resolvers.set('qq', qqResolver)
    this.resolvers.set('qqguild', qqResolver)
  }

  private async getNTQQRKey(preferredBot: Bot | undefined, forceRefresh: boolean): Promise<CachedRKey | undefined> {
    const cacheKey = preferredBot?.sid ?? '__any_ntqq__'
    const now = Date.now()
    if (!forceRefresh) {
      const cached = this.rkeyCache.get(cacheKey)
      if (cached && now - cached.fetchedAt < RKEY_CACHE_TTL_MS && (!cached.expiredAt || now < cached.expiredAt - 60_000)) {
        return cached
      }
    }

    const candidates: Bot[] = []
    if (preferredBot && (preferredBot.platform === 'ntqq' || preferredBot.platform === 'luckylillia')) {
      candidates.push(preferredBot)
    }
    for (const bot of this.ctx.bots) {
      if ((bot.platform === 'ntqq' || bot.platform === 'luckylillia') && !candidates.includes(bot)) {
        candidates.push(bot)
      }
    }

    for (const bot of candidates) {
      const internal = bot.internal as NTQQInternalLike | undefined
      const getRKey = internal?.files?.getRKey
      if (typeof getRKey !== 'function') continue
      try {
        const normalized = normalizeRKeyResult(await getRKey.call(internal!.files))
        if (normalized) {
          const entry: CachedRKey = { ...normalized, fetchedAt: now }
          this.rkeyCache.set(cacheKey, entry)
          this.rkeyCache.set(bot.sid, entry)
          return entry
        }
      } catch {
        // Try next candidate or fallback
      }
    }

    // Legacy NTQQ 1.0.x fallback via ctx.ntFileApi
    const ntFileApi = this.ctx.get('ntFileApi' as never) as { getRKey?(): Promise<unknown> } | undefined
    if (typeof ntFileApi?.getRKey === 'function') {
      try {
        const normalized = normalizeRKeyResult(await ntFileApi.getRKey())
        if (normalized) {
          const entry: CachedRKey = { ...normalized, fetchedAt: now }
          this.rkeyCache.set(cacheKey, entry)
          return entry
        }
      } catch {}
    }

    return undefined
  }

  async mediaRootDir(): Promise<string> {
    this.mediaDirPromise ??= (async () => {
      const base = await this.ctx.storage.dir()
      const dir = path.join(base, 'media')
      await mkdir(dir, { recursive: true })
      return dir
    })()
    return this.mediaDirPromise
  }

  async resolveMedia(
    record: ChatRecordRow,
    mediaIndex = 0,
    options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<ResolvedMediaSource> {
    const items = parseMediaJson(record.mediaJson)
    const media = items[mediaIndex]
    if (!media) {
      throw new Error(`消息 ${record.id} 中没有索引为 ${mediaIndex} 的媒体项（共 ${items.length} 项）`)
    }
    const bot = this.ctx.bots.get(record.botSid)
    const resolver = this.resolvers.get(record.platform.toLowerCase())
    const context: MediaResolveContext = {
      ctx: this.ctx,
      bot,
      record,
      media,
      forceRefresh: options.forceRefresh,
      signal: options.signal,
    }
    if (resolver) {
      const resolved = await resolver.resolve(context)
      if (resolved && (resolved.url || resolved.data)) return resolved
    }
    if (media.url) {
      return { url: media.url, direct: isDirectCdnUrl(media.url), mime: media.mime, filename: media.name }
    }
    throw new Error(`无法解析平台 ${record.platform} 的媒体下载地址（缺少 URL 或对应平台解析器）`)
  }

  private async fetchSource(
    source: ResolvedMediaSource,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; mime: string }> {
    if (source.data) {
      const buffer = Buffer.from(source.data)
      if (buffer.length > maxBytes) throw new Error(`媒体文件过大（${buffer.length} > ${maxBytes} 字节）`)
      return { buffer, mime: source.mime || sniffMime(buffer) || 'application/octet-stream' }
    }
    if (!source.url) throw new Error('媒体解析结果缺少 url 或 data')
    if (source.url.startsWith('data:')) {
      const parsed = parseDataUrl(source.url)
      if (!parsed) throw new Error('无效的 data: URL')
      if (parsed.buffer.length > maxBytes) throw new Error(`媒体文件过大（${parsed.buffer.length} > ${maxBytes} 字节）`)
      return parsed
    }

    const http = this.ctx.get('std:http') as Http | undefined
    const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const response = http
      ? await http(source.url, {
          headers: source.headers,
          signal: combined,
          ...(source.direct ? { proxyAgent: '' } : {}),
        })
      : await fetch(source.url, { headers: source.headers, signal: combined })
    if (!response.ok) {
      const err = new Error(`下载媒体失败（HTTP ${response.status}）`) as Error & { status?: number }
      err.status = response.status
      throw err
    }
    const lenHeader = Number(response.headers.get('content-length') || 0)
    if (lenHeader > maxBytes) throw new Error(`媒体文件过大（${lenHeader} > ${maxBytes} 字节）`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (!buffer.length) throw new Error('下载到的媒体文件为空')
    if (buffer.length > maxBytes) throw new Error(`媒体文件过大（${buffer.length} > ${maxBytes} 字节）`)
    const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    const mime = sniffMime(buffer) || (headerMime && headerMime !== 'application/octet-stream' ? headerMime : undefined) || source.mime || 'application/octet-stream'
    return { buffer, mime }
  }

  async downloadMedia(
    recordOrId: string | ChatRecordRow,
    mediaIndex = 0,
    options: { save?: boolean; maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<DownloadedMedia> {
    const record = typeof recordOrId === 'string'
      ? await this.db.getById(recordOrId)
      : recordOrId
    if (!record) throw new Error(`找不到聊天记录：${String(recordOrId)}`)

    const items = parseMediaJson(record.mediaJson)
    const media = items[mediaIndex]
    if (!media) {
      throw new Error(`消息 ${record.id} 中没有索引为 ${mediaIndex} 的媒体项（共 ${items.length} 项）`)
    }
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES

    // 1. Return locally cached file if already saved on disk
    if (media.localPath) {
      try {
        const root = await this.mediaRootDir()
        const full = path.resolve(root, media.localPath)
        if (full.startsWith(root)) {
          const buffer = await readFile(full)
          if (buffer.length) {
            const mime = sniffMime(buffer) || media.mime || 'application/octet-stream'
            return {
              buffer,
              mime,
              filename: media.name || path.basename(full),
              localPath: media.localPath,
              sourceUrl: media.url,
              fromCache: true,
            }
          }
        }
      } catch {
        // Local file missing/cleaned up: re-download via platform resolver
      }
    }

    // 2. Resolve & download via platform resolver; retry once with forceRefresh=true on 400/403/404 (e.g. expired rkey)
    let source = await this.resolveMedia(record, mediaIndex, { forceRefresh: false, signal: options.signal })
    let fetched: { buffer: Buffer; mime: string }
    try {
      fetched = await this.fetchSource(source, maxBytes, options.signal)
    } catch (err) {
      const status = (err as { status?: number })?.status
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        source = await this.resolveMedia(record, mediaIndex, { forceRefresh: true, signal: options.signal })
        fetched = await this.fetchSource(source, maxBytes, options.signal)
      } else {
        throw err
      }
    }

    const hash = createHash('sha256').update(fetched.buffer).digest('hex')
    const filename = safeFileName(source.filename || media.name, fetched.mime, hash)
    let localPath: string | undefined

    if (options.save) {
      const root = await this.mediaRootDir()
      const dayDir = dateFolder(record.timestamp)
      const relPath = `${dayDir}/${filename}`
      const fullDir = path.join(root, dayDir)
      await mkdir(fullDir, { recursive: true })
      await writeFile(path.join(fullDir, filename), fetched.buffer)
      localPath = relPath

      items[mediaIndex] = { ...media, mime: fetched.mime, size: fetched.buffer.length, localPath }
      await this.db.updateMediaJson(record.id, JSON.stringify(items))
    }

    return {
      buffer: fetched.buffer,
      mime: fetched.mime,
      filename,
      localPath,
      sourceUrl: source.url,
      fromCache: false,
    }
  }

  /** Removes `<storage>/media/YYYY-MM-DD` folders older than `retentionDays`. */
  async pruneMediaFiles(retentionDays: number): Promise<number> {
    if (retentionDays <= 0) return 0
    let removed = 0
    try {
      const root = await this.mediaRootDir()
      const entries = await readdir(root, { withFileTypes: true })
      const cutoff = Date.now() - retentionDays * 86_400_000
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue
        const [y, m, d] = entry.name.split('-').map(Number)
        const dirEnd = new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
        if (Number.isFinite(dirEnd) && dirEnd < cutoff) {
          await rm(path.join(root, entry.name), { recursive: true, force: true })
          removed++
        }
      }
    } catch {}
    return removed
  }
}
