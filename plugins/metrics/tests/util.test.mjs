import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionTracker, classifyError, dayOf, finishOf, firstContentTime, llmRow, percentile, redact, summarize, usageOf, userFromCwd } from '../lib/util.js'

const T0 = Date.UTC(2030, 0, 1, 15, 59, 0)          // UTC 15:59 = UTC+8 23:59
const usage = (i, o, c) => ({ inputTokens: i, outputTokens: o, totalTokens: i + o + c, cacheReadTokens: c })
const okStream = (t, u, kind = 'stop') => [
  { type: 'chunk', time: t + 400, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
  { type: 'text-chunks', time0: t + 400, index: 0, dt: [5, 5], texts: ['a', 'b'] },
  { type: 'chunk', time: t + 900, chunk: { type: 'usage', usage: u } },
  { type: 'chunk', time: t + 900, chunk: { type: 'finish', reason: { kind }, replayState: { response: { responseId: 'resp-1', stopReason: kind === 'stop' ? 'stop' : 'toolUse' } } } },
]
const errStream = (t, message, status) => [{ type: 'chunk', time: t, chunk: { type: 'finish', reason: { kind: 'error', failure: { message, code: 'INVALID_REQUEST', status, requestId: 'req-9' } } } }]
/** 一轮：一次失败重试 + 一次带工具的调用 + 工具 + 收尾调用 */
function turnEvents(t = T0) {
  let seq = 10
  const e = (type, time, data, extra = {}) => ({ type, seq: seq++, time, data, ...extra })
  return [
    e('user/message', t, { content: [{ type: 'text', text: '第1问' }], source: { kind: 'user', rpcId: 'r1' }, role: 'user' }, { surfaceOp: 'append' }),
    e('user/message', t, { content: [{ type: 'text', text: '<system-reminder>…' }], source: { kind: 'system' }, role: 'user' }),
    e('request/context', t, { provider: 'p', model: 'm', contextWindow: 1000 }),
    e('turn/start', t + 1, { turn: 1 }),
    e('step/start', t + 10, { turn: 1, step: 1 }),
    e('assistant/attempt', t + 110, { turn: 1, step: 1, stream: errStream(t + 110, '429 Too Many Requests', 429) }),
    e('assistant/message', t + 1110, { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' } }, usage: usage(100, 20, 900), stream: okStream(t + 110, usage(100, 20, 900), 'tool-calls') }),
    e('tool/call', t + 1120, { turn: 1, step: 1, callId: 'c1', name: 'lookup', arguments: '{"q":"x"}' }),
    e('tool/call', t + 1121, { turn: 1, step: 1, callId: 'c2', name: 'never_returns', arguments: '{}' }),
    e('tool/result', t + 1620, { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Error: LIMIT token=abcdef123456' }], isError: true } }, { sourceEventSeqs: [17] }),
    e('step/end', t + 1621, { turn: 1, step: 1 }),
    e('step/start', t + 1630, { turn: 1, step: 2 }),
    e('assistant/message', t + 2630, { turn: 1, step: 2, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' } }, usage: usage(50, 30, 2000), stream: okStream(t + 1630, usage(50, 30, 2000)) }),
    e('step/end', t + 2631, { turn: 1, step: 2 }),
    e('turn/end', t + 2640, { turn: 1, reason: { kind: 'completed' } }),
    e('session/title-llm-request', t + 2650, { titleProvider: 'x', route: { provider: 'p', model: 'm' }, system: '起标题的提示词', messages: [] }),
  ]
}
const run = (events, tracker = new SessionTracker()) => events.flatMap((ev) => tracker.feed(ev))
const of = (rows, kind) => rows.filter(([k]) => k === kind).map(([, r]) => r)

test('日期按 UTC+8 切', () => { assert.equal(dayOf(T0), '20300101'); assert.equal(dayOf(T0 + 60_000), '20300102') })

test('用户取自工作目录里 users 后面那一段', () => {
  assert.equal(userFromCwd('/workspace/users/alice'), 'alice')
  assert.equal(userFromCwd('/home/node/guide-test'), undefined)
  assert.equal(userFromCwd('/w/people/bob', 'people'), 'bob')
  assert.equal(userFromCwd(undefined), undefined)
})

test('用量分开记：直接输入、缓存命中、输出、总量各是各的，没给的记 null', () => {
  assert.deepEqual(usageOf({ inputTokens: 1005, outputTokens: 37, totalTokens: 10898, cacheReadTokens: 9856 }), { in: 1005, cache: 9856, cacheWrite: null, out: 37, reasoning: null, total: 10898, diff: 0 })
  assert.equal(usageOf({ inputTokens: 10, outputTokens: 5, totalTokens: 20 }).diff, 5, '总量和三项之和对不上时核对差不为 0')
  assert.equal(usageOf({ inputTokens: 10, outputTokens: 5 }).total, null)
  assert.equal(usageOf({ inputTokens: 10, outputTokens: 5 }).diff, null)
  assert.equal(usageOf(undefined).in, null)
})

test('报错分类', () => {
  assert.equal(classifyError('400: {"message":"Access denied, please make sure your account is in good standing.","code":"Arrearage"}', 400), 'arrears')
  assert.equal(classifyError('whatever', 429), 'rate_limit')
  assert.equal(classifyError('Rate limit reached for requests'), 'rate_limit')
  assert.equal(classifyError('403 <!DOCTYPE html><title>WAF拦截页面</title>'), 'blocked')
  assert.equal(classifyError('Request timed out.'), 'timeout')
  assert.equal(classifyError("This model's maximum context length is 1000000 tokens"), 'context')
  assert.equal(classifyError('fetch failed'), 'network')
  assert.equal(classifyError('upstream exploded', 502), 'server')
  assert.equal(classifyError('working-directory: directory does not exist'), 'other')
})

test('首字时间和结束帧', () => {
  assert.equal(firstContentTime(okStream(1000, usage(1, 1, 0))), 1400)
  assert.equal(firstContentTime([{ type: 'chunk', time: 5, chunk: { type: 'usage', usage: {} } }]), null)
  assert.deepEqual(finishOf(okStream(1000, usage(1, 1, 0))), { kind: 'stop', failure: null, responseId: 'resp-1', stopReason: 'stop' })
  assert.equal(finishOf(errStream(1, 'x', 400)).failure.status, 400)
})

test('一轮回答：模型调用（含失败重试）、工具（含出错和没返回的）、回答各出一行，键指回会话事件', () => {
  const rows = run(turnEvents())
  const calls = of(rows, 'call'), tools = of(rows, 'tool'), turns = of(rows, 'turn')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((c) => [c.ok, c.attempt, c.step, c.seq]), [[false, 1, 1, 15], [true, 2, 1, 16], [true, 1, 2, 22]])
  assert.equal(calls[0].errClass, 'rate_limit'); assert.equal(calls[0].status, 429); assert.equal(calls[0].requestId, 'req-9'); assert.equal(calls[0].ms, 100)
  assert.deepEqual([calls[1].in, calls[1].cache, calls[1].out, calls[1].total, calls[1].diff], [100, 900, 20, 1020, 0])
  assert.equal(calls[1].ms, 1000, '重试的那次从上一次失败结束算起'); assert.equal(calls[1].firstMs, 400)
  assert.equal(calls[1].responseId, 'resp-1'); assert.equal(calls[1].stop, 'tool-calls'); assert.equal(calls[1].model, 'm')
  assert.equal(tools.length, 2)
  assert.deepEqual([tools[0].name, tools[0].callSeq, tools[0].seq, tools[0].ms, tools[0].isError], ['lookup', 17, 19, 500, true])
  assert.ok(!tools[0].err.includes('abcdef123456'), '报错原文里的口令打码')
  assert.deepEqual([tools[1].name, tools[1].lost, tools[1].isError], ['never_returns', true, true])
  assert.equal(turns.length, 1)
  const t = turns[0]
  assert.deepEqual([t.turn, t.seq0, t.qSeq, t.entry, t.reason, t.steps, t.calls, t.failedCalls, t.tools, t.toolErrors], [1, 13, 10, 'workbench', 'completed', 2, 2, 1, 1, 1])
  assert.deepEqual([t.in, t.cache, t.out, t.total, t.maxIn, t.ms], [150, 2900, 50, 3100, 2050, 2639])
  assert.ok(!JSON.stringify(rows).includes('第1问') && !JSON.stringify(rows).includes('起标题的提示词'), '流水里没有正文')
  assert.deepEqual(of(rows, 'event').map((r) => [r.type, r.model, r.seq]), [['title/llm-request', 'm', 25]], '起标题的那次模型调用 dsh 不记用量，只记一条')
})

test('接口进来的提问没有 rpcId，入口记 api；回答报错带分类和原文开头；被中止记是谁中止的', () => {
  const ev = (type, seq, data) => ({ type, seq, time: T0 + seq, data })
  const rows = run([
    ev('turn/start', 1, { turn: 1 }),
    ev('user/message', 2, { content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
    ev('turn/end', 3, { turn: 1, reason: { kind: 'error', error: { message: '400: {"code":"Arrearage"} sk-abcdefgh12345678' } } }),
    ev('turn/start', 4, { turn: 2 }),
    ev('turn/end', 5, { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
  ])
  const [a, b] = of(rows, 'turn')
  assert.deepEqual([a.entry, a.qSeq, a.reason, a.errClass], ['api', 2, 'error', 'arrears'])
  assert.ok(!a.err.includes('sk-abcdefgh12345678'))
  assert.deepEqual([b.reason, b.abortBy, b.qSeq], ['aborted', 'user', null])
  assert.deepEqual([a.in, a.cache, a.out, a.total], [null, null, null, null], '一次带用量的调用都没有时合计记空，不记 0')
})

test('分位数', () => {
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([5, 1, 3, null], 50), 3)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9)
  assert.equal(percentile([7], 100), 7)
})

test('汇总：按人分开列 token，报错归类，长会话标出来，重复的行只算一次', () => {
  const meta = { sid: 's1', user: 'alice', cwd: '/w/users/alice', account: null }
  const rows = { call: [], tool: [], turn: [], event: [], proc: [{ t: T0 + 500, cpu: 0.5, eldP99: 12, rss: 300, heap: 100, memPct: 40, running: 2, sessions: 9 }] }
  for (const [k, r] of run(turnEvents())) if (rows[k]) rows[k].push({ ...r, ...meta, entry: r.entry ?? 'workbench' })
  rows.call.push({ ...rows.call[1] })                         // 补漏和实时各记了一次
  const bob = { sid: 's2', user: 'bob', cwd: '/w/users/bob', entry: 'api', account: null }
  rows.turn.push({ t: T0 + 5000, seq: 9, turn: 1, ms: 100, calls: 0, failedCalls: 1, total: 0, maxIn: 0, reason: 'error', errClass: 'arrears', err: 'Arrearage', ...bob })
  rows.call.push({ t: T0 + 4990, seq: 8, turn: 1, step: 1, ok: false, errClass: 'arrears', err: 'Arrearage', provider: 'p', model: 'm', ...bob })
  const s = summarize(rows, { from: T0 - 1000, to: T0 + 60_000, bucketMs: 60_000, longInputTokens: 2000 })
  assert.deepEqual([s.total.turns, s.total.calls, s.total.failedCalls, s.total.failedTurns, s.total.tools, s.total.toolErrors], [2, 2, 2, 1, 2, 2])
  assert.deepEqual([s.total.in, s.total.cache, s.total.out, s.total.total], [150, 2900, 50, 3100])
  assert.equal(s.total.titleCalls, 1)
  const alice = s.callers.find((c) => c.user === 'alice'), bobRow = s.callers.find((c) => c.user === 'bob')
  assert.deepEqual([alice.turns, alice.calls, alice.failedCalls, alice.in, alice.cache, alice.out, alice.total, alice.entry], [1, 2, 1, 150, 2900, 50, 3100, 'workbench'])
  assert.deepEqual(alice.long, ['s1'])
  assert.deepEqual([bobRow.turns, bobRow.failedTurns, bobRow.failedCalls, bobRow.entry], [1, 1, 1, 'api'])
  assert.deepEqual(s.errors.map((e) => [e.errClass, e.calls, e.turns]), [['arrears', 1, 1], ['rate_limit', 1, 0]])
  assert.equal(s.models[0].firstP50, 400); assert.equal(s.models[0].calls, 2); assert.equal(s.models[0].failedCalls, 2)
  assert.deepEqual(s.tools.map((t) => [t.name, t.n, t.errors]).sort(), [['lookup', 1, 1], ['never_returns', 1, 1]])
  assert.equal(s.failures.length, 3)
  assert.equal(s.series.length, 1); assert.equal(s.series[0].running, 2); assert.equal(s.series[0].cpu, 0.5)
  assert.equal(summarize(rows, { from: T0 + 3600_000, to: T0 + 7200_000 }).total.turns, 0, '时间范围外的不算')
})

test('一次模型请求一行：成功、供应商报错、流中途抛错、被放弃，各有各的结果', () => {
  const info = { t0: T0, provider: 'p', model: 'm', purpose: 'classify', sid: 's1' }
  const ok = llmRow(info, { now: T0 + 900, first: T0 + 300, usage: usage(100, 20, 900), finish: { kind: 'stop' } })
  assert.deepEqual([ok.ok, ok.ms, ok.firstMs, ok.in, ok.cache, ok.out, ok.total, ok.diff, ok.purpose, ok.sid, ok.stop], [true, 900, 300, 100, 900, 20, 1020, 0, 'classify', 's1', 'stop'])
  const bad = llmRow(info, { now: T0 + 50, first: null, finish: { kind: 'error', failure: { message: '400: {"code":"Arrearage"}', status: 400 } } })
  assert.deepEqual([bad.ok, bad.errClass, bad.status, bad.total, bad.firstMs], [false, 'arrears', 400, null, null])
  const thrown = llmRow({ ...info, sid: undefined }, { now: T0 + 50, first: null, error: Object.assign(new Error('fetch failed token=abcdef123456'), { failure: { status: 502 } }) })
  assert.deepEqual([thrown.ok, thrown.errClass, thrown.sid, thrown.status], [false, 'network', null, 502])
  assert.ok(!thrown.err.includes('abcdef123456'))
  const dropped = llmRow(info, { now: T0 + 50, first: T0 + 10 })
  assert.deepEqual([dropped.ok, dropped.errClass, dropped.err], [false, 'incomplete', null])
})

test('汇总：全部模型请求里，和会话日志对得上的不重复算，对不上的归到「会话之外」并记到人', () => {
  const meta = { sid: 's1', user: 'alice', cwd: '/w/users/alice', account: null }
  const rows = { call: [], tool: [], turn: [], event: [], proc: [], llm: [] }
  for (const [k, r] of run(turnEvents())) if (rows[k]) rows[k].push({ ...r, ...meta, entry: r.entry ?? 'workbench' })
  for (const c of rows.call) rows.llm.push({ t: c.t - 3, sid: 's1', user: 'alice', cwd: '/w/users/alice', provider: 'p', model: 'm', purpose: null, ok: c.ok, ms: 100, in: c.in, cache: c.cache, out: c.out, total: c.total, errClass: c.errClass })
  rows.llm.push({ t: T0 + 5, sid: 's1', user: 'alice', cwd: '/w/users/alice', provider: 'p', model: 'm', purpose: 'classify', ok: true, ms: 80, in: 500, cache: 0, out: 5, total: 505 })
  rows.llm.push({ t: T0 + 2700, sid: 's1', user: 'alice', cwd: '/w/users/alice', provider: 'p', model: 'm', purpose: 'title', ok: false, ms: 20, in: null, cache: null, out: null, total: null, errClass: 'arrears', err: 'Arrearage' })
  rows.llm.push({ t: T0 + 9000, sid: null, provider: 'p', model: 'small', purpose: null, ok: true, ms: 10, in: 7, cache: 0, out: 3, total: 10 })
  // 和失败的那次调用几乎同时结束、也失败了，但标了用途：不能把它当成那次调用
  rows.llm.push({ t: rows.call[0].t - 1, sid: 's1', user: 'alice', cwd: '/w/users/alice', provider: 'p', model: 'm', purpose: 'title', ok: false, ms: 5, in: null, cache: null, out: null, total: null, errClass: 'rate_limit' })
  const s = summarize(rows, { from: T0 - 1000, to: T0 + 60_000 })
  assert.deepEqual([s.requests.n, s.requests.failed, s.requests.outside, s.requests.outsideFailed], [7, 3, 4, 2])
  assert.equal(s.requests.total, 3100 + 505 + 10)
  assert.deepEqual([s.requests.outsideTokens.total, s.requests.outsideTokens.in], [515, 507])
  assert.deepEqual(s.outside.map((p) => [p.purpose, p.model, p.calls, p.failedCalls, p.noSession, p.total]), [['classify', 'm', 1, 0, 0, 505], [null, 'small', 1, 0, 1, 10], ['title', 'm', 2, 2, 0, 0]])
  const alice = s.callers.find((c) => c.user === 'alice')
  assert.deepEqual([alice.total, alice.calls, alice.extraCalls, alice.extraTotal], [3100, 2, 3, 505], '会话里的不变，会话之外的另列')
  assert.deepEqual(s.errors.find((e) => e.errClass === 'arrears').calls, 1)
})

test('汇总：外层只是转交了内层请求的用量（relay），不算一次请求；内层沿用外层的会话号，和会话日志配对', () => {
  const meta = { sid: 's1', user: 'alice', cwd: '/w/users/alice', account: null }
  const rows = { call: [], tool: [], turn: [], event: [], proc: [], llm: [] }
  for (const [k, r] of run(turnEvents())) if (rows[k]) rows[k].push({ ...r, ...meta, entry: r.entry ?? 'workbench' })
  const base = { sid: 's1', user: 'alice', cwd: '/w/users/alice', provider: 'p', model: 'm', purpose: null, ms: 100 }
  for (const c of rows.call) {
    rows.llm.push({ ...base, t: c.t - 20, ok: c.ok, in: c.in, cache: c.cache, out: c.out, total: c.total, errClass: c.errClass, nested: true, sidFromOuter: true })
    rows.llm.push({ ...base, t: c.t - 3, ok: c.ok, in: c.in, cache: c.cache, out: c.out, total: c.total, errClass: c.errClass, relay: true })
  }
  const s = summarize(rows, { from: T0 - 1000, to: T0 + 60_000 })
  assert.deepEqual([s.requests.n, s.requests.relayed, s.requests.outside, s.requests.total], [rows.call.length, rows.call.length, 0, 3100])
  assert.equal(s.callers.find((c) => c.user === 'alice').extraCalls ?? 0, 0)
})

test('口令打码', () => { assert.ok(!redact('Authorization: Bearer abcdefghijklmnop').includes('abcdefghijklmnop')) })
