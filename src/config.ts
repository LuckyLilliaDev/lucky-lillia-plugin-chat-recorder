import { Schema } from '@luckylillia-dev/plugin-sdk'
import type { MediaKind } from './types.js'

export type SaveMediaConfig = false | {
  maxBytes: number
  kinds: MediaKind[]
}

export interface Config {
  enabled: boolean
  recordGroups: boolean
  recordDirect: boolean
  recordBotSelf: boolean
  saveMedia: SaveMediaConfig
  retentionDays: number
  maxMessagesPerChannel: number
  maxTextLength: number
  ignoredChannels: string[]
}

const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024
const VALID_KINDS = new Set<MediaKind>(['image', 'video', 'audio', 'file'])

const MediaKindSchema: Schema<MediaKind> = Schema.union([
  Schema.const('image').description('图片'),
  Schema.const('video').description('视频'),
  Schema.const('audio').description('语音'),
  Schema.const('file').description('文件'),
])

const SaveMediaSchema: Schema<SaveMediaConfig> = Schema.union([
  Schema.const(false).description('关闭（仅记录媒体元信息，需要时按需下载）'),
  Schema.object({
    maxBytes: Schema.natural().default(DEFAULT_MAX_MEDIA_BYTES).description('自动落盘单文件大小上限（字节，默认 10 MB）'),
    kinds: Schema.array(MediaKindSchema).role('checkbox').default(['image']).description('自动下载保存的媒体类型'),
  }),
]).default(false).description('自动下载保存多媒体文件到本地目录（默认关闭，随保留天数自动清理）')

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true).description('启用聊天记录采集'),
  recordGroups: Schema.boolean().default(true).description('记录群聊 / 频道消息'),
  recordDirect: Schema.boolean().default(true).description('记录私聊消息'),
  recordBotSelf: Schema.boolean().default(true).description('记录机器人自己发出的消息'),
  saveMedia: SaveMediaSchema,
  retentionDays: Schema.natural().default(30).description('记录与本地媒体保留天数（0 表示永久保留）'),
  maxMessagesPerChannel: Schema.natural().default(5000).description('单个群 / 会话最多保留条数（0 表示不限制）'),
  maxTextLength: Schema.natural().min(100).max(20_000).default(2000).description('单条消息正文最多保存多少字符'),
  ignoredChannels: Schema.array(Schema.string()).default([]).description('忽略不记录的群 / 频道 ID 列表'),
})

export function normalizeConfig(raw?: Partial<Config>): Config {
  const defaults = Config()
  const rawSave = raw?.saveMedia as unknown
  let saveMedia: SaveMediaConfig = defaults.saveMedia
  if (rawSave === false) {
    saveMedia = false
  } else if (rawSave === true) {
    saveMedia = { maxBytes: DEFAULT_MAX_MEDIA_BYTES, kinds: ['image'] }
  } else if (rawSave && typeof rawSave === 'object') {
    const obj = rawSave as { maxBytes?: unknown; kinds?: unknown }
    const maxBytes = typeof obj.maxBytes === 'number' && Number.isFinite(obj.maxBytes) && obj.maxBytes > 0
      ? Math.floor(obj.maxBytes)
      : DEFAULT_MAX_MEDIA_BYTES
    const kinds = Array.isArray(obj.kinds)
      ? [...new Set(obj.kinds.filter((k): k is MediaKind => typeof k === 'string' && VALID_KINDS.has(k as MediaKind)))]
      : ['image' as MediaKind]
    saveMedia = { maxBytes, kinds: kinds.length ? kinds : ['image'] }
  }

  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    recordGroups: typeof raw?.recordGroups === 'boolean' ? raw.recordGroups : defaults.recordGroups,
    recordDirect: typeof raw?.recordDirect === 'boolean' ? raw.recordDirect : defaults.recordDirect,
    recordBotSelf: typeof raw?.recordBotSelf === 'boolean' ? raw.recordBotSelf : defaults.recordBotSelf,
    saveMedia,
    retentionDays: typeof raw?.retentionDays === 'number' && Number.isFinite(raw.retentionDays) && raw.retentionDays >= 0
      ? Math.floor(raw.retentionDays)
      : defaults.retentionDays,
    maxMessagesPerChannel: typeof raw?.maxMessagesPerChannel === 'number' && Number.isFinite(raw.maxMessagesPerChannel) && raw.maxMessagesPerChannel >= 0
      ? Math.floor(raw.maxMessagesPerChannel)
      : defaults.maxMessagesPerChannel,
    maxTextLength: typeof raw?.maxTextLength === 'number' && Number.isFinite(raw.maxTextLength)
      ? Math.min(20_000, Math.max(100, Math.floor(raw.maxTextLength)))
      : defaults.maxTextLength,
    ignoredChannels: Array.isArray(raw?.ignoredChannels)
      ? raw.ignoredChannels.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim())
      : defaults.ignoredChannels,
  }
}
