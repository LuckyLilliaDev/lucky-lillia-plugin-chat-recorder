import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { h } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import { TABLE_NAME, type ChatRecordRow } from '../src/db.js'

interface RegisteredTool {
  name: string
  readonly?: boolean
  policy?: string
  execute: (args: any, call: { session?: any; signal: AbortSignal; progress: (t: string) => void }) => Promise<{ content: string; isError?: boolean }>
}

function matchesQuery(row: Record<string, any>, query: Record<string, any>): boolean {
  for (const [key, cond] of Object.entries(query)) {
    const val = row[key]
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$in' in cond && Array.isArray(cond.$in) && !cond.$in.includes(val)) return false
      if ('$lt' in cond && !(val < cond.$lt)) return false
      if ('$lte' in cond && !(val <= cond.$lte)) return false
      if ('$gt' in cond && !(val > cond.$gt)) return false
      if ('$gte' in cond && !(val >= cond.$gte)) return false
    } else if (val !== cond) {
      return false
    }
  }
  return true
}

function createMemoryDatabase() {
  const tables = new Map<string, Map<string, Record<string, any>>>()
  const ensure = (table: string) => {
    let map = tables.get(table)
    if (!map) tables.set(table, map = new Map())
    return map
  }
  return {
    tables,
    extend(table: string) {
      ensure(table)
    },
    async upsert(table: string, rows: Record<string, any>[]) {
      const map = ensure(table)
      for (const row of rows) map.set(String(row.id), { ...row })
    },
    async get(table: string, query: Record<string, any> = {}, options: { sort?: Record<string, 'asc' | 'desc'>; offset?: number; limit?: number } = {}) {
      const map = ensure(table)
      let list = [...map.values()].filter(row => matchesQuery(row, query)).map(row => ({ ...row }))
      if (options.sort) {
        const [[field, dir]] = Object.entries(options.sort)
        list.sort((a, b) => (dir === 'desc' ? b[field] - a[field] : a[field] - b[field]))
      }
      const start = options.offset ?? 0
      if (options.limit !== undefined) list = list.slice(start, start + options.limit)
      else if (start > 0) list = list.slice(start)
      return list
    },
    async set(table: string, query: Record<string, any>, patch: Record<string, any>) {
      const map = ensure(table)
      for (const row of map.values()) {
        if (matchesQuery(row, query)) Object.assign(row, patch)
      }
    },
    async remove(table: string, query: Record<string, any>) {
      const map = ensure(table)
      for (const [id, row] of [...map.entries()]) {
        if (matchesQuery(row, query)) map.delete(id)
      }
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('waitFor timed out')
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn()
  }
})

async function setupEnv(config: Partial<plugin.Config> = {}) {
  const app: TestApp = await createTestApp()
  cleanups.push(() => app.dispose())
  const db = createMemoryDatabase()
  const tools = new Map<string, RegisteredTool>()
  app.ctx.provide('database' as any, db)
  const hostTools = app.ctx.get('tools' as any) as { register(def: RegisteredTool): () => void } | undefined
  if (hostTools) {
    const orig = hostTools.register.bind(hostTools)
    vi.spyOn(hostTools, 'register').mockImplementation((def: RegisteredTool) => {
      tools.set(def.name, def)
      const dispose = orig(def)
      return () => { tools.delete(def.name); dispose() }
    })
  } else {
    app.ctx.provide('tools' as any, {
      register(def: RegisteredTool) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    })
  }
  await app.ctx.plugin(plugin, config)
  await waitFor(() =>
    tools.has('chat_log_query')
    && tools.has('chat_log_search')
    && tools.has('chat_log_context')
    && tools.has('chat_log_stats')
    && tools.has('chat_log_channels')
    && tools.has('chat_log_export')
    && tools.has('chat_log_media')
    && !!app.ctx.get('chatRecorder' as any),
  )
  return { app, db, tools }
}

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])

describe('@luckylillia-dev/plugin-chat-recorder', () => {
  it('parses flexible time inputs cleanly', () => {
    const now = new Date(2026, 11, 15, 14, 30, 0, 0).getTime()
    expect(plugin.parseTimeInput('today', now)).toBe(new Date(2026, 11, 15, 0, 0, 0, 0).getTime())
    expect(plugin.parseTimeInput('yesterday', now)).toBe(new Date(2026, 11, 14, 0, 0, 0, 0).getTime())
    expect(plugin.parseTimeInput('2h', now)).toBe(now - 2 * 3_600_000)
    expect(plugin.parseTimeInput('7d', now)).toBe(now - 7 * 86_400_000)
    expect(plugin.parseTimeInput('2026-12-15', now)).toBe(new Date(2026, 11, 15, 0, 0, 0, 0).getTime())
    expect(plugin.parseTimeInput('2026-12-15 08:15:30', now)).toBe(new Date(2026, 11, 15, 8, 15, 30, 0).getTime())
    expect(plugin.parseTimeInput('ts:1700000000000', now)).toBe(1700000000000)
    expect(plugin.parseTimeInput('not-a-time', now)).toBeUndefined()
  })

  it('records messages across multiple protocols even when swallowed by middleware, tracks recalls/edits, and deduplicates self echoes', async () => {
    const env = await setupEnv()
    const qqBot = env.app.bot({ platform: 'qq', selfId: '1905402647' })
    const tgBot = env.app.bot({ platform: 'telegram', selfId: 'tg99' })

    // Swallow all bot/message events downstream -> recorder (on bot/session) must still record everything
    env.app.ctx.on('bot/message', () => {})

    await qqBot.receive('大家早安 <img src="https://example.com/a.png"/>', {
      userId: 'u1',
      name: '张三',
      guildId: 'g-qq',
      event: {
        timestamp: 1000,
        guild: { id: 'g-qq', name: '技术交流群' },
        member: { roles: [{ id: 'admin', name: 'admin' }] },
        message: { id: 'm1', content: '大家早安 <img src="https://example.com/a.png"/>' },
      },
    })
    await qqBot.receive('<quote id="m1">大家早安</quote> Docker 权限报错怎么修', {
      userId: 'u2',
      name: '李四',
      guildId: 'g-qq',
      event: {
        timestamp: 2000,
        guild: { id: 'g-qq', name: '技术交流群' },
        member: { roles: [{ id: 'member', name: 'member' }] },
        message: { id: 'm2', content: '<quote id="m1">大家早安</quote> Docker 权限报错怎么修' },
      },
    })
    await tgBot.receive('Telegram channel hello', {
      userId: 'tg_u1',
      name: 'Alice',
      guildId: 'tg-room-1',
      event: {
        timestamp: 3000,
        guild: { id: 'tg-room-1', name: 'TG Dev' },
        message: { id: 'tg-m1', content: 'Telegram channel hello' },
      },
    })

    // Bot sends a reply (captured by bot/before-send), then platform echoes it via bot/session -> must deduplicate to 1 row
    await qqBot.sendMessage('g-qq', h.text('可以试试 usermod -aG docker'))
    await waitFor(() => env.db.tables.get(TABLE_NAME)!.size === 4)
    await qqBot.emit('message-created', {
      guild: { id: 'g-qq', name: '技术交流群' },
      channel: { id: 'g-qq', type: 0 },
      user: { id: '1905402647', name: 'Claude' },
      message: { id: 'm-bot-1', content: '可以试试 usermod -aG docker' },
      timestamp: 4000,
    })

    // Recall m1 and edit tg-m1
    await qqBot.emit('message-deleted', {
      guild: { id: 'g-qq' },
      channel: { id: 'g-qq', type: 0 },
      message: { id: 'm1' },
    })
    await tgBot.emit('message-updated', {
      guild: { id: 'tg-room-1' },
      channel: { id: 'tg-room-1', type: 0 },
      message: { id: 'tg-m1', content: 'Telegram channel hello (edited)' },
    })

    await waitFor(() => {
      const rows = [...env.db.tables.get(TABLE_NAME)!.values()] as ChatRecordRow[]
      return rows.some(r => r.messageId === 'm1' && r.recalled)
        && rows.some(r => r.messageId === 'tg-m1' && r.text.includes('(edited)'))
        && rows.some(r => r.messageId === 'm-bot-1' && r.isSelf)
    })

    const allRows = [...env.db.tables.get(TABLE_NAME)!.values()] as ChatRecordRow[]
    expect(allRows).toHaveLength(4)
    const m2 = allRows.find(r => r.messageId === 'm2')!
    expect(m2.quoteId).toBe('m1')
    expect(m2.quoteText).toBe('大家早安')
    expect(m2.senderRole).toBe('member')
  })

  it('serves chat_log_query, chat_log_search, and chat_log_channels tools to Harness with pagination and stats', async () => {
    const env = await setupEnv()
    const baseTs = new Date(2026, 11, 15, 9, 0, 0).getTime()
    const seed: ChatRecordRow[] = [
      {
        id: 'qq:1::g1::m1', botSid: 'qq:1', platform: 'qq', selfId: '1', channelId: 'g1', guildId: 'g1',
        guildName: '核心群', channelName: '', scope: 'group', isDirect: false, messageId: 'm1', senderId: 'u1', senderName: '张三',
        senderRole: 'owner', isSelf: false, quoteId: '', quoteText: '', text: '今天要升级 Docker 到 27', hasMedia: false, mediaJson: '', recalled: false, timestamp: baseTs,
      },
      {
        id: 'qq:1::g1::m2', botSid: 'qq:1', platform: 'qq', selfId: '1', channelId: 'g1', guildId: 'g1',
        guildName: '核心群', channelName: '', scope: 'group', isDirect: false, messageId: 'm2', senderId: 'u2', senderName: '李四',
        senderRole: 'member', isSelf: false, quoteId: 'm1', quoteText: '今天要升级 Docker 到 27', text: '记得检查权限 EACCES', hasMedia: false, mediaJson: '', recalled: false, timestamp: baseTs + 60_000,
      },
      {
        id: 'qq:1::g1::m3', botSid: 'qq:1', platform: 'qq', selfId: '1', channelId: 'g1', guildId: 'g1',
        guildName: '核心群', channelName: '', scope: 'group', isDirect: false, messageId: 'm3', senderId: 'u1', senderName: '张三',
        senderRole: 'owner', isSelf: false, quoteId: '', quoteText: '', text: '好，顺便备份 SQLite', hasMedia: false, mediaJson: '', recalled: false, timestamp: baseTs + 120_000,
      },
      {
        id: 'telegram:2::tg1::m4', botSid: 'telegram:2', platform: 'telegram', selfId: '2', channelId: 'tg1', guildId: 'tg1',
        guildName: 'TG 运维', channelName: '', scope: 'group', isDirect: false, messageId: 'm4', senderId: 'u9', senderName: 'Bob',
        senderRole: '', isSelf: false, quoteId: '', quoteText: '', text: 'Docker backup completed', hasMedia: false, mediaJson: '', recalled: false, timestamp: baseTs + 180_000,
      },
    ]
    await env.db.upsert(TABLE_NAME, seed)

    const session = { chat: 'qq:1/g1#u:u2', origin: { botSid: 'qq:1', channelId: 'g1', guildId: 'g1' } }
    const call = (name: string, args: Record<string, unknown> = {}) =>
      env.tools.get(name)!.execute(args, { session, signal: new AbortController().signal, progress: vi.fn() })

    // 1. chat_log_query with pagination (limit 2 -> returns m2, m3 + next cursor)
    const page1 = await call('chat_log_query', { limit: 2 })
    expect(page1.isError).toBeFalsy()
    expect(page1.content).toContain('李四[群成员]: [引用:今天要升级 Docker 到 27] 记得检查权限 EACCES')
    expect(page1.content).toContain('张三[群主]: 好，顺便备份 SQLite')
    expect(page1.content).toContain(`next: ts:${baseTs + 60_000}`)

    const page2 = await call('chat_log_query', { limit: 2, before: `ts:${baseTs + 60_000}` })
    expect(page2.content).toContain('今天要升级 Docker 到 27')
    expect(page2.content).not.toContain('备份 SQLite')

    // 2. chat_log_search across ALL bots & channels (`*`) and by `platform`
    const searchRes = await call('chat_log_search', { keyword: 'docker', bot: '*', channelId: '*' })
    expect(searchRes.isError).toBeFalsy()
    expect(searchRes.content).toContain('[qq/核心群]')
    expect(searchRes.content).toContain('[telegram/TG 运维]')
    expect(searchRes.content).toContain('Docker backup completed')

    const tgOnly = await call('chat_log_query', { platform: 'telegram' })
    expect(tgOnly.content).toContain('Docker backup completed')
    expect(tgOnly.content).not.toContain('备份 SQLite')

    // 3. chat_log_channels list & single-channel top speakers stats
    const listRes = await call('chat_log_channels')
    expect(listRes.content).toContain('[qq:1] g1 (核心群)')
    expect(listRes.content).toContain('[telegram:2] tg1 (TG 运维)')

    const statsRes = await call('chat_log_channels', { channelId: 'g1' })
    expect(statsRes.content).toContain('共 3 条消息')
    expect(statsRes.content).toContain('1. 张三[群主]：2 条')
    expect(statsRes.content).toContain('2. 李四[群成员]：1 条')
  })

  it('respects ignoredChannels and recordDirect settings', async () => {
    const env = await setupEnv({ recordDirect: false, ignoredChannels: ['g-ignore'] })
    const bot = env.app.bot({ platform: 'ntqq', selfId: '7210' })

    await bot.receive('private hello', { userId: 'u1' })
    await bot.receive('ignored group hello', { userId: 'u1', guildId: 'g-ignore' })
    await bot.receive('recorded group hello', { userId: 'u1', guildId: 'g-keep' })

    await waitFor(() => env.db.tables.get(TABLE_NAME)!.size === 1)
    const rows = [...env.db.tables.get(TABLE_NAME)!.values()] as ChatRecordRow[]
    expect(rows[0].channelId).toBe('g-keep')
    expect(rows[0].text).toBe('recorded group hello')
  })

  it('replaces NTQQ rkey automatically on download, retries with forced rkey refresh on 403, and supports custom platform resolvers & saveMedia cache', async () => {
    expect(plugin.replaceNTQQRKey(
      'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=OLDKEY&spec=0',
      '&rkey=NEWKEY',
    )).toBe('https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=NEWKEY&spec=0')

    expect(plugin.replaceNTQQRKey(
      'https://multimedia.nt.qq.com.cn/download?appid=1406&fileid=abc',
      'PRIVKEY',
    )).toBe('https://multimedia.nt.qq.com.cn/download?appid=1406&fileid=abc&rkey=PRIVKEY')

    const env = await setupEnv({ saveMedia: false })
    let rkeyCall = 0
    const getRKey = vi.fn(async () => {
      rkeyCall++
      return rkeyCall === 1
        ? { privateRKey: '&rkey=PRIV1', groupRKey: '&rkey=GRP1' }
        : { privateRKey: '&rkey=PRIV2', groupRKey: '&rkey=GRP2' }
    })
    const ntBot = env.app.bot({ platform: 'ntqq', selfId: '7210', internal: { files: { getRKey } } as any })

    await ntBot.receive('看这张图 <img src="https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=xyz&rkey=EXPIRED&spec=0" width="320" height="200"/>', {
      userId: 'u1',
      name: '张三',
      guildId: 'g-nt',
      event: { message: { id: 'nt-m1', content: '看这张图 <img src="https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=xyz&rkey=EXPIRED&spec=0" width="320" height="200"/>' } },
    })
    await waitFor(() => env.db.tables.get(TABLE_NAME)!.size === 1)

    const savedRow = [...env.db.tables.get(TABLE_NAME)!.values()][0] as ChatRecordRow
    const mediaList = env.app.ctx.chatRecorder.parseMedia(savedRow)
    expect(mediaList).toHaveLength(1)
    expect(mediaList[0]).toMatchObject({ kind: 'image', width: 320, height: 200 })

    // First fetch with GRP1 returns 403 -> automatically forces rkey refresh -> succeeds with GRP2!
    const fetchedUrls: string[] = []
    env.app.ctx.on('http/fetch', async (url) => {
      const s = String(url)
      fetchedUrls.push(s)
      if (s.includes('rkey=GRP1')) return new Response('expired', { status: 403 })
      if (s.includes('rkey=GRP2')) return new Response(new Uint8Array(TINY_PNG), { status: 200, headers: { 'content-type': 'image/png' } })
      return new Response('unexpected', { status: 404 })
    })

    const downloaded = await env.app.ctx.chatRecorder.downloadMedia(savedRow.id, 0, { save: true })
    expect(downloaded.fromCache).toBe(false)
    expect(downloaded.mime).toBe('image/png')
    expect(downloaded.localPath).toBeTruthy()
    expect(fetchedUrls).toHaveLength(2)
    expect(fetchedUrls[0]).toContain('rkey=GRP1')
    expect(fetchedUrls[1]).toContain('rkey=GRP2')

    // Second download hits local disk cache without touching HTTP again
    const cached = await env.app.ctx.chatRecorder.downloadMedia(savedRow.id, 0)
    expect(cached.fromCache).toBe(true)
    expect(cached.buffer.equals(TINY_PNG)).toBe(true)
    expect(fetchedUrls).toHaveLength(2)

    // chat_log_media returns inline image for Harness vision models
    const toolRes = await env.tools.get('chat_log_media')!.execute(
      { recordId: savedRow.id, index: 0 },
      { session: { chat: 'ntqq:7210/g-nt' }, signal: new AbortController().signal, progress: vi.fn() },
    )
    expect(toolRes.isError).toBeFalsy()
    expect(Array.isArray(toolRes.content)).toBe(true)
    expect((toolRes.content as any)[1]).toMatchObject({ type: 'image', url: expect.stringContaining('data:image/png;base64,') })

    // Custom platform resolver registration via ctx.chatRecorder.registerMediaResolver
    const disposeCustom = env.app.ctx.chatRecorder.registerMediaResolver('feishu', {
      async resolve() {
        return { data: TINY_PNG, mime: 'image/png', filename: 'feishu-doc.png' }
      },
    })
    const feishuRow: ChatRecordRow = {
      ...savedRow,
      id: 'feishu:f1::c1::fm1',
      botSid: 'feishu:f1',
      platform: 'feishu',
      channelId: 'c1',
      messageId: 'fm1',
      mediaJson: JSON.stringify([{ index: 0, kind: 'image', fileId: 'img_v3_123' }]),
    }
    await env.db.upsert(TABLE_NAME, [feishuRow])
    const feishuMedia = await env.app.ctx.chatRecorder.downloadMedia(feishuRow.id, 0)
    expect(feishuMedia.filename).toContain('feishu-doc')
    expect(feishuMedia.buffer.equals(TINY_PNG)).toBe(true)
    disposeCustom()
  })

  it('counts and searches beyond 5000 records accurately on both real SQLite pushdown and fallback paths, with stats/context/export tools', async () => {
    // 1. Real node:sqlite DatabaseSync fast path with 6,200 rows (> 5,000)
    const sqliteDb = new DatabaseSync(':memory:')
    cleanups.push(async () => { sqliteDb.close() })
    sqliteDb.exec(`
      CREATE TABLE \`${TABLE_NAME}\` (
        \`id\` TEXT PRIMARY KEY,
        \`botSid\` TEXT,
        \`platform\` TEXT,
        \`selfId\` TEXT,
        \`channelId\` TEXT,
        \`guildId\` TEXT,
        \`guildName\` TEXT,
        \`channelName\` TEXT,
        \`scope\` TEXT,
        \`isDirect\` INTEGER,
        \`messageId\` TEXT,
        \`senderId\` TEXT,
        \`senderName\` TEXT,
        \`senderRole\` TEXT,
        \`isSelf\` INTEGER,
        \`quoteId\` TEXT,
        \`quoteText\` TEXT,
        \`text\` TEXT,
        \`hasMedia\` INTEGER,
        \`mediaJson\` TEXT,
        \`recalled\` INTEGER,
        \`timestamp\` INTEGER
      )
    `)

    const insertStmt = sqliteDb.prepare(`
      INSERT INTO \`${TABLE_NAME}\` (
        id, botSid, platform, selfId, channelId, guildId, guildName, channelName,
        scope, isDirect, messageId, senderId, senderName, senderRole, isSelf,
        quoteId, quoteText, text, hasMedia, mediaJson, recalled, timestamp
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const baseTs = new Date(2026, 11, 20, 10, 0, 0, 0).getTime()
    sqliteDb.exec('BEGIN')
    try {
      // Oldest record in a quiet group (#1, far older than the latest 5000 rows)
      insertStmt.run(
        'ntqq:100::g-quiet::m0', 'ntqq:100', 'ntqq', '100', 'g-quiet', 'g-quiet', '冷门老群', '冷门老群',
        'group', 0, 'm0', 'u-old', '老朋友', '', 0,
        '', '', '最早的珍贵历史线索 合同编号A001', 0, '', 0, baseTs,
      )
      // 6,195 messages in busy group
      for (let i = 1; i <= 6195; i++) {
        const isSelf = i % 10 === 0 ? 1 : 0
        const isRecalled = i === 100 || i === 200 ? 1 : 0
        const isFile = i === 500 ? 1 : 0
        const hasMedia = isFile || i % 100 === 0 ? 1 : 0
        const mediaJson = isFile
          ? JSON.stringify([{ index: 0, kind: 'file', name: 'spec.pdf' }])
          : hasMedia
            ? JSON.stringify([{ index: 0, kind: 'image', url: 'https://example.com/p.png' }])
            : ''
        const text = i === 500
          ? '发一份需求文档 spec.pdf 大家看看'
          : i === 501
            ? '收到，我马上审一下这个需求文档'
            : `日常消息 #${i}`
        const quoteId = i === 501 ? 'm500' : ''
        const quoteText = i === 501 ? '发一份需求文档 spec.pdf 大家看看' : ''
        insertStmt.run(
          `ntqq:100::g-busy::m${i}`, 'ntqq:100', 'ntqq', '100', 'g-busy', 'g-busy', '超级活跃群', '超级活跃群',
          'group', 0, `m${i}`, isSelf ? '100' : `u${i % 5}`, isSelf ? 'Bot' : `群友${i % 5}`, i % 5 === 1 ? 'admin' : '', isSelf,
          quoteId, quoteText, text, hasMedia, mediaJson, isRecalled, baseTs + i * 1000,
        )
      }
      // 4 direct messages on telegram
      for (let i = 1; i <= 4; i++) {
        insertStmt.run(
          `telegram:tg1::dm-1::tm${i}`, 'telegram:tg1', 'telegram', 'tg1', 'dm-1', '', '', '私聊对象',
          'direct', 1, `tm${i}`, 'tg-u1', '小张', '', 0,
          '', '', `私聊消息 ${i} 排除词测试${i === 2 ? ' ignoreme' : ''}`, 0, '', 0, baseTs + 86_400_000 + i * 1000,
        )
      }
      sqliteDb.exec('COMMIT')
    } catch (err) {
      sqliteDb.exec('ROLLBACK')
      throw err
    }

    const sqliteBackedDb = {
      drivers: [{ db: sqliteDb }],
      async prepared() {},
      extend() {},
      async upsert() {},
      async get(table: string, query: Record<string, any> = {}, options: { limit?: number } = {}) {
        const clauses: string[] = []
        const params: unknown[] = []
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && typeof v !== 'object') {
            clauses.push(`\`${k}\` = ?`)
            params.push(v)
          }
        }
        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
        const lim = options.limit ? `LIMIT ${options.limit}` : ''
        return sqliteDb.prepare(`SELECT * FROM \`${table}\` ${where} ${lim}`).all(...params)
      },
      async set() {},
      async remove() {},
    }

    const app = await createTestApp()
    cleanups.push(() => app.dispose())
    const tools = new Map<string, RegisteredTool>()
    app.ctx.provide('database' as any, sqliteBackedDb)
    const hostTools = app.ctx.get('tools' as any) as { register(def: RegisteredTool): () => void } | undefined
    if (hostTools) {
      const orig = hostTools.register.bind(hostTools)
      vi.spyOn(hostTools, 'register').mockImplementation((def: RegisteredTool) => {
        tools.set(def.name, def)
        const dispose = orig(def)
        return () => { tools.delete(def.name); dispose() }
      })
    } else {
      app.ctx.provide('tools' as any, {
        register(def: RegisteredTool) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      })
    }
    await app.ctx.plugin(plugin, {})
    await waitFor(() => tools.has('chat_log_stats') && tools.has('chat_log_context') && tools.has('chat_log_export'))

    const workspace = mkdtempSync(path.join(os.tmpdir(), 'llbot-chat-export-'))
    cleanups.push(async () => rmSync(workspace, { recursive: true, force: true }))
    const call = { session: { chat: 'ntqq:100/g-busy', workspace }, signal: new AbortController().signal, progress: vi.fn() }

    // chat_log_stats: exact full-table count = 6,200 (breaks 5,000 cap!)
    const globalStats = await tools.get('chat_log_stats')!.execute({ groupBy: 'platform' }, call)
    expect(globalStats.isError).toBeFalsy()
    expect(globalStats.content).toContain('总消息数：6200 条')
    expect(globalStats.content).toContain('涉及频道：3 个')
    expect(globalStats.content).toContain('已撤回：2 条')
    expect(globalStats.content).toContain('ntqq：6196 条')
    expect(globalStats.content).toContain('telegram：4 条')

    // chat_log_stats: groupBy day / hour / speaker with includeSelf=false
    const dayStats = await tools.get('chat_log_stats')!.execute({ groupBy: 'day' }, call)
    expect(dayStats.content).toContain('2026-12-20')
    expect(dayStats.content).toContain('2026-12-21')
    const speakerStats = await tools.get('chat_log_stats')!.execute({ channelId: 'current', includeSelf: false, groupBy: 'speaker' }, call)
    expect(speakerStats.content).not.toContain('Bot')
    expect(speakerStats.content).toContain('群友1')

    // chat_log_channels: quiet old group beyond 5000 rows is NOT lost, and keyword search works
    const quietSearch = await tools.get('chat_log_channels')!.execute({ keyword: '冷门' }, call)
    expect(quietSearch.content).toContain('g-quiet (冷门老群)')
    expect(quietSearch.content).toContain('共 1 条')
    const byCount = await tools.get('chat_log_channels')!.execute({ sortBy: 'count' }, call)
    expect(byCount.content).toContain('g-busy (超级活跃群) | 群聊 | 共 6195 条')

    // chat_log_search: finds record #0 beyond 5000 rows + supports matchMode='any' & excludeKeyword
    const oldHit = await tools.get('chat_log_search')!.execute({ keyword: '合同编号A001', channelId: '*' }, call)
    expect(oldHit.content).toContain('共命中 1 条')
    expect(oldHit.content).toContain('老朋友')

    const anyExclude = await tools.get('chat_log_search')!.execute({
      keyword: '私聊消息 合同编号A001',
      matchMode: 'any',
      excludeKeyword: 'ignoreme',
      bot: '*',
      channelId: '*',
    }, call)
    expect(anyExclude.content).toContain('共命中 4 条')
    expect(anyExclude.content).not.toContain('ignoreme')

    // chat_log_query: mediaKind='file', onlyRecalled=true, order='asc'
    const fileQuery = await tools.get('chat_log_query')!.execute({ mediaKind: 'file' }, call)
    expect(fileQuery.content).toContain('共匹配 1 条')
    expect(fileQuery.content).toContain('spec.pdf')

    const recalledQuery = await tools.get('chat_log_query')!.execute({ onlyRecalled: true }, call)
    expect(recalledQuery.content).toContain('共匹配 2 条')

    const ascQuery = await tools.get('chat_log_query')!.execute({ order: 'asc', limit: 2 }, call)
    expect(ascQuery.content).toContain('日常消息 #1')
    expect(ascQuery.content).toContain('日常消息 #2')
    expect(ascQuery.content).toContain('可传 after 继续往后翻页')

    // chat_log_context: fetches surrounding messages and expands quoted original message
    const ctxRes = await tools.get('chat_log_context')!.execute({ recordId: 'ntqq:100::g-busy::m501', before: 2, after: 2 }, call)
    expect(ctxRes.content).toContain('被引用原消息')
    expect(ctxRes.content).toContain('> ')
    expect(ctxRes.content).toContain('日常消息 #499')
    expect(ctxRes.content).toContain('日常消息 #503')

    // chat_log_export: exports to workspace and blocks path traversal
    const badExport = await tools.get('chat_log_export')!.execute({ savePath: '../escape.txt' }, call)
    expect(badExport.isError).toBe(true)

    const okExport = await tools.get('chat_log_export')!.execute({
      savePath: 'exports/dm.jsonl',
      format: 'jsonl',
      bot: 'telegram:tg1',
      channelId: 'dm-1',
    }, call)
    expect(okExport.isError).toBeFalsy()
    expect(okExport.content).toContain('已导出 4 条聊天记录')
    const exportedLines = readFileSync(path.join(workspace, 'exports/dm.jsonl'), 'utf8').trim().split('\n')
    expect(exportedLines).toHaveLength(4)
    expect(JSON.parse(exportedLines[0]).text).toContain('私聊消息 1')

    // 2. Fallback in-memory database also counts > 5,000 rows without capping at 5,000
    const memEnv = await setupEnv()
    const batch: ChatRecordRow[] = []
    for (let i = 0; i < 5200; i++) {
      batch.push({
        id: `ntqq:1::g1::m${i}`,
        botSid: 'ntqq:1',
        platform: 'ntqq',
        selfId: '1',
        channelId: 'g1',
        guildId: 'g1',
        guildName: '大群',
        channelName: '大群',
        scope: 'group',
        isDirect: false,
        messageId: `m${i}`,
        senderId: 'u1',
        senderName: '甲',
        senderRole: '',
        isSelf: false,
        quoteId: '',
        quoteText: '',
        text: `msg ${i}`,
        hasMedia: false,
        mediaJson: '',
        recalled: false,
        timestamp: 1_700_000_000_000 + i * 1000,
      })
    }
    await memEnv.db.upsert(TABLE_NAME, batch)
    const memStats = await memEnv.tools.get('chat_log_stats')!.execute(
      {},
      { session: { chat: 'ntqq:1/g1' }, signal: new AbortController().signal, progress: vi.fn() },
    )
    expect(memStats.content).toContain('总消息数：5200 条')
  })
})
