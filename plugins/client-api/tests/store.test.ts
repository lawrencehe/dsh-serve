import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ConversationStore, userKey, type ConversationRecord } from '../src/store.ts'

const conv = (id: string, user: string, updated: number): ConversationRecord =>
  ({ id, user, name: id, inputs: {}, status: 'normal', created_at: updated, updated_at: updated, messages: [] })

test('会话按 user 隔离：别人的会话、已删除的会话都当作不存在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'client-api-'))
  try {
    const s = new ConversationStore(dir)
    await s.loadUser('u1'); await s.loadUser('u2')
    s.put(conv('a', 'u1', 1)); s.put(conv('b', 'u2', 2)); s.put({ ...conv('c', 'u1', 3), status: 'deleted' })
    assert.ok(s.get('a', 'u1'))
    assert.equal(s.get('a', 'u2'), undefined)
    assert.equal(s.get('c', 'u1'), undefined)
    assert.deepEqual(s.list('u1', 20).data.map(c => c.id), ['a'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('会话列表按更新时间倒序，last_id 翻页', async () => {
  const s = new ConversationStore(await mkdtemp(join(tmpdir(), 'client-api-')))
  await s.loadUser('u')
  for (let i = 1; i <= 5; i++) s.put(conv('c' + i, 'u', i))
  const p1 = s.list('u', 2)
  assert.deepEqual(p1.data.map(c => c.id), ['c5', 'c4'])
  assert.equal(p1.hasMore, true)
  const p3 = s.list('u', 2, 'c2')
  assert.deepEqual(p3.data.map(c => c.id), ['c1'])
  assert.equal(p3.hasMore, false)
  await rm(s.dir, { recursive: true, force: true })
})

test('消息列表正序，first_id 向前翻页', () => {
  const s = new ConversationStore('/nonexistent')
  const c = conv('c', 'u', 1)
  for (let i = 1; i <= 5; i++) c.messages.push({ id: 'm' + i, query: '', answer: '', inputs: {}, created_at: i, status: 'normal', error: null })
  assert.deepEqual(s.messages(c, 2).data.map(m => m.id), ['m4', 'm5'])
  assert.deepEqual(s.messages(c, 2, 'm4').data.map(m => m.id), ['m2', 'm3'])
  assert.equal(s.messages(c, 2, 'm4').hasMore, true)
})

const withDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'client-api-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}
const ids = (s: ConversationStore, user: string): string[] => s.list(user, 100).data.map(c => c.id).sort()

test('落盘后重新加载内容一致；并发 save 不丢、不写坏', () => withDir(async (dir) => {
  const s = new ConversationStore(dir)
  await s.init(); await s.loadUser('u')
  const saves = []
  for (let i = 0; i < 20; i++) { s.put(conv('c' + i, 'u', i)); saves.push(s.save('u')) }
  await Promise.all(saves)
  JSON.parse(await readFile(s.fileOf('u'), 'utf8'))
  const t = new ConversationStore(dir)
  await t.init(); await t.loadUser('u')
  assert.equal(t.list('u', 100).data.length, 20)
}))

test('一个用户一个文件：两个实例各写各的用户，互不覆盖', () => withDir(async (dir) => {
  const s1 = new ConversationStore(dir), s2 = new ConversationStore(dir)
  await s1.init(); await s2.init()
  await s1.loadUser('A'); await s2.loadUser('B')
  s1.put(conv('a1', 'A', 1)); await s1.save('A')
  s2.put(conv('b1', 'B', 1)); await s2.save('B')
  s1.put(conv('a2', 'A', 2)); await s1.save('A')
  const t = new ConversationStore(dir)
  await t.init(); await t.loadUser('A'); await t.loadUser('B')
  assert.deepEqual(ids(t, 'A'), ['a1', 'a2'])
  assert.deepEqual(ids(t, 'B'), ['b1'])
}))

test('同一用户并发首次加载只读一次，先写入的会话不会被后完成的加载冲掉', () => withDir(async (dir) => {
  const s = new ConversationStore(dir)
  await s.init()
  await Promise.all([s.loadUser('u').then(() => s.put(conv('x', 'u', 1))), s.loadUser('u'), s.loadUser('u')])
  assert.deepEqual(ids(s, 'u'), ['x'])
}))

test('一个用户的文件损坏只影响他自己，且不会被空数据覆盖', () => withDir(async (dir) => {
  const s = new ConversationStore(dir)
  await s.init()
  await writeFile(s.fileOf('bad'), '{坏的')
  await assert.rejects(s.loadUser('bad'), /会话文件读取失败/)
  assert.throws(() => s.put(conv('x', 'bad', 1)))
  assert.equal(await readFile(s.fileOf('bad'), 'utf8'), '{坏的')
  await s.loadUser('good')
  s.put(conv('g', 'good', 1)); await s.save('good')
}))

test('旧的 conversations.json 启动时按用户拆开，原文件改名留作备份；再次启动不重复', () => withDir(async (dir) => {
  const old = { conversations: { a: conv('a', 'u1', 1), b: conv('b', 'u2', 2), c: { ...conv('c', 'u1', 3), status: 'deleted' } } }
  await writeFile(join(dir, 'conversations.json'), JSON.stringify(old))
  const s = new ConversationStore(dir)
  assert.equal(await s.init(), 3)
  assert.deepEqual(ids(s, 'u1'), ['a'])
  const onDisk = JSON.parse(await readFile(s.fileOf('u1'), 'utf8'))
  assert.deepEqual(Object.keys(onDisk.conversations), ['a', 'c'], '已删除的会话也要搬，不能丢')
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'conversations.json.migrated'), 'utf8')), old)
  assert.equal(await new ConversationStore(dir).init(), 0)
}))

test('拆分中途失败后重来：以已经拆出、可能更新过的用户文件为准', () => withDir(async (dir) => {
  const first = new ConversationStore(dir)
  await first.init(); await first.loadUser('u1')
  first.put({ ...conv('a', 'u1', 9), name: '新名字' }); await first.save('u1')
  await writeFile(join(dir, 'conversations.json'), JSON.stringify({ conversations: { a: conv('a', 'u1', 1), b: conv('b', 'u1', 2) } }))
  const s = new ConversationStore(dir)
  await s.init()
  assert.equal(s.get('a', 'u1')!.name, '新名字')
  assert.deepEqual(ids(s, 'u1'), ['a', 'b'])
}))

test('userKey：普通 id 原样；特殊字符不能跳出目录，也不会撞到别人', () => withDir(async (dir) => {
  for (const u of ['user123456', '133', 'DC-OP-CP-01', 'a_b']) assert.equal(userKey(u), u)
  const odd = ['../u1', '..', '.', 'u1/../u2', 'a/b', 'a\\b', 'a b', 'a_b.', '用户', 'x'.repeat(300), 'a\0b', userKey('a/b')]
  for (const u of odd) assert.match(userKey(u), /^[A-Za-z0-9_-]+\.[0-9a-f]{16}$/, JSON.stringify(u))
  assert.equal(new Set([...odd, 'a_b'].map(userKey)).size, odd.length + 1)
  const s = new ConversationStore(dir)
  await s.init(); await s.loadUser('../../evil')
  s.put(conv('e', '../../evil', 1)); await s.save('../../evil')
  assert.equal((await readdir(join(dir, 'users'))).length, 1)
}))

test('ownsAny：没读进内存的、已删除的都认得；文件读不了就报错，不当作没有', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'client-api-'))
  try {
    const first = new ConversationStore(dir)
    await first.init(); await first.loadUser('u1')
    first.put(conv('a', 'u1', 1)); first.put({ ...conv('b', 'u1', 2), status: 'deleted' }); await first.save('u1')
    const s = new ConversationStore(dir)
    await s.init()
    assert.deepEqual([await s.ownsAny(['a']), await s.ownsAny(['x', 'b']), await s.ownsAny(['x']), await s.ownsAny(['toString'])], [true, true, false, false])
    await s.loadUser('u2'); s.put(conv('new', 'u2', 3))
    assert.equal(await s.ownsAny(['new']), true)
    const bad = new ConversationStore(dir)
    await writeFile(join(dir, 'users', 'broken.json'), '{')
    await assert.rejects(bad.ownsAny(['x']))
    await rm(join(dir, 'users', 'broken.json'))
    assert.equal(await bad.ownsAny(['x']), false, '修好以后不用重启')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
