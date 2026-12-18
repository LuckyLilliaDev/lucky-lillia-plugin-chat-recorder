import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import type { ChatRecorderDb } from './db.js'
import { parseMediaJson } from './extract.js'
import type { MediaManager } from './media.js'
import type {
  ChatRecorderApi,
  ChatRecordRow,
  DownloadedMedia,
  MediaItem,
  PlatformMediaResolver,
  ResolvedMediaSource,
} from './types.js'

export class ChatRecorderService extends Service implements ChatRecorderApi {
  private readonly db: ChatRecorderDb
  private readonly media: MediaManager

  constructor(ctx: Context, deps: { db: ChatRecorderDb; media: MediaManager }) {
    super(ctx, 'chatRecorder')
    this.db = deps.db
    this.media = deps.media
  }

  registerMediaResolver(platform: string, resolver: PlatformMediaResolver): () => void {
    const dispose = this.media.registerResolver(platform, resolver)
    const effectDispose = this.ctx.effect(() => () => dispose(), `chatRecorder.registerMediaResolver(${platform})`)
    return () => {
      dispose()
      effectDispose()
    }
  }

  async getRecord(query: string | { botSid?: string; channelId?: string; messageId: string }): Promise<ChatRecordRow | undefined> {
    if (typeof query === 'string') return this.db.getById(query)
    return this.db.getByMessageId(query)
  }

  parseMedia(record: Pick<ChatRecordRow, 'mediaJson'>): MediaItem[] {
    return parseMediaJson(record.mediaJson)
  }

  resolveMedia(
    record: ChatRecordRow,
    mediaIndex = 0,
    options?: { forceRefresh?: boolean; signal?: AbortSignal },
  ): Promise<ResolvedMediaSource> {
    return this.media.resolveMedia(record, mediaIndex, options)
  }

  downloadMedia(
    recordOrId: string | ChatRecordRow,
    mediaIndex = 0,
    options?: { save?: boolean; maxBytes?: number; signal?: AbortSignal },
  ): Promise<DownloadedMedia> {
    return this.media.downloadMedia(recordOrId, mediaIndex, options)
  }
}
