// 运行：node --test plugins/ops-log/tests/   （改 lib/util.js 后、装进 dsh 容器前跑）
import test from 'node:test'
import assert from 'node:assert/strict'
import { sgtDay, redact, lineDiff, cleanUrl, formatArgs, safeJson, clip } from '../lib/util.js'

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
