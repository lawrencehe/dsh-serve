import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { PgConversationStore, pgFromEnv, type PgOptions } from '../src/pg-store.ts'
import { ConversationStore, type ConversationRecord, type MessageRecord } from '../src/store.ts'
import { hasPg, tempDatabase } from './pg-support.ts'

const msg = (id: string, query = 'q'): MessageRecord => ({ id, query, answer: 'a', inputs: {}, created_at: 1, status: 'normal', error: null })
const conv = (id: string, user: string, updated: number): ConversationRecord =>
  ({ id, user, name: id, inputs: {}, status: 'normal', created_at: updated, updated_at: updated, messages: [msg(id + '-m1')] })
const ids = (s: ConversationStore, user: string): string[] => s.list(user, 100).data.map(c => c.id).sort()

test('开关：没设 DSH_SERVE_SESSION_PG_HOST 就不用 PG', () => {
  assert.equal(pgFromEnv({ DSH_SERVE_SESSION_PG_PASSWORD: 'x' }), undefined)
  assert.equal(pgFromEnv({ DSH_SERVE_SESSION_PG_HOST: 'h' })?.database, 'dsh_serve')
})

describe('PG 会话索引', { skip: !hasPg }, () => {
  let base: Awaited<ReturnType<typeof tempDatabase>>, dir: string
  const stores: ConversationStore[] = []
  const open = async (overrides: Partial<PgOptions> = {}, init = true): Promise<PgConversationStore> => {
    const s = new PgConversationStore(dir, { ...base.options, ...overrides }, () => {})
    stores.push(s)
    if (init) await s.init()
    return s
  }
  before(async () => { base = await tempDatabase(); dir = await mkdtemp(join(tmpdir(), 'client-api-pg-')) })
  after(async () => { for (const s of stores) await s.close(); await base.drop(); await rm(dir, { recursive: true, force: true }) })

  test('换容器：列表、消息、改名、反馈、删除都看得到；换回来也不会读到旧的', async () => {
    const a = await open(), b = await open()
    await a.loadUser('u1')
    a.put(conv('c1', 'u1', 1)); await a.save('u1', a.get('c1', 'u1'))
    await b.loadUser('u1')
    assert.deepEqual(ids(b, 'u1'), ['c1'])
    const onB = b.get('c1', 'u1')!
    onB.name = '新名字'; onB.messages.push(msg('m2', '在 B 上问的')); await b.save('u1', onB)
    const held = a.get('c1', 'u1')!
    await a.loadUser('u1')
    assert.equal(a.get('c1', 'u1'), held, '就地更新，已拿在手里的对象仍然有效')
    assert.equal(held.name, '新名字')
    assert.deepEqual(held.messages.map(m => m.query), ['q', '在 B 上问的'])
    held.status = 'deleted'; await a.save('u1', held)
    await b.loadUser('u1')
    assert.deepEqual(ids(b, 'u1'), [])
  })

  test('按用户隔离：读不到别人的，也不能用同一个 id 覆盖别人的会话', async () => {
    const s = await open()
    await s.loadUser('owner'); await s.loadUser('intruder')
    s.put(conv('own', 'owner', 1)); await s.save('owner', s.get('own', 'owner'))
    assert.equal(s.get('own', 'intruder'), undefined)
    const fake = conv('own', 'intruder', 2)
    await assert.rejects(s.save('intruder', fake), /不属于该用户/)
    const t = await open()
    await t.loadUser('owner')
    assert.equal(t.get('own', 'owner')?.user, 'owner')
  })

  test('同一会话并发保存，最后留下的是最新内容', async () => {
    const s = await open()
    await s.loadUser('busy')
    const c = conv('b1', 'busy', 1); s.put(c)
    await Promise.all(Array.from({ length: 30 }, (_, i) => { c.messages.push(msg('x' + i)); return s.save('busy', c) }))
    const t = await open()
    await t.loadUser('busy')
    assert.equal(t.get('b1', 'busy')?.messages.length, 31)
  })

  test('没保存成功的一轮：恢复后下一次请求自动补上；没说过话的新会话不留空壳', async () => {
    const s = await open()
    await s.loadUser('flaky')
    const c = conv('f1', 'flaky', 1); s.put(c); await s.save('flaky', c)
    await base.db.query('ALTER TABLE client_api_conversations RENAME TO hidden')
    c.messages.push(msg('lost?', '断库时的提问'))
    const empty = { ...conv('f2', 'flaky', 2), messages: [] }
    s.put(empty)
    await assert.rejects(s.save('flaky', c))
    await assert.rejects(s.save('flaky', empty))
    await base.db.query('ALTER TABLE hidden RENAME TO client_api_conversations')
    await s.loadUser('flaky')
    const t = await open()
    await t.loadUser('flaky')
    assert.deepEqual(ids(t, 'flaky'), ['f1'])
    assert.equal(t.get('f1', 'flaky')?.messages.at(-1)?.query, '断库时的提问')
    assert.deepEqual(ids(s, 'flaky'), ['f1'])
  })

  test('C02 并发提交：版本号小的那一行晚提交，也不会漏读', async () => {
    const s = await open()
    await s.loadUser('gap')
    const insert = 'INSERT INTO client_api_conversations (id, user_id, status, data, rev, created_at, updated_at) VALUES ($1, $2, $3, $4, nextval(\'client_api_rev\'), now(), now())'
    const values = (id: string): unknown[] => [id, 'gap', 'normal', JSON.stringify(conv(id, 'gap', 1))]
    const slow = await base.db.connect()
    try {
      await slow.query('BEGIN')
      await slow.query(insert, values('g1'))          // 先拿到小的 rev，还没提交
      await base.db.query(insert, values('g2'))       // 后拿到大的 rev，先提交
      await s.loadUser('gap')
      assert.deepEqual(ids(s, 'gap'), ['g2'])
      await slow.query('COMMIT')
    } finally { slow.release() }
    await s.loadUser('gap')
    assert.deepEqual(ids(s, 'gap'), ['g1', 'g2'])
  })

  test('C01 两个实例同时改同一会话：各自的改动都留下，后写的不覆盖先写的', async () => {
    const a = await open(), b = await open(), c = await open()
    const messages = (): MessageRecord[] => [msg('m1'), msg('m2'), msg('m3')]
    await a.loadUser('both')
    a.put({ ...conv('w1', 'both', 1), messages: messages() }); await a.save('both', a.get('w1', 'both'))
    a.put({ ...conv('w2', 'both', 1), messages: messages() }); await a.save('both', a.get('w2', 'both'))
    await b.loadUser('both')
    const onA = a.get('w1', 'both')!, onB = b.get('w1', 'both')!
    // B 改名、给 m1 反馈；A 手里还是旧的，这时一轮答完，又给 m2 反馈
    onB.name = 'B 改的名'; onB.messages[0]!.feedback = 'like'; await b.save('both', onB)
    onA.messages.push({ ...msg('m4', 'A 上的一问'), created_at: 5 }); onA.updated_at = 5; onA.messages[1]!.feedback = 'dislike'
    await a.save('both', onA)
    // B 再答一轮：它也没有重新读过
    onB.messages.push({ ...msg('m5', 'B 上的一问'), created_at: 6 }); onB.updated_at = 6; await b.save('both', onB)
    await c.loadUser('both')
    const seen = c.get('w1', 'both')!
    assert.equal(seen.name, 'B 改的名')
    assert.deepEqual(seen.messages.map(m => [m.id, m.feedback]), [['m1', 'like'], ['m2', 'dislike'], ['m3', undefined], ['m4', undefined], ['m5', undefined]])
    assert.equal(seen.updated_at, 6)
    assert.deepEqual(JSON.parse(JSON.stringify(onB)), seen, '写的人手里的对象也并进了对方的改动')

    // 一边删除，另一边的一轮才答完：不能把删掉的又写回来
    const goneB = b.get('w2', 'both')!, lateA = a.get('w2', 'both')!
    goneB.status = 'deleted'; await b.save('both', goneB)
    lateA.messages.push(msg('late')); await a.save('both', lateA)
    await c.loadUser('both')
    assert.deepEqual(ids(c, 'both'), ['w1'])
    assert.equal(a.get('w2', 'both'), undefined)

    // 撤销自己给的反馈也是改动；真正同时写，一条都不丢
    onB.messages[0]!.feedback = undefined; await b.save('both', onB)
    await a.loadUser('both')
    await Promise.all([a, b].flatMap((s, k) => Array.from({ length: 10 }, async (_, i) => {
      const r = s.get('w1', 'both')!
      r.messages.push({ ...msg('p' + k + '-' + i), created_at: 10 + i }); await s.save('both', r)
    })))
    await c.loadUser('both')
    assert.equal(c.get('w1', 'both')!.messages.length, 25)
    assert.equal(c.get('w1', 'both')!.messages[0]!.feedback, undefined)
  })

  test('没有变化的会话不重复取', async () => {
    const s = await open()
    await s.loadUser('same')
    const c = conv('s1', 'same', 1); s.put(c); await s.save('same', c)
    c.name = '只在内存里改、还没保存'
    await s.loadUser('same')
    assert.equal(s.get('s1', 'same')?.name, '只在内存里改、还没保存')
  })

  test('从文件搬进来：逐条一致，已删除的也搬；重复跑不覆盖新内容；坏文件只影响自己；文件不变', async () => {
    const old = new ConversationStore(dir)
    await old.init()
    for (const u of ['f-a', 'f-b']) {
      await old.loadUser(u)
      old.put(conv(u + '1', u, 1)); old.put({ ...conv(u + '2', u, 2), status: 'deleted' })
      await old.save(u)
    }
    await writeFile(old.fileOf('broken'), '{坏的')
    const before = await readFile(old.fileOf('f-a'), 'utf8')
    const s = new PgConversationStore(dir, { ...base.options, importFiles: true }, () => {})
    stores.push(s)
    assert.equal(await s.init(), 4)
    await s.loadUser('f-a')
    assert.deepEqual(s.get('f-a1', 'f-a'), conv('f-a1', 'f-a', 1))
    assert.deepEqual(ids(s, 'f-a'), ['f-a1'])
    const c = s.get('f-a1', 'f-a')!; c.name = '搬完后改的'; await s.save('f-a', c)
    const again = new PgConversationStore(dir, { ...base.options, importFiles: true }, () => {})
    stores.push(again)
    assert.equal(await again.init(), 0)
    await again.loadUser('f-a')
    assert.equal(again.get('f-a1', 'f-a')?.name, '搬完后改的')
    assert.equal(await readFile(old.fileOf('f-a'), 'utf8'), before)
  })

  test('ownsAny：别的容器建的、已删除的都认得；库断开时已确认过的仍认得，其余报错', async () => {
    const a = await open(), b = await open()
    await a.loadUser('own')
    a.put(conv('own1', 'own', 1)); a.put({ ...conv('own2', 'own', 2), status: 'deleted' }); a.put(conv('own3', 'own', 3)); await a.save('own')
    assert.deepEqual([await b.ownsAny(['own1']), await b.ownsAny(['x', 'own2']), await b.ownsAny(['x'])], [true, true, false])
    const cut = await open({ port: 1 }, false)
    await assert.rejects(cut.ownsAny(['own3']))
    ;(b as unknown as { pool: { query: unknown } }).pool.query = async () => { throw new Error('库断了') }
    assert.equal(await b.ownsAny(['own1']), true)
    await assert.rejects(b.ownsAny(['own3']))
  })

  test('6 个容器同时首次启动，建表不冲突', async () => {
    await base.db.query('DROP TABLE client_api_conversations; DROP SEQUENCE client_api_rev')
    const all = await Promise.all(Array.from({ length: 6 }, () => open({}, false)))
    await Promise.all(all.map(s => s.init()))
  })

  test('连不上库、没设口令：明确报错', async () => {
    await assert.rejects((await open({ port: 1 }, false)).init())
    await assert.rejects((await open({ password: '' }, false)).init(), /DSH_SERVE_SESSION_PG_PASSWORD/)
  })
})
