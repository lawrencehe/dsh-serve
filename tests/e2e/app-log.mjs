#!/usr/bin/env node
/**
 * 业务日志的目标域题目：业务插件用公共接口记的日志，按会话、用户查得到；每次提问的收到和结局都有一条，能判断问题出在 dsh 里还是它前面；
 * 日志写不进去、没装 ops-log 时，回答照常。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/app-log.mjs [--keep]
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const API_KEY = 'LEAKCHECK-api-' + 'a1b2c3d4e5f6a7b8c9d0', PROXY_KEY = 'LEAKCHECK-proxy-' + '0123456789abcdef0123456789abcdef'
let opsLog = "config: {dir: '%DIR%', appLog: {level: info}}"
const env = await createEnv({
  name: 'app-log', plugins: ['client-api', 'proxy-auth', 'ops-log', '../tests/e2e/fixtures/log-user'],
  env: { DSH_SERVE_CLIENT_API_KEY: API_KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', maxConcurrentTurns: 3}\n"
    + '- id: dsh-serve-ops-log\n  ' + opsLog.replace('%DIR%', join(e.work, 'logs')) + '\n',
})
const { check, section } = env
const dir = join(env.work, 'logs')
const today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
const raw = (prefix = 'app') => { const f = join(dir, prefix + '-' + today() + '.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8') : '' }
const rows = (prefix) => raw(prefix).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { bad: l } } })
const find = (f) => rows().filter(f)
const wait = (f, label, ms = 8000) => until(() => find(f).at(-1), ms, label).catch(() => undefined)
const auth = { authorization: 'Bearer ' + API_KEY }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)
const post = (body, headers = {}, signal) => fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify({ inputs: {}, conversation_id: '', response_mode: 'blocking', ...body }), signal })
const ask = async (query, user, headers) => { const r = await post({ query, user }, headers); return { status: r.status, body: await r.json().catch(() => ({})) } }
const ending = (user) => wait((r) => r.user === user && r.event === 'chat.finished', user + ' 的结束记录')
const brief = (r) => JSON.stringify(r ?? {}).slice(0, 260)

let failed
try {
  await env.start({}, { ready })

  section('A01 业务插件记的日志')
  const [a, b] = await Promise.all([ask('第1问：查身份', 'alice', { 'x-trace-id': 'trace-a1' }), ask('第1问：查身份', 'bob')])
  check('工具照常执行，拿得到日志服务', a.status === 200 && b.status === 200 && /日志服务\[有\]/.test(a.body.answer), a.status + ' ' + String(a.body.answer).slice(0, 80))
  const biz = await wait((r) => r.plugin === 'e2e-biz' && r.event === 'tool.failed' && r.user === 'alice', '业务日志')
  check('带来源、级别、会话号、第几轮、用户、实例', biz?.module === 'tool' && biz.level === 'error' && biz.sid === a.body.conversation_id && typeof biz.turn === 'number' && !!biz.pod && typeof biz.t === 'number', brief({ ...biz, data: 0, err: 0 }))
  check('错误的信息、原因、堆栈都在', /连不上/.test(biz?.err?.message ?? '') && /ECONNREFUSED/.test(biz?.err?.cause ?? '') && /log-user/.test(biz?.err?.stack ?? ''), brief(biz?.err))
  const bobs = await wait((r) => r.plugin === 'e2e-biz' && r.event === 'tool.failed' && r.user === 'bob', 'bob 的业务日志')
  check('两个用户同时提问，各记各的不串', bobs?.sid === b.body.conversation_id && find((r) => r.plugin === 'e2e-biz').every((r) => (r.user === 'alice') === (r.sid === a.body.conversation_id)))
  check('每行都是合法 JSON，单条不超过 10 KB', rows().length > 0 && rows().every((r) => !r.bad) && raw().split('\n').every((l) => Buffer.byteLength(l) <= 10240), Math.max(...raw().split('\n').map((l) => Buffer.byteLength(l))) + ' 字节')
  check('默认不记 debug', !raw().includes('DEBUG-MARK'))

  section('A02 每次提问的收到和结局')
  const end = await ending('alice'), got = find((r) => r.user === 'alice' && r.event === 'chat.received')
  check('正常一问：收到、结束各一条，编号相同，带会话号、耗时、字数和 traceId', got.length === 1 && end?.data?.outcome === 'completed' && got[0].reqId === end.reqId && end.sid === a.body.conversation_id && end.data.ms > 0 && end.data.chars > 0 && end.traceId === 'trace-a1' && got[0].traceId === 'trace-a1', brief(end))
  await ask('第1问：欠费', 'carol')
  const err = await ending('carol')
  check('模型报错：记成 error，带原因', err?.level === 'error' && err.data.outcome === 'error' && err.data.partial === false && /good standing/.test(err.err?.message ?? ''), brief(err))
  const cut = new AbortController()
  const gone = await post({ query: '第1问：慢答', user: 'dave', response_mode: 'streaming' }, {}, cut.signal)
  await gone.body.getReader().read(); cut.abort()
  const lost = await wait((r) => r.user === 'dave' && r.event === 'chat.finished', 'dave 的结束记录', 25000)
  check('对方中途断开：记成 disconnected', lost?.level === 'warn' && lost.data.outcome === 'disconnected' && lost.data.disconnectedMs <= lost.data.ms, brief(lost))
  const slow = await post({ query: '第1问：慢答', user: 'erin', response_mode: 'streaming' })
  const reader = slow.body.getReader(); let text = ''
  while (!/"task_id":"/.test(text)) text += new TextDecoder().decode((await reader.read()).value)
  await fetch(env.base + '/v1/chat-messages/' + /"task_id":"([^"]+)"/.exec(text)[1] + '/stop', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"user":"erin"}' })
  while (!(await reader.read()).done);
  const stopped = await ending('erin')
  check('用户点停止：记成 stopped，不算出错', stopped?.level === 'info' && stopped.data.outcome === 'stopped', brief(stopped))
  await post({ query: '', user: 'frank' }); await post('{坏的 JSON'); await post({ query: '第1问', user: 'grace', conversation_id: 'nope' })
  await wait((r) => r.user === 'grace' && r.event === 'chat.rejected', '被拒绝的记录')
  const rejected = find((r) => r.event === 'chat.rejected')
  check('被拒绝的：带状态码和原因，正文读不出来的也有一条', [['frank', 400, 'invalid_param'], [null, 400, 'invalid_param'], ['grace', 404, 'not_found']].every(([u, s, c]) => rejected.some((r) => r.user === u && r.data.status === s && r.data.code === c)) && rejected.length === 3, JSON.stringify(rejected.map((r) => [r.user, r.data])))
  const perReq = Object.values(Object.groupBy(find((r) => /^chat\.(rejected|finished)$/.test(r.event)), (r) => r.reqId))
  check('每个请求只有一条结局', perReq.length === 8 && perReq.every((g) => g.length === 1), perReq.map((g) => g.length).join())
  check('不记提问和回答的正文', !/第1问|看到\d+个提问/.test(raw()))

  section('A03 平台问题、口令')
  const issues = await (await fetch(env.base + '/dsh-serve/issues', { headers: { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' } })).json()
  const mine = issues.items?.find((i) => i.kind === 'app' && i.origin === 'e2e-biz/tool')
  check('业务报错进「平台问题」，同类合并成一条', mine?.count === 2 && /tool\.failed/.test(mine.title) && issues.items.some((i) => i.origin === 'client-api/chat'), brief(mine))
  check('日志和问题清单里没有口令', !raw().includes('LEAKCHECK') && !raw('ops').includes('LEAKCHECK') && !JSON.stringify(issues).includes('LEAKCHECK'))

  section('A04 停止和重启')
  void post({ query: '第1问：慢答', user: 'heidi', response_mode: 'streaming' }).then((r) => r.text()).catch(() => {})
  await wait((r) => r.user === 'heidi' && r.event === 'chat.received', 'heidi 的提问')
  await until(() => env.model.state.slowStarted >= 3, 10000, 'heidi 开始回答')
  await env.stop()
  const last = find((r) => r.user === 'heidi' && r.event === 'chat.finished')
  check('回答到一半服务停了：有结局，记成 interrupted', last.length === 1 && last[0].data.outcome === 'interrupted', brief(last[0]))
  check('运维日志最后有停止记录', rows('ops').at(-1)?.source === 'boot' && rows('ops').some((r) => r.event === 'stop'), brief(rows('ops').at(-1)))
  await env.start({}, { ready })
  const again = await (await fetch(env.base + '/dsh-serve/issues', { headers: { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' } })).json()
  check('重启后业务报错还在「平台问题」里，次数不变', again.items?.find((i) => i.id === mine?.id)?.count === 2)
  await env.stop()

  section('A05 日志写不进去、关掉 ops-log，都不影响回答')
  rmSync(dir, { recursive: true, force: true }); writeFileSync(dir, '占住目录名，建不了目录')
  await env.start({}, { ready })
  const blocked = await ask('第1问：查身份', 'ivan')
  check('目录建不了：回答照常，原因写在标准错误', blocked.status === 200 && /日志服务\[有\]/.test(blocked.body.answer) && await until(() => /ops-log: app (mkdir|write)/.test(env.logs), 5000, 'stderr').then(() => true, () => false), blocked.status + ' ' + (env.logs.split('\n').find((l) => l.includes('ops-log: app')) ?? ''))
  await env.stop()
  rmSync(dir, { force: true }); opsLog = 'disabled: true'; env.writePatch()
  await env.start({}, { ready })
  const without = await ask('第1问：查身份', 'judy')
  await sleep(1500)
  check('没有日志服务：业务插件和回答照常，不写文件', without.status === 200 && /日志服务\[无\]/.test(without.body.answer) && !existsSync(dir), without.status + ' ' + String(without.body.answer).slice(0, 80))
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)
