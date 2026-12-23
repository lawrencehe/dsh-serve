// 模型请求通道上的那段转交代码：它坏了影响的是所有回答，所以每一种结束方式都要有题目
import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { passThrough } from '../lib/passthrough.js'

const chunks = () => [{ type: 'block-start', index: 0 }, { type: 'text-delta', text: '甲' }, { type: 'text-delta', text: '乙' }, { type: 'usage', usage: { totalTokens: 3 } }, { type: 'finish', reason: { kind: 'stop' } }]
function source(list, { failAt = -1, error = new Error('boom'), ret } = {}) {
  const state = { nexts: 0, returns: 0, done: false }
  const it = {
    [Symbol.asyncIterator]() { return this },
    async next() { state.nexts += 1; await null; const i = state.nexts - 1; if (i === failAt) { state.done = true; throw error } if (i >= list.length) { state.done = true; return { done: true, value: ret } } return { done: false, value: list[i] } },
    async return(v) { state.returns += 1; state.done = true; return { done: true, value: v } },
  }
  return { it, state }
}
const drain = async (g) => { const out = []; for await (const c of g) out.push(c); return out }

test('每一片原样、按原顺序交出去：同一个对象，不多不少', async () => {
  const list = chunks(), { it, state } = source(list), seen = [], ends = []
  const out = await drain(passThrough(it, { onChunk: (c) => seen.push(c), onEnd: (e) => ends.push(e) }))
  assert.equal(out.length, list.length)
  out.forEach((c, i) => assert.equal(c, list[i], '第 ' + i + ' 片必须是同一个对象'))
  assert.deepEqual(seen, list)
  assert.deepEqual(ends, [{ error: undefined }])
  assert.equal(state.returns, 0, '正常结束不该再去关 source')
})

test('不攒：下游拿到第一片之前，source 只被要过一片', async () => {
  const { it, state } = source(chunks()), g = passThrough(it, {})
  await g.next(); assert.equal(state.nexts, 1)
  await g.next(); assert.equal(state.nexts, 2)
  await g.return()
})

test('source 的返回值原样传下去', async () => {
  const { it } = source([{ type: 'a' }], { ret: { final: 1 } }), g = passThrough(it, {})
  await g.next()
  assert.deepEqual(await g.next(), { done: true, value: { final: 1 } })
})

test('source 中途出错：同一个错误对象抛给下游，onEnd 拿到它，不再去关 source', async () => {
  const error = Object.assign(new Error('上游断了'), { failure: { status: 502 } }), { it, state } = source(chunks(), { failAt: 2, error }), ends = [], out = []
  await assert.rejects(async () => { for await (const c of passThrough(it, { onEnd: (e) => ends.push(e) })) out.push(c) }, (e) => e === error)
  assert.equal(out.length, 2, '出错前的两片已经交出去')
  assert.equal(ends.length, 1); assert.equal(ends[0].error, error)
  assert.equal(state.returns, 0)
})

test('下游中途不要了（break）：source 被关掉，只关一次，onEnd 只叫一次', async () => {
  const { it, state } = source(chunks()), ends = []
  for await (const c of passThrough(it, { onEnd: (e) => ends.push(e) })) { if (c.type === 'text-delta') break }
  assert.equal(state.returns, 1); assert.equal(state.nexts, 2, '停下以后不再向 source 要')
  assert.deepEqual(ends, [{ error: undefined }])
})

test('下游往里塞错误（throw）：source 被关掉，错误原样出来，onEnd 记下它', async () => {
  const { it, state } = source(chunks()), ends = [], g = passThrough(it, { onEnd: (e) => ends.push(e) }), mine = new Error('下游的错')
  await g.next()
  await assert.rejects(() => g.throw(mine), (e) => e === mine)
  assert.equal(state.returns, 1); assert.equal(ends.length, 1); assert.equal(ends[0].error, mine)
})

test('旁边看的代码自己出错，流不受影响：onChunk、onEnd、onError 都抛', async () => {
  const list = chunks(), { it } = source(list)
  const out = await drain(passThrough(it, { onChunk() { throw new Error('看的时候出错') }, onEnd() { throw new Error('结束时出错') }, onError() { throw new Error('报错的也出错') } }))
  assert.deepEqual(out, list)
})

test('关 source 时出错不往外抛', async () => {
  const { it } = source(chunks()); it.return = async () => { throw new Error('关不上') }
  const errors = []
  for await (const _ of passThrough(it, { onError: (w) => errors.push(w) })) break
  assert.deepEqual(errors, ['return'])
})

test('没有 return 方法的 source、同步的可迭代对象都能用', async () => {
  const list = chunks(), { it } = source(list); delete it.return
  for await (const _ of passThrough(it, {})) break
  assert.deepEqual(await drain(passThrough(list, {})), list)
})

test('不给任何钩子也照常转交', async () => { const list = chunks(); assert.deepEqual(await drain(passThrough(source(list).it)), list) })

test('每次碰 source 都经过 wrap：source 里面能看到带进去的异步上下文，外面看不到', async () => {
  const als = new AsyncLocalStorage(), inside = []
  const src = { [Symbol.asyncIterator]() { return this }, i: 0, async next() { await null; inside.push(als.getStore()); return this.i++ < 2 ? { done: false, value: this.i } : { done: true } }, async return() { inside.push('return:' + als.getStore()); return { done: true } } }
  const g = passThrough(src, { wrap: (fn) => als.run('scope', fn) })
  await g.next(); assert.equal(als.getStore(), undefined)
  await g.return()
  assert.deepEqual(inside, ['scope', 'return:scope'])
})

test('大量分片：一片不丢，顺序不乱', async () => {
  const list = Array.from({ length: 20000 }, (_, i) => ({ type: 'text-delta', text: String(i) }))
  const out = await drain(passThrough(source(list).it, { onChunk() {} }))
  assert.equal(out.length, list.length); assert.ok(out.every((c, i) => c === list[i]))
})
