/** 我们自己的用例：PG 特有的故障、防双写、导入、原样保存 */
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError, SessionFormatUnsupportedError, SessionOwnershipLostError, SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../src/index.ts'
import { StoreInconsistentError } from '../src/store.ts'
import { admin, config, dropSchemas, FaultProxy, freshSchema, hasPg, mount, rawStore } from './support.ts'
import { meta, oneTurnLog } from './upstream/contract.ts'

const sid = (id: string): SessionId => id as SessionId
const turn = (seq: number, n = seq): SessionEvent => ({ type: 'turn/start', seq: SessionSeq(seq), time: seq + 1, data: { turn: n } }) as SessionEvent
/** 不认识但标了 ignorable 的事件：可以带任意 JSON */
const note = (seq: number, data: unknown): SessionEvent => ({ type: 'plugin:dsh-serve-test/note', seq: SessionSeq(seq), time: 1, ignorable: true, data }) as unknown as SessionEvent

async function readAll(p: SessionPersistence, id: string): Promise<readonly SessionEvent[]> {
  const reader = await p.open(sid(id), 'read')
  try { return (await reader.read()).events } finally { await reader.close() }
}

describe.skipIf(!hasPg)('session-postgres', () => {
  const contexts: Context[] = []
  const cleanups: (() => Promise<unknown>)[] = []
  const up = async (...args: Parameters<typeof mount>): Promise<Context> => {
    const ctx = await mount(...args)
    contexts.push(ctx)
    return ctx
  }
  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
    for (const f of cleanups.splice(0).reverse()) await f()
  })
  afterAll(async () => { await dropSchemas(); await admin.end() })

  async function proxied(schema: string): Promise<{ proxy: FaultProxy; ctx: Context }> {
    const proxy = await new FaultProxy().start()
    cleanups.push(() => proxy.stop())
    return { proxy, ctx: await up(schema, { host: '127.0.0.1', port: proxy.port, connectTimeoutMs: 1000 }) }
  }

  describe('原样保存', () => {
    it('NUL、孤立代理项、键顺序、__proto__ 键、emoji、换行都原样读回', async () => {
      const schema = freshSchema()
      const ctx = await up(schema)
      const data: unknown = JSON.parse(String.raw`{"z":1,"a":2,"nul":"a\u0000b","lone":"\ud800x","__proto__":{"k":1},"emoji":"🚜拖拉机","nl":"a\nb","n":-0.5,"deep":[[],{},null]}`)
      const handle = await ctx.sessionPersistence.create(meta('raw', '/work'))
      await handle.append([note(0, data)])
      await handle.close()
      const other = await up(schema)
      const [event] = await readAll(other.sessionPersistence, 'raw')
      expect(JSON.stringify(event?.data)).toBe(JSON.stringify(data))
    })

    it('约 10 MB 的单条事件能存能取', async () => {
      const ctx = await up(freshSchema())
      const handle = await ctx.sessionPersistence.create(meta('big'))
      const text = '工况数据0123456789'.repeat(450_000)
      await handle.append([note(0, { text })])
      const [event] = (await handle.read()).events
      expect((event?.data as unknown as { text: string }).text === text).toBe(true)
      await handle.close()
    })

    it('会话按工作目录可查', async () => {
      const schema = freshSchema()
      const ctx = await up(schema)
      const handle = await ctx.sessionPersistence.create(meta('ws', '/workspace/users/user-1'))
      await handle.append(oneTurnLog())
      await handle.close()
      const { rows } = await admin.query(`SELECT session_id, event_count FROM ${schema}.sessions WHERE workspace = '/workspace/users/user-1'`)
      expect(rows).toEqual([{ session_id: 'ws', event_count: 6 }])
    })
  })

  describe('防双写', () => {
    it('另一个实例接管后，旧写者被拒且一直被拒，日志里只有新写者的内容', async () => {
      const schema = freshSchema()
      const [a, b] = [await up(schema), await up(schema)]
      const old = await a.sessionPersistence.create(meta('takeover'))
      await old.append([turn(0)])
      const fresh = await b.sessionPersistence.open(sid('takeover'), 'write')
      // 新写者还没写任何东西，旧写者就已经写不进去
      await expect(old.append([turn(1, 100)])).rejects.toBeInstanceOf(SessionOwnershipLostError)
      await fresh.append([turn(1, 200)])
      await expect(old.append([turn(1, 100)])).rejects.toBeInstanceOf(SessionOwnershipLostError)
      await old.close()
      await fresh.close()
      expect((await readAll(b.sessionPersistence, 'takeover')).map(e => (e.data as { turn: number }).turn)).toEqual([0, 200])
      // 旧实例关掉旧句柄后可以重新打开，续在最新内容后面
      const again = await a.sessionPersistence.open(sid('takeover'), 'write')
      await again.append([turn(2, 300)])
      await again.close()
      expect((await readAll(b.sessionPersistence, 'takeover')).length).toBe(3)
    })

    it('两个实例同时新建同一个 id：只有一个成功', async () => {
      const schema = freshSchema()
      const [a, b] = [await up(schema), await up(schema)]
      const [x, y] = [await a.sessionPersistence.create(meta('same')), await b.sessionPersistence.create(meta('same'))]
      const results = await Promise.allSettled([x.append([turn(0, 1)]), y.append([turn(0, 2)])])
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      await Promise.allSettled([x.close(), y.close()])
      expect(await readAll(a.sessionPersistence, 'same')).toHaveLength(1)
    })

    it('取得写入权不改变 revision（列表缓存不会因此失效）', async () => {
      const ctx = await up(freshSchema())
      const handle = await ctx.sessionPersistence.create(meta('rev'))
      await handle.append([turn(0)])
      await handle.close()
      const before = (await ctx.sessionPersistence.stat(sid('rev')))?.revision
      await (await ctx.sessionPersistence.open(sid('rev'), 'write')).close()
      expect((await ctx.sessionPersistence.stat(sid('rev')))?.revision).toBe(before)
    })
  })

  describe('写入权租约', () => {
    /** 两个不同名的实例；a 上有一个活的会话 */
    async function pair(id: string, overrides: Partial<plugin.Config> = {}) {
      const schema = freshSchema()
      const [a, b] = [await up(schema, { instance: 'a', ...overrides }), await up(schema, { instance: 'b', ...overrides })]
      const session = await createLiveSession(a, { id: sid(id) })
      const handle = await a.sessionPersistence.create(session.header)
      const row = async (): Promise<{ writer_instance: string | null; answering: boolean }> =>
        (await admin.query(`SELECT writer_instance, coalesce(active_until > now(), false) AS answering FROM ${schema}.sessions WHERE session_id = $1`, [id])).rows[0] as never
      return { schema, a, b, session, handle, row }
    }
    const start = (n: number) => ['turn/start', { turn: n }] as const
    const end = (n: number) => ['turn/end', { turn: n, reason: { kind: 'completed' } }] as const
    const hold = (ctx: Context, id: string): Promise<boolean> => (ctx.sessionPersistence as unknown as { holdForTurn(id: string): Promise<boolean> }).holdForTurn(id)
    const letGo = (ctx: Context, id: string): Promise<void> => (ctx.sessionPersistence as unknown as { releaseTurn(id: string): Promise<void> }).releaseTurn(id)

    it('L01 正在回答时别的实例打不开写，这一轮正常写完；写完立刻能接管，不等到期', async () => {
      const { a, b, session, handle, row } = await pair('l01')
      session.append(...start(1))
      await a.sessions.flush(session)
      expect(await row()).toEqual({ writer_instance: 'a', answering: true })
      await expect(b.sessionPersistence.open(sid('l01'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      // 只读不受影响
      expect(await readAll(b.sessionPersistence, 'l01')).toHaveLength(1)
      session.append(...end(1))
      await a.sessions.flush(session)
      expect((await row()).answering).toBe(false)
      const taken = await b.sessionPersistence.open(sid('l01'), 'write')
      expect((await row()).writer_instance).toBe('b')
      await taken.close()
      await handle.close()
    })

    it('L02 占住后超过时长没有新写入：别的实例可以接管，旧写者再写被拒', async () => {
      const { a, b, session, handle } = await pair('l02', { turnLeaseMs: 200 })
      session.append(...start(1))
      await a.sessions.flush(session)
      await new Promise(resolve => setTimeout(resolve, 400))
      const taken = await b.sessionPersistence.open(sid('l02'), 'write')
      session.append(...end(1))
      await expect(a.sessions.flush(session)).rejects.toThrow()
      await taken.close()
      await handle.close().catch(() => {})
    })

    it('L03 同名实例重启（旧进程没来得及释放）：立刻取回写入权', async () => {
      const { schema, a, session, handle } = await pair('l03')
      session.append(...start(1))
      await a.sessions.flush(session)
      const again = await up(schema, { instance: 'a' })
      await (await again.sessionPersistence.open(sid('l03'), 'write')).close()
      await handle.close().catch(() => {})
    })

    it('只是打开、恢复时补写的事件不占住：在工作台点开空闲会话不挡别的实例', async () => {
      const { a, b, session, handle, row } = await pair('l06')
      session.append(...start(1))
      session.append(...end(1))
      await a.sessions.flush(session)
      const opened = await b.sessionPersistence.open(sid('l06'), 'write')
      await opened.append([turn(2)])   // 恢复时上游用 append 补写，内容里有没有 turn/start 都不算开始回答
      expect(await row()).toEqual({ writer_instance: 'b', answering: false })
      expect(await hold(a, 'l06')).toBe(false)
      await handle.close().catch(() => {})
      await (await a.sessionPersistence.open(sid('l06'), 'write')).close()
      await opened.close().catch(() => {})
    })

    it('提问前占住：确认和占住是一步，占住后别的实例接管不了；没走完的一轮能放开；关闭也放开', async () => {
      const { a, b, session, handle, row } = await pair('hold')
      session.append(...start(1))
      session.append(...end(1))
      await a.sessions.flush(session)
      expect(await hold(a, 'hold')).toBe(true)
      expect((await row()).answering).toBe(true)
      await expect(b.sessionPersistence.open(sid('hold'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      await letGo(a, 'hold')
      expect((await row()).answering).toBe(false)
      expect(await hold(a, 'hold')).toBe(true)
      await handle.close()
      expect((await row()).answering).toBe(false)
      expect(await hold(a, 'hold')).toBe(false)
    })

    it('新会话：第一次落库的同时写上实例名和占住的时间', async () => {
      const { a, b, session, handle, row } = await pair('fresh')
      expect(await hold(a, 'fresh')).toBe(true)
      await handle.flush()   // 只落会话头，还没有 turn/start
      expect(await row()).toEqual({ writer_instance: 'a', answering: true })
      await expect(b.sessionPersistence.open(sid('fresh'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
      session.append(...start(1))
      session.append(...end(1))
      await a.sessions.flush(session)
      expect((await row()).answering).toBe(false)
      await handle.close()
    })

    it('旧版本建的表自动补列，已有会话照常打开', async () => {
      const schema = freshSchema()
      const old = await up(schema)
      const handle = await old.sessionPersistence.create(meta('old'))
      await handle.append([turn(0)])
      await handle.close()
      await admin.query(`ALTER TABLE ${schema}.sessions DROP COLUMN IF EXISTS writer_instance, DROP COLUMN IF EXISTS active_until`)
      const [a, b] = await Promise.all([up(schema, { instance: 'a' }), up(schema, { instance: 'b' })])
      await (await a.sessionPersistence.open(sid('old'), 'write')).close()
      await (await b.sessionPersistence.open(sid('old'), 'write')).close()
    })
  })

  describe('断线与恢复', () => {
    it('续写：提交成功但没收到结果，重试时带着新事件，每条只有一份', async () => {
      const schema = freshSchema()
      const { proxy, ctx } = await proxied(schema)
      const session = await createLiveSession(ctx, { id: sid('lost-reply') })
      const handle = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      proxy.loseNextCommitReply()
      await expect(ctx.sessions.flush(session)).rejects.toThrow()
      expect(proxy.commitsLost).toBe(1)
      // 库里其实已经写进去了
      expect((await admin.query(`SELECT event_count FROM ${schema}.sessions`)).rows).toEqual([{ event_count: 2 }])
      session.append('turn/start', { turn: 2 })
      await ctx.sessions.flush(session)
      expect((await readAll(ctx.sessionPersistence, 'lost-reply')).map(e => [e.seq, e.type])).toEqual([[0, 'turn/start'], [1, 'turn/end'], [2, 'turn/start']])
      await handle.close()
    })

    it('新建：第一批提交成功但没收到结果，重试不会误报「已存在」', async () => {
      const { proxy, ctx } = await proxied(freshSchema())
      const handle = await ctx.sessionPersistence.create(meta('lost-create'))
      proxy.loseNextCommitReply()
      await expect(handle.append([turn(0)])).rejects.toThrow()
      expect(proxy.commitsLost).toBe(1)
      await handle.append([turn(0), turn(1)])
      await handle.close()
      expect(await readAll(ctx.sessionPersistence, 'lost-create')).toHaveLength(2)
    })

    it('重试内容和已写入的不一致时拒绝，不悄悄丢掉', async () => {
      const store = rawStore(freshSchema())
      cleanups.push(() => store.close())
      await store.init()
      await store.append('x', 'w', 0, ['{"a":1}'], { id: 'x', workspace: undefined, header: '{}', formatVersion: 1, inheritedEventCount: 0 })
      await expect(store.append('x', 'w', 0, ['{"a":2}'])).rejects.toBeInstanceOf(StoreInconsistentError)
      await expect(store.append('x', 'w', 5, ['{"a":2}'])).rejects.toBeInstanceOf(StoreInconsistentError)
    })

    it('PG 中断期间 flush 明确报错、事件保留；恢复后全部补上', async () => {
      const { proxy, ctx } = await proxied(freshSchema())
      const session = await createLiveSession(ctx, { id: sid('outage') })
      const handle = await ctx.sessionPersistence.create(session.header)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      proxy.down()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await expect(ctx.sessions.flush(session)).rejects.toThrow()
      session.append('turn/start', { turn: 2 })
      await expect(ctx.sessions.flush(session)).rejects.toThrow()
      proxy.up()
      await ctx.sessions.flush(session)
      expect((await readAll(ctx.sessionPersistence, 'outage')).map(e => e.seq)).toEqual([0, 1, 2])
      await handle.close()
    })

    it('空闲连接被断开，进程不退出，下一次照常写', async () => {
      const { proxy, ctx } = await proxied(freshSchema())
      const handle = await ctx.sessionPersistence.create(meta('idle'))
      await handle.append([turn(0)])
      expect(proxy.dropConnections()).toBeGreaterThan(0)
      await new Promise(resolve => setTimeout(resolve, 100))
      await handle.append([turn(1)])
      await handle.close()
      expect(await readAll(ctx.sessionPersistence, 'idle')).toHaveLength(2)
    })

    it('行被别人锁住时按超时报错，不会一直卡住', async () => {
      const schema = freshSchema()
      const ctx = await up(schema, { statementTimeoutMs: 300 })
      const handle = await ctx.sessionPersistence.create(meta('locked'))
      await handle.append([turn(0)])
      const blocker = await admin.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query(`SELECT 1 FROM ${schema}.sessions FOR UPDATE`)
        await expect(handle.append([turn(1)])).rejects.toThrow(/timeout/)
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
      }
      await handle.append([turn(1)])
      await handle.close()
    })
  })

  describe('启动', () => {
    process.env.DSH_SERVE_TEST_BAD_PASSWORD = 'wrong'
    it.each<[string, Partial<plugin.Config>]>([
      ['口令错误', { passwordEnv: 'DSH_SERVE_TEST_BAD_PASSWORD' }],
      ['库连不上', { port: 1 }],
      ['没设口令变量', { passwordEnv: 'DSH_SERVE_TEST_ABSENT_PASSWORD' }],
      ['口令变量名不会被 dsh 滤掉', { passwordEnv: 'PATH' }],
    ])('%s：服务仍占住位置，新建 / 打开都明确报错，不退化成只存内存', async (_label, overrides) => {
      const ctx = await up(freshSchema(), { startupGraceMs: 0, ...overrides })
      const p = ctx.get('sessionPersistence')
      expect(p).toBeDefined()
      await expect(p?.create(meta('x'))).rejects.toThrow(/会话库不可用/)
      await expect(p?.open(sid('x'), 'read')).rejects.toThrow(/会话库不可用/)
    })

    it('启动时库没起来：早到的请求等着，库起来后照常完成，不用重启', async () => {
      const proxy = await new FaultProxy().start()
      cleanups.push(() => proxy.stop())
      proxy.down()
      const ctx = await up(freshSchema(), { host: '127.0.0.1', port: proxy.port })
      const creating = ctx.sessionPersistence.create(meta('early'))
      const listing = ctx.sessionPersistence.list()
      const outcome = await Promise.race([creating.then(() => 'done', () => 'failed'), new Promise(resolve => setTimeout(() => { resolve('waiting') }, 300))])
      expect(outcome).toBe('waiting')
      proxy.up()
      expect(await listing).toBeDefined()
      const handle = await creating
      await handle.append([turn(0)])
      await handle.close()
      expect(await readAll(ctx.sessionPersistence, 'early')).toHaveLength(1)
    })

    it('等待中停止插件：马上结束，不挂住', async () => {
      const ctx = await mount(freshSchema(), { port: 1 })
      const creating = ctx.sessionPersistence.create(meta('x')).catch((e: unknown) => String(e))
      const started = Date.now()
      await ctx.fiber.dispose()
      expect(await creating).toMatch(/停止/)
      expect(Date.now() - started).toBeLessThan(3000)
    })

    it('多个容器同时首次启动，建表不冲突', async () => {
      const schema = freshSchema()
      const stores = Array.from({ length: 6 }, () => rawStore(schema))
      cleanups.push(() => Promise.all(stores.map(s => s.close())))
      await Promise.all(stores.map(s => s.init()))
      expect(await stores[0]?.list()).toEqual([])
    })
  })

  describe('坏数据', () => {
    it('中间缺一条：报损坏，不返回残缺的日志', async () => {
      const schema = freshSchema()
      const ctx = await up(schema)
      const handle = await ctx.sessionPersistence.create(meta('gap'))
      await handle.append(oneTurnLog())
      await handle.close()
      await admin.query(`DELETE FROM ${schema}.session_events WHERE seq = 2`)
      await expect(readAll(ctx.sessionPersistence, 'gap')).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
      await expect(ctx.sessionPersistence.open(sid('gap'), 'write')).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
    })

    it('丢了最后几条：和会话行记的条数对不上，报损坏', async () => {
      const schema = freshSchema()
      const ctx = await up(schema)
      const handle = await ctx.sessionPersistence.create(meta('tail'))
      await handle.append(oneTurnLog())
      await handle.close()
      await admin.query(`DELETE FROM ${schema}.session_events WHERE seq = 5`)
      await expect(readAll(ctx.sessionPersistence, 'tail')).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
    })

    it('别的格式版本：打开被拒，列表跳过它但其他会话照常', async () => {
      const schema = freshSchema()
      const ctx = await up(schema)
      for (const id of ['good', 'future']) {
        const handle = await ctx.sessionPersistence.create(meta(id))
        await handle.flush()
        await handle.close()
      }
      await admin.query(`UPDATE ${schema}.sessions SET header = replace(header, $1, '"version":99') WHERE session_id = 'future'`, [`"version":${SESSION_FORMAT_VERSION}`])
      expect((await ctx.sessionPersistence.list()).map(s => s.header.id)).toEqual(['good'])
      await expect(ctx.sessionPersistence.open(sid('future'), 'read')).rejects.toBeInstanceOf(SessionFormatUnsupportedError)
    })
  })

  it('分叉：子会话复制父会话前缀，父会话之后的内容不影响它', async () => {
    const schema = freshSchema()
    const ctx = await up(schema)
    const parent = await ctx.sessionPersistence.create(meta('parent'))
    await parent.append(oneTurnLog())
    const continuation = [{ type: 'session/end-seed', seq: SessionSeq(6), time: 9, data: { inherited: true } } as unknown as SessionEvent]
    const header: SessionHeader = { ...meta('child'), isSeeded: true }
    const child = await ctx.sessionPersistence.create(header, {
      inheritedEventCount: SessionLogOffset(6), parentSource: { sessionId: sid('parent'), endSeq: SessionLogOffset(6), continuation },
    })
    await child.close()
    await parent.append([turn(6, 2)])
    await parent.close()
    const other = await up(schema)
    const reopened = await other.sessionPersistence.open(sid('child'), 'write')
    expect(reopened.inheritedEventCount).toBe(6)
    expect((await reopened.read()).events.map(e => e.type).slice(-2)).toEqual(['turn/end', 'session/end-seed'])
    await reopened.close()
    await expect(ctx.sessionPersistence.create({ ...meta('bad'), isSeeded: true })).rejects.toBeInstanceOf(TypeError)
  })

  it('分叉：父会话不存在、父会话没那么长、继承条数对不上都拒绝，不留下子会话，同一个 id 还能再建', async () => {
    const schema = freshSchema()
    const ctx = await up(schema)
    const parent = await ctx.sessionPersistence.create(meta('parent'))
    await parent.append(oneTurnLog())
    const fork = (parentId: string, endSeq: number, inherited = endSeq) => ctx.sessionPersistence.create({ ...meta('child'), isSeeded: true }, {
      inheritedEventCount: SessionLogOffset(inherited),
      parentSource: {
        sessionId: sid(parentId), endSeq: SessionLogOffset(endSeq),
        continuation: [{ type: 'session/end-seed', seq: SessionSeq(endSeq), time: 9, data: { inherited: true } } as unknown as SessionEvent],
      },
    })
    await expect(fork('nobody', 6)).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
    await expect(fork('parent', 7)).rejects.toMatchObject({ code: 'SESSION_FORK_PREFIX_NOT_PERSISTED' })
    await expect(fork('parent', 6, 5)).rejects.toMatchObject({ code: 'SESSION_FORK_INHERITED_COUNT_MISMATCH' })
    expect(await ctx.sessionPersistence.stat(sid('child'))).toBeUndefined()
    expect((await ctx.sessionPersistence.list()).map(s => s.header.id)).toEqual(['parent'])
    const child = await fork('parent', 6)
    expect((await child.read()).events).toHaveLength(7)
    await child.close()
    await parent.close()
  })

  it('不支持永久删除：能力里说明白，硬要删就明确报错，会话还在', async () => {
    const ctx = await up(freshSchema())
    const handle = await ctx.sessionPersistence.create(meta('keep'))
    await handle.flush()
    await handle.close()
    expect(ctx.sessionPersistence.capabilities()).toEqual({ delete: false })
    await expect(ctx.sessionPersistence.reserveDeletion(sid('keep'))).rejects.toMatchObject({ code: 'SESSION_DELETE_UNSUPPORTED' })
    expect(await ctx.sessionPersistence.stat(sid('keep'))).toBeDefined()
  })

  it('库的标识和会话的 revision 重启后不变，搜索索引不用重建；换一个 schema 标识就不同', async () => {
    const schema = freshSchema()
    const first = await up(schema)
    const handle = await first.sessionPersistence.create(meta('same'))
    await handle.append(oneTurnLog())
    await handle.close()
    const before = await first.sessionPersistence.stat(sid('same'))
    const second = await up(schema)
    expect(second.sessionPersistence.persistenceId).toBeDefined()
    expect(second.sessionPersistence.persistenceId).toBe(first.sessionPersistence.persistenceId)
    expect((await second.sessionPersistence.stat(sid('same')))?.revision).toBe(before?.revision)
    expect((await up(freshSchema())).sessionPersistence.persistenceId).not.toBe(first.sessionPersistence.persistenceId)
  })

  it('从 JSONL 搬进来：内容逐条一致；重复跑会跳过；旧文件不变；搬完能续写', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-pg-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const old = new Context()
    await old.plugin(MemorySessionDataService)
    await old.plugin(SessionStore)
    await old.plugin(jsonl, { root })
    const expected = new Map<string, readonly SessionEvent[]>()
    for (let i = 0; i < 12; i += 1) {
      const handle = await old.sessionPersistence.create(meta('old-' + i, '/workspace/users/u' + (i % 3)))
      await handle.append(oneTurnLog())
      if (i % 2) await handle.append([turn(6, 2)])
      await handle.close()
      expected.set('old-' + i, await readAll(old.sessionPersistence, 'old-' + i))
    }
    await old.fiber.dispose()
    const digest = async (): Promise<string> => {
      const hash = createHash('sha256')
      const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(d => d.isFile()).map(d => join(d.parentPath, d.name)).sort()
      for (const f of files) hash.update(f).update(await readFile(f))
      return hash.digest('hex')
    }
    const before = await digest()

    const schema = freshSchema()
    const first = await up(schema, { importJsonlRoot: root })
    expect((await first.sessionPersistence.list()).length).toBe(12)
    for (const [id, events] of expected) expect(await readAll(first.sessionPersistence, id)).toEqual(events)
    const handle = await first.sessionPersistence.open(sid('old-0'), 'write')
    await handle.append([turn(6, 9)])
    await handle.close()

    const second = await up(schema, { importJsonlRoot: root })
    expect((await second.sessionPersistence.list()).length).toBe(12)
    // 第二次启动没有用旧文件覆盖新内容
    expect(await readAll(second.sessionPersistence, 'old-0')).toHaveLength(7)
    expect(await digest()).toBe(before)
  })

  it('200 个会话同时写，每个都连续、不串', async () => {
    const schema = freshSchema()
    const ctx = await up(schema)
    const sessions = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const session = await createLiveSession(ctx, { id: sid('c' + i) })
      await ctx.sessionPersistence.create(session.header)
      return session
    }))
    for (let n = 1; n <= 3; n += 1) {
      await Promise.all(sessions.map(async (session) => {
        session.append('turn/start', { turn: n })
        session.append('turn/end', { turn: n, reason: { kind: 'completed' } })
        await ctx.sessions.flush(session)
      }))
    }
    const { rows } = await admin.query(`SELECT count(*)::int AS sessions, min(event_count) AS lo, max(event_count) AS hi, (SELECT count(*)::int FROM ${schema}.session_events) AS events FROM ${schema}.sessions`)
    expect(rows).toEqual([{ sessions: 200, lo: 6, hi: 6, events: 1200 }])
  }, 30_000)
})
