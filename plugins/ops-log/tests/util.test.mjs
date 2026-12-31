// 运行：node --test plugins/ops-log/tests/   （改 lib/util.js 后、装进 dsh 容器前跑）
import test from 'node:test'
import assert from 'node:assert/strict'
import { sgtDay, redact, lineDiff, cleanUrl, formatArgs, safeJson, clip, compileAlertRules, createAlertTracker, alertText, DEFAULT_ALERT_RULES } from '../lib/util.js'

test('按 SGT 日期切文件：UTC 16:30 已是 SGT 次日', () => {
  assert.equal(sgtDay(Date.parse('2026-12-13T16:30:00Z')), '20261214')
  assert.equal(sgtDay(Date.parse('2026-12-13T15:59:59Z')), '20261213')
})

test('口令类内容打码', () => {
  for (const s of ['password: abc12345', 'clientSecret=zzzz9999', '"apiKey":"k-123456"', 'DSH_SERVE_PROXY_KEY=aaaaaaaabbbb',
    'Authorization: Bearer abcdefghijkl', 'git+ssh://u:sekret99@host/x', 'token=6TkuOOvVMAskNVF'])
    assert.ok(!/abc12345|zzzz9999|k-123456|aaaaaaaabbbb|abcdefghijkl|sekret99|6TkuOOvVMAskNVF/.test(redact(s)), s)
  assert.ok(!safeJson({ clientSecret: 'zzzzzzzz', nested: { password: 'p4ssw0rd!' } }).match(/zzzzzzzz|p4ssw0rd/))
})

test('普通配置不误打码', () => {
  for (const s of ['baseUrl: https://api.example.com', 'selectedDefault: entry-preset', 'keyEnv: DSH_SERVE_PROXY_KEY'])
    assert.equal(redact(s), s)
})

test('按行比较', () => {
  const d = lineDiff('a\nb\nc', 'a\nc\nd')
  assert.deepEqual(d, { removed: ['b'], added: ['d'] })
  assert.deepEqual(lineDiff(undefined, 'x'), { removed: [''], added: ['x'] })
})

test('URL 查询串里的 token 打码', () => {
  assert.equal(cleanUrl('/?token=abcdef&x=1'), '/?token=***&x=1')
  assert.equal(cleanUrl('/api/remote'), '/api/remote')
})

test('日志参数拼接与截断', () => {
  assert.equal(formatArgs(['x %s', 'y']), 'x y')
  assert.match(formatArgs([new Error('boom')]), /boom/)
  assert.match(clip('a'.repeat(20), 5), /^aaaaa…\(\+15\)$/)
})

const STALE = (id, why = 'TypeError: projection checkpoint is not losslessly JSON-serializable (a unit state violates the plain-JSON contract)') =>
  ({ logger: 'session-projection-cache', message: 'session projection cache: turn/end write for "' + id + '" failed (cache stays stale): ' + why })

test('内置规则：投影缓存写失败算告警，会话关闭瞬间的偶发失败和别的日志不算', () => {
  const t = createAlertTracker(compileAlertRules().rules)
  assert.deepEqual(t.feed({ logger: 'session-projection-cache', message: 'session projection cache: opened' }), [])
  assert.deepEqual(t.feed(STALE('s-00000001', 'SessionHandleClosedError: session "s-00000001": flush on a closed handle')), [])
  assert.deepEqual(t.feed({ ...STALE('s-00000001'), logger: 'someone-else' }), [])
  const [a] = t.feed(STALE('s-00000001'))
  assert.equal(a.event, 'raised'); assert.equal(a.rule, 'projection-cache-stale'); assert.equal(a.count, 1); assert.equal(a.subjects, 1)
  assert.match(a.hint, /会话列表里消失/); assert.match(a.sample, /not losslessly JSON-serializable/)
  // 别的原因的写失败（磁盘满等）同样算
  assert.equal(createAlertTracker(compileAlertRules().rules).feed(STALE('s-00000002', 'Error: ENOSPC: no space left on device')).length, 1)
})

test('同一条规则：第一次立刻报，之后只计数，满间隔再报一条带次数的；定时器能把攒着的报出来', () => {
  const t = createAlertTracker(compileAlertRules().rules, { repeatMs: 1000 })
  assert.equal(t.feed({ ...STALE('s-00000001'), ts: 0 })[0].event, 'raised')
  for (let i = 0; i < 5; i += 1) assert.deepEqual(t.feed({ ...STALE('s-0000000' + (i % 2)), ts: 100 + i }), [])
  assert.deepEqual(t.tick(900), [])
  const [again] = t.feed({ ...STALE('s-00000001'), ts: 1000 })
  assert.equal(again.event, 'ongoing'); assert.equal(again.count, 6); assert.equal(again.total, 7); assert.equal(again.subjects, 2)
  assert.deepEqual(t.feed({ ...STALE('s-00000003'), ts: 1500 }), [])
  const [late] = t.tick(2000)
  assert.equal(late.count, 1); assert.equal(late.total, 8); assert.equal(late.subjects, 3)
  assert.deepEqual(t.tick(9999), [])   // 没有新的命中就不再报
  assert.equal(t.totals()['projection-cache-stale'].total, 8)
})

test('配置里的规则：新增、覆盖、关掉；写错的跳过并说明，不影响其余规则', () => {
  const { rules, errors } = compileAlertRules([
    { id: 'disk', pattern: 'ENOSPC', title: '磁盘满' },
    { id: 'bad', pattern: '(' }, { pattern: 'x' }, { id: 'empty' },
  ])
  assert.deepEqual(rules.map((r) => r.id), ['projection-cache-stale', 'disk'])
  assert.equal(errors.length, 3)
  assert.equal(createAlertTracker(rules).feed({ logger: 'any', message: 'write failed: ENOSPC' })[0].title, '磁盘满')
  assert.deepEqual(compileAlertRules([{ id: 'projection-cache-stale', disabled: true }]).rules, [])
  const over = compileAlertRules([{ id: 'projection-cache-stale', title: '换个标题' }]).rules[0]
  assert.equal(over.title, '换个标题'); assert.equal(over.logger, DEFAULT_ALERT_RULES[0].logger)
})

test('告警文字：说清是什么、在哪个实例、多少次、怎么办', () => {
  const [a] = createAlertTracker(compileAlertRules().rules).feed(STALE('s-00000001'))
  const text = alertText(a, 'dsh-0')
  for (const part of ['会话投影缓存写入失败', 'dsh-0', '共 1 次', '重启后', '原文：']) assert.ok(text.includes(part), part)
})
