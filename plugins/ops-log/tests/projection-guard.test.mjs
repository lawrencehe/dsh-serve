// 会话投影守卫的题目。lib/projection-guard.js 站在主流程上，改它之前先补这里的题目。
//   node --test plugins/ops-log/tests/projection-guard.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { clean, guardDefinition, installGuard } from '../lib/projection-guard.js'

const run = (value) => { const found = []; return { out: clean(value, new WeakSet(), (p) => found.push(p)), found } }
const roundTrips = (v) => assert.deepStrictEqual(JSON.parse(JSON.stringify(v)), v)

test('合规的状态原样返回：同一个对象，不产生新对象，不报告', () => {
  for (const v of [{ a: 1, b: null, c: [1, { d: 'x' }], e: { f: false } }, [], {}, null, 0, 'x', true, [1, [2, [3]]]]) {
    const { out, found } = run(v)
    assert.equal(out, v); assert.deepEqual(found, [])
  }
})

test('值为 undefined 的键被去掉（含嵌套对象和数组里的对象），其余内容和引用不变，报告路径', () => {
  const keep = { x: 1 }, list = [keep, { y: undefined, z: 2 }]
  const v = { a: undefined, keep, view: { followups: undefined, turn: 3 }, list, n: null }
  const { out, found } = run(v)
  assert.deepEqual(out, { keep: { x: 1 }, view: { turn: 3 }, list: [{ x: 1 }, { z: 2 }], n: null })
  roundTrips(out)
  assert.equal(out.keep, keep); assert.equal(out.list[0], keep)          // 没问题的子树还是原来的对象
  assert.deepEqual(found.sort(), ['a', 'list.y', 'view.followups'])
  assert.equal('a' in v, true)                                            // 不改原对象
})

test('确认过干净的对象下次直接跳过：同一个子树不重复走', () => {
  const seen = new WeakSet()
  let reads = 0
  const big = { get items() { reads += 1; return 1 } }
  const first = clean({ big, t: 1 }, seen, () => {})
  const second = clean({ ...first, t: 2 }, seen, () => {})
  assert.equal(second.big, big); assert.equal(reads, 1)
})

test('不是普通对象的值原样放过，不展开也不报错', () => {
  const m = new Map([['k', undefined]]), d = new Date(0)
  class Box { constructor() { this.v = undefined } }
  const b = new Box()
  const { out, found } = run({ m, d, b })
  assert.equal(out.m, m); assert.equal(out.d, d); assert.equal(out.b, b); assert.deepEqual(found, [])
})

test('套上守卫的投影：init 和 apply 的结果都被纠正，没变化时返回原状态，原函数抛的错原样抛出', () => {
  const reports = []
  const def = guardDefinition({
    key: 'demo', stateVersion: 1, stateSchema: {},
    init: () => ({ n: 0, note: undefined }),
    apply: (s, e) => e.type === 'bad' ? { ...s, n: s.n + 1, note: undefined } : e.type === 'boom' ? (() => { throw new Error('boom') })() : e.type === 'ok' ? { ...s, n: s.n + 1 } : s,
    wire: { marker: true },
  }, (key, path) => reports.push(key + ':' + path))
  const s0 = def.init()
  assert.deepEqual(s0, { n: 0 }); roundTrips(s0)
  assert.equal(def.apply(s0, { type: 'other' }), s0)
  const s1 = def.apply(s0, { type: 'bad' })
  assert.deepEqual(s1, { n: 1 }); roundTrips(s1)
  assert.deepEqual(def.apply(s1, { type: 'ok' }), { n: 2 })
  assert.throws(() => def.apply(s1, { type: 'boom' }), /boom/)
  assert.deepEqual(reports, ['demo:note', 'demo:note'])
  assert.equal(def.wire.marker, true); assert.equal(def.key, 'demo'); assert.equal(def.stateVersion, 1)
})

test('不存盘的状态（没有 stateVersion）不套守卫', () => {
  const def = { key: 'mem', init: () => ({ a: undefined }), apply: (s) => s }
  assert.equal(guardDefinition(def, () => {}), def)
})

test('守卫自己出错时：报告一次，原样交出原函数的结果，不影响折叠', () => {
  const errors = []
  const hostile = new Proxy({}, { ownKeys() { throw new Error('proxy says no') } })
  const def = guardDefinition({ key: 'weird', stateVersion: 1, init: () => ({}), apply: () => ({ hostile }) }, (key, path, error) => errors.push([key, path, String(error?.message)]))
  const out = def.apply({}, {})
  assert.equal(out.hostile, hostile)
  assert.deepEqual(errors, [['weird', null, 'proxy says no']])
  // 报告函数自己抛错也不影响
  const def2 = guardDefinition({ key: 'w2', stateVersion: 1, init: () => ({}), apply: () => ({ a: undefined }) }, () => { throw new Error('report broke') })
  assert.doesNotThrow(() => def2.apply({}, {}))
})

test('装到服务上：之后注册的都经过守卫，this 和其余参数原样传下去；卸下后恢复原函数', () => {
  const calls = []
  const service = { register(registration, extra) { calls.push({ self: this, registration, extra }); return 'handle' } }
  const original = service.register
  const caller = Object.create(service)          // 上游是经代理调用的，this 不是服务本身
  const off = installGuard(service, () => {})
  assert.equal(caller.register({ key: 'k', stateVersion: 1, init: () => ({ a: undefined }), apply: (s) => s }, 'more'), 'handle')
  assert.equal(calls[0].self, caller); assert.equal(calls[0].extra, 'more')
  assert.deepEqual(calls[0].registration.init(), {})
  off()
  assert.equal(service.register, original)
  assert.throws(() => installGuard({}, () => {}), /上游接口变了/)
})
