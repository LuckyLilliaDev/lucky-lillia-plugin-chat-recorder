import type { Bot, Context } from '@luckylillia-dev/plugin-sdk'

export type ChatScope = 'direct' | 'group' | 'channel'
export type MediaKind = 'image' | 'video' | 'audio' | 'file'

export interface MediaItem {
  /** 0-based index within the message */
  index: number
  kind: MediaKind
  /** Original platform URL (may expire; refreshed on demand by platform resolver) */
  url?: string
  /** Platform file ID / UUID (e.g. NTQQ fileUuid, Telegram file_id) */
  fileId?: string
  /** Original file name / title */
  name?: string
  /** MIME type if known */
  mime?: string
  width?: number
  height?: number
  size?: number
  /** Relative path under `<storage>/media/...` once saved locally */
  localPath?: string
}

export interface ChatRecordRow {
  id: string
  botSid: string
  platform: string
  selfId: string
  channelId: string
  guildId: string
  guildName: string
  channelName: string
  scope: ChatScope
  isDirect: boolean
  messageId: string
  senderId: string
  senderName: string
  senderRole: string
  isSelf: boolean
  quoteId: string
  quoteText: string
  text: string
  hasMedia: boolean
  /** JSON-serialized `MediaItem[]` when the message contains media; empty string otherwise */
  mediaJson: string
  recalled: boolean
  timestamp: number
}

export interface MediaResolveContext {
  ctx: Context
  bot?: Bot
  record: ChatRecordRow
  media: MediaItem
  /** True when retrying after an HTTP 400/403/404 failure (e.g. force-refresh expired rkey) */
  forceRefresh?: boolean
  signal?: AbortSignal
}

export interface ResolvedMediaSource {
  /** Fresh downloadable HTTP(S) URL (e.g. NTQQ URL with refreshed rkey) */
  url?: string
  /** Optional platform-specific request headers */
  headers?: Record<string, string>
  /** Direct bytes if the platform SDK returns raw content without an HTTP URL */
  data?: Uint8Array
  mime?: string
  filename?: string
  /** Bypass builtin proxy (e.g. domestic QQ / NTQQ CDN) */
  direct?: boolean
}

/**
 * Pluggable platform media resolver.
 * Register custom protocol downloaders via `ctx.chatRecorder.registerMediaResolver(platform, resolver)`.
 */
export interface PlatformMediaResolver {
  resolve(context: MediaResolveContext): Promise<ResolvedMediaSource | undefined>
}

export interface DownloadedMedia {
  buffer: Buffer
  mime: string
  filename: string
  localPath?: string
  sourceUrl?: string
  fromCache: boolean
}

export interface ChatRecorderApi {
  /** Registers or overrides a platform-specific media resolver; returns a disposer. */
  registerMediaResolver(platform: string, resolver: PlatformMediaResolver): () => void
  /** Looks up a single recorded message by full `id` or `{ botSid?, channelId?, messageId }`. */
  getRecord(query: string | { botSid?: string; channelId?: string; messageId: string }): Promise<ChatRecordRow | undefined>
  /** Parses `mediaJson` of a record into structured `MediaItem[]`. */
  parseMedia(record: Pick<ChatRecordRow, 'mediaJson'>): MediaItem[]
  /** Resolves a fresh downloadable source for a media item according to `record.platform`. */
  resolveMedia(
    record: ChatRecordRow,
    mediaIndex?: number,
    options?: { forceRefresh?: boolean; signal?: AbortSignal },
  ): Promise<ResolvedMediaSource>
  /** Downloads a recorded media item (reading local cache if present, else fetching via platform resolver with automatic retry). */
  downloadMedia(
    recordOrId: string | ChatRecordRow,
    mediaIndex?: number,
    options?: { save?: boolean; maxBytes?: number; signal?: AbortSignal },
  ): Promise<DownloadedMedia>
}

declare module 'cordis' {
  interface Context {
    chatRecorder: ChatRecorderApi
  }
}
