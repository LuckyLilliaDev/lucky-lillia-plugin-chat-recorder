import type { Context } from '@luckylillia-dev/plugin-sdk'
import { Config, normalizeConfig } from './config.js'
import { ChatRecorderDb } from './db.js'
import { MediaManager, replaceNTQQRKey } from './media.js'
import { attachRecorder } from './recorder.js'
import { ChatRecorderService } from './service.js'
import { registerRecorderTools } from './tools.js'

export { Config }
export type * from './types.js'
export type { ChannelStats, ChannelSummary } from './db.js'
export { extractElementsSummary, extractSenderRole, parseMediaJson, parseTimeInput } from './extract.js'
export { replaceNTQQRKey }

export const name = 'chat-recorder'
export const inject = ['bots', 'database'] as const

const PRUNE_INTERVAL_MS = 3_600_000

export function apply(ctx: Context, rawConfig?: Partial<Config>): void {
  const state = { current: normalizeConfig(rawConfig) }
  ctx.on('internal/update', (next: Partial<Config>) => {
    state.current = normalizeConfig(next)
  })

  const db = new ChatRecorderDb(ctx)
  const media = new MediaManager(ctx, db)
  ctx.plugin(ChatRecorderService, { db, media })
  attachRecorder(ctx, db, media, state)
  registerRecorderTools(ctx, db, media)

  // Optional HTTP endpoint for WebUI or external tools to download recorded media with automatic platform resolution
  ctx.inject(['webuiServer' as never], (scope) => {
    const server = (scope as any).webuiServer ?? scope.get('webuiServer' as never)
    if (!server || typeof server.route !== 'function') return
    server.route('/api/chat-recorder', {
      fetch: async (request: Request) => {
        const url = new URL(request.url)
        if (url.pathname === '/api/chat-recorder/media' && request.method === 'GET') {
          const id = url.searchParams.get('id')?.trim()
          const index = Math.max(0, Number(url.searchParams.get('index') || 0) || 0)
          if (!id) return Response.json({ success: false, message: 'id is required' }, { status: 400 })
          try {
            const downloaded = await media.downloadMedia(id, index)
            return new Response(new Uint8Array(downloaded.buffer), {
              status: 200,
              headers: {
                'Content-Type': downloaded.mime,
                'Content-Disposition': `inline; filename="${encodeURIComponent(downloaded.filename)}"`,
                'Cache-Control': 'private, max-age=300',
              },
            })
          } catch (err) {
            return Response.json(
              { success: false, message: err instanceof Error ? err.message : String(err) },
              { status: 404 },
            )
          }
        }
        return Response.json({ success: false, message: 'not found' }, { status: 404 })
      },
    })
  })

  const logger = ctx.logger('chat-recorder')
  const runPrune = () => {
    const days = state.current.retentionDays
    if (days <= 0) return
    void Promise.all([
      db.pruneOlderThan(days),
      media.pruneMediaFiles(days),
    ]).then(([removedRows, removedDirs]) => {
      if (removedRows > 0 || removedDirs > 0) {
        logger.info(`pruned ${removedRows} expired record(s) and ${removedDirs} media day folder(s) older than ${days} days`)
      }
    }).catch((err) => {
      logger.warn(`failed to prune expired chat records: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  runPrune()
  ctx.inject(['timer' as never], (scope) => {
    const timer = (scope as any).timer ?? scope.get('timer' as never)
    if (timer && typeof timer.setInterval === 'function') {
      timer.setInterval(runPrune, PRUNE_INTERVAL_MS)
    }
  })
}
