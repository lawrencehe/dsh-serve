import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAppLog } from '../lib/app-log.js'
import { createIssueBoard } from '../lib/issues.js'

function setup(options = {}) {
  const rows = []
  let now = Date.parse('2026-01-02T03:04:05Z')
  const log = createAppLog({ pod: 'p0', now: () => now, emit: (record, line) => rows.push({ record, line, json: JSON.parse(line) }), lookup: (sid) => (sid === 's1' ? { turn: 3, user: 'u1' } : {}), ...options })
  return { rows, log, logger: (p = 'biz', m = 'mod') => log.service.logger(p, m), tick: (ms) => { now += ms } }
}

test('一条日志：来源、会话、轮次、用户自动补，其余字段进 data', () => {
  const { rows, logger } = setup()
  logger().with({ sessionId: 's1' }).info('query.done', { ms: 12, rows: 3 })
  assert.deepEqual(rows[0].json, { ts: '2026-01-02T03:04:05.000Z', t: Date.parse('2026-01-02T03:04:05Z'), pod: 'p0', level: 'info', plugin: 'biz', module: 'mod', event: 'query.done', sid: 's1', turn: 3, user: 'u1', data: { ms: 12, rows: 3 } })
})

test('级别：默认不记 debug，可以按插件单独调', () => {
  const { rows, logger } = setup({ levels: { chatty: 'debug', quiet: 'error', bad: '乱写' } })
  for (const p of ['biz', 'chatty', 'quiet', 'bad']) for (const l of ['debug', 'info', 'warn', 'error']) logger(p)[l]('e')
  const got = (p) => rows.filter((r) => r.json.plugin === p).map((r) => r.json.level).join()
  assert.deepEqual([got('biz'), got('chatty'), got('quiet'), got('bad')], ['info,warn,error', 'debug,info,warn,error', 'error', 'info,warn,error'])
})

test('错误：带名称、信息、错误码、堆栈和原因；直接传 Error 或一句话也行', () => {
  const { rows, logger } = setup()
  const e = new TypeError('fetch failed', { cause: Object.assign(new Error('连不上'), { code: 'ECONNREFUSED' }) })
  logger().error('a', { error: e }); logger().error('b', e); logger().error('c', '一句话'); logger().error('d', { error: { code: 'X1' } })
  for (const r of rows.slice(0, 2)) { assert.equal(r.json.err.name, 'TypeError'); assert.equal(r.json.err.cause, 'ECONNREFUSED 连不上'); assert.match(r.json.err.stack, /app-log\.test/) }
  assert.equal(rows[2].json.msg, '一句话'); assert.equal(rows[3].json.err.code, 'X1')
})

test('口令打码：按字段名，也看文本里的；token 用量是数字，不打码', () => {
  const { rows, logger } = setup()
  logger().info('e', { apiKey: 'AAAA1111', nested: { password: 12345678, Authorization: 'Bearer abcdefghijkl' }, tokens: 1200, note: '用 token=SECRETVALUE 调的', msg: 'Bearer abcdefghijkl' })
  const { data, msg } = rows[0].json
  assert.deepEqual([data.apiKey, data.nested.password, data.nested.Authorization, data.tokens], ['***', '***', '***', 1200])
  assert.ok(!rows[0].line.includes('SECRETVALUE') && !rows[0].line.includes('abcdefghijkl')); assert.equal(msg, 'Bearer ***')
})

test('怪东西也能记、不抛错，结果总是合法 JSON', () => {
  const { rows, logger } = setup()
  const loop = { a: 1 }; loop.self = loop
  const bad = { get boom() { throw new Error('x') } }
  logger().info('e', { loop, bad, big: 10n, fn() {}, sym: Symbol('s'), nan: NaN, map: new Map([[1, 2]]), buf: Buffer.alloc(9), when: new Date(0), none: undefined, deep: { b: { c: { d: { e: 1 } } } } })
  const { data } = rows[0].json
  assert.equal(data.loop.self, '[循环引用]'); assert.equal(data.bad.boom, '[读取失败]'); assert.equal(data.big, '10'); assert.equal(data.nan, 'NaN'); assert.equal(data.when, '1970-01-01T00:00:00.000Z')
  const l = logger()
  for (const f of [null, 1, 'x', [], new Proxy({}, { ownKeys() { throw new Error('x') } })]) { l.info('e', f); l.with(f).error('e') }
  l.info(undefined); l.info({}); l.info(Symbol('x'))
})

test('单条硬上限：再大也不超 10 KB，仍是合法 JSON，关键字段都在', () => {
  const { rows, logger } = setup()
  const zh = '汉'.repeat(5000), err = new Error(zh); err.stack = zh.repeat(3)
  const ctl = String.fromCharCode(1).repeat(5000)      // 控制字符在 JSON 里占 6 个字节
  logger().error('e', { sessionId: 's1', msg: zh, error: err, list: Array.from({ length: 1000 }, () => zh) })
  logger().info('f', Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['k' + i, zh])))
  logger().error('g', { sessionId: 's1', msg: ctl, error: Object.assign(new Error(ctl), { code: 'C' }) })
  for (const { line, json } of rows) { assert.ok(Buffer.byteLength(line) <= 10240, String(Buffer.byteLength(line))); assert.equal(json.truncated, true); assert.ok(json.size > 10240) }
  assert.deepEqual([rows[0].json.sid, rows[0].json.level, rows[0].json.err.name], ['s1', 'error', 'Error'])
  assert.equal(rows[2].json.err.code, 'C')
})

test('刷屏的插件被限流，不影响别的插件，也挤不掉它自己的报错', () => {
  const { rows, log, logger, tick } = setup({ perSecond: 10, burst: 20 })
  for (let i = 0; i < 100; i += 1) logger('noisy').info('e')
  logger('noisy').error('坏了'); logger('other').info('e')
  assert.deepEqual([rows.filter((r) => r.json.plugin === 'noisy' && r.json.level === 'info').length, rows.filter((r) => r.json.level === 'error').length, rows.filter((r) => r.json.plugin === 'other').length], [20, 1, 1])
  assert.equal(log.takeLimited(), 80); assert.equal(log.takeLimited(), 0)
  tick(1000); for (let i = 0; i < 100; i += 1) logger('noisy').info('e')
  assert.equal(rows.filter((r) => r.json.plugin === 'noisy' && r.json.level === 'info').length, 30)
})

test('业务报错进「平台问题」：同一插件、模块、事件合并成一条，warn 不进', () => {
  const board = createIssueBoard()
  const { logger } = setup({ emit: (r) => board.add(r) })
  logger('biz', 'price').error('query.failed', { sessionId: 's1', error: new Error('超时 1') })
  logger('biz', 'price').error('query.failed', { sessionId: 's2', error: new Error('换了个原因') })
  logger('biz', 'price').warn('query.slow'); logger('biz', 'other').error('query.failed')
  const items = board.list(Date.parse('2026-01-02T03:05:00Z'))
  assert.deepEqual(items.map((i) => [i.kind, i.origin, i.count]).sort(), [['app', 'biz/other', 1], ['app', 'biz/price', 2]])
  assert.match(items.find((i) => i.count === 2).title, /^query\.failed：换了个原因/); assert.match(items.find((i) => i.count === 2).sample, /会话 s2/)
})
