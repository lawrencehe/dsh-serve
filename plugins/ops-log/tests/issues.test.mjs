// node --test plugins/ops-log/tests/issues.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { createIssueBoard, fingerprint, issueOf } from '../lib/issues.js'

const T = Date.parse('2030-01-01T00:00:00Z'), H = 3600_000
const at = (h) => new Date(T + h * H).toISOString()
const err = (h, message, logger = 'p') => ({ ts: at(h), source: 'log', event: 'error', logger, message })

test('只收四种：error 日志、插件加载失败、预设不可用、告警；warn、info、请求等不收', () => {
  const b = createIssueBoard()
  for (const r of [
    { ts: at(0), source: 'log', event: 'warn', logger: 'p', message: 'w' }, { ts: at(0), source: 'log', event: 'info', logger: 'p', message: 'i' },
    { ts: at(0), source: 'request', event: 'http', status: 500 }, { ts: at(0), source: 'alert', event: 'webhook-error' }, { ts: 'bad', source: 'log', event: 'error', message: 'x' }, null,
  ]) b.add(r)
  assert.deepEqual(b.list(T), [])
  b.add(err(0, 'boom'))
  b.add({ ts: at(0), source: 'status', event: 'failed', plugin: 'a', entry: 'a-entry', error: 'Error: no dep\n  at x' })
  b.add({ ts: at(0), source: 'preset', event: 'broken', preset: 'main', broken: 'missing plugin' })
  b.add({ ts: at(0), source: 'alert', event: 'raised', rule: 'r1', title: '写失败', hint: '重启后消失', count: 1, sample: 's' })
  assert.deepEqual(b.list(T).map((i) => i.kind).sort(), ['alert', 'error', 'plugin', 'preset'])
  assert.ok(b.list(T).every((i) => i.kindLabel && i.first && i.last && i.count === 1))
})

test('同一种问题合并成一条：会话号、数字不同也算同一种，次数累加，原文和时间取最近的', () => {
  const b = createIssueBoard()
  b.add(err(0, 'write for "session-0a1b2c3d-1111-2222-3333-444455556666" failed after 120 ms\n  at a'))
  b.add(err(2, 'write for "9f8e7d6c-1111-2222-3333-444455556666" failed after 7301 ms\n  at b'))
  b.add(err(1, 'write for "0a1b2c3d-1111-2222-3333-444455556666" failed after 55 ms'))
  b.add(err(1, '另一种报错'))
  b.add(err(1, 'write for "x" failed after 55 ms', 'other-logger'))
  const list = b.list(T + 2 * H)
  assert.equal(list.length, 3)
  const merged = list.find((i) => i.count === 3)
  assert.equal(merged.first, at(0)); assert.equal(merged.last, at(2)); assert.match(merged.sample, /7301 ms\n  at b/)
  assert.equal(list[0], merged)                                    // 最近出现的在前
  assert.equal(fingerprint('a 12 b\nsecond line'), 'a N b')
})

test('告警按规则合并，次数用告警自己汇报的', () => {
  const b = createIssueBoard()
  b.add({ ts: at(0), source: 'alert', event: 'raised', rule: 'r1', title: '写失败', count: 1, sample: 'a' })
  b.add({ ts: at(1), source: 'alert', event: 'ongoing', rule: 'r1', title: '写失败', hint: 'h', count: 41, sample: 'b' })
  const [a] = b.list(T + H)
  assert.equal(a.count, 42); assert.equal(a.sample, 'b'); assert.equal(a.hint, 'h'); assert.equal(a.origin, 'r1')
})

test('保留期：最后一次出现满 48 小时后不再列出；期间再出现就继续留着', () => {
  const b = createIssueBoard({ retainMs: 48 * H })
  b.add(err(0, 'once'))
  b.add(err(0, 'again')); b.add(err(40, 'again'))
  assert.equal(b.list(T + 48 * H).length, 2)
  assert.deepEqual(b.list(T + 48 * H + 1).map((i) => i.title), ['again'])
  assert.deepEqual(b.list(T + 88 * H + 1), [])
  b.add(err(100, 'once'))                                          // 消失以后再出现是新的一条，从 1 数起
  assert.equal(b.list(T + 100 * H)[0].count, 1)
})

test('插件加载失败、预设不可用是状态：恢复之前一直列着（过了保留期也在），恢复后按保留期消失', () => {
  const b = createIssueBoard({ retainMs: 48 * H })
  b.add({ ts: at(0), source: 'status', event: 'failed', plugin: 'a', error: 'e' })
  b.add({ ts: at(0), source: 'preset', event: 'snapshot', presets: [{ id: 'ok', ok: true }, { id: 'main', ok: false, broken: 'why' }] })
  let list = b.list(T + 100 * H)
  assert.equal(list.length, 2); assert.ok(list.every((i) => i.active))
  b.add({ ts: at(101), source: 'status', event: 'active', plugin: 'a' })
  b.add({ ts: at(101), source: 'preset', event: 'recovered', preset: 'main' })
  assert.deepEqual(b.list(T + 101 * H), [])                        // 早就过了保留期，恢复后立刻消失
  // 上一次进程留下的旧记录：只计数，不算正在发生，也不收掉现在的状态
  b.add({ ts: at(102), source: 'status', event: 'failed', plugin: 'b', error: 'e' })
  b.add({ ts: at(101), source: 'status', event: 'failed', plugin: 'a', error: 'e' }, true)
  b.add({ ts: at(101), source: 'status', event: 'active', plugin: 'b' }, true)
  list = b.list(T + 103 * H)
  assert.deepEqual(list.map((i) => [i.origin, i.active]), [['b', true], ['a', false]])
})

test('正在发生的排在最前；太多时丢掉最久没出现的，正在发生的不丢', () => {
  const b = createIssueBoard({ max: 3 })
  b.add({ ts: at(0), source: 'status', event: 'failed', plugin: 'a', error: 'e' })
  for (let i = 1; i <= 5; i += 1) b.add(err(i, '报错' + 'abcde'[i - 1]))
  const list = b.list(T + 5 * H)
  assert.equal(list.length, 3); assert.equal(list[0].kind, 'plugin')
  assert.deepEqual(list.slice(1).map((i) => i.title), ['报错e', '报错d'])
  assert.equal(issueOf({ ts: at(0), source: 'log', event: 'error', message: 'x'.repeat(5000) }).sample.length < 1600, true)
})
