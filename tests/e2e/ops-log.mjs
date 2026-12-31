#!/usr/bin/env node
/**
 * ops-log 的目标域题目：出事之后查得到——启动时装了什么、谁发了什么请求、配置文件被改过什么，而且日志里没有密钥；
 * 已知会出事的日志（会话投影缓存写不进去）主动报出来。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/ops-log.mjs [--keep]
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import { createEnv, sleep, until } from './harness.mjs'

const API_KEY = 'LEAKCHECK-api-' + 'a1b2c3d4e5f6a7b8c9d0', PROXY_KEY = 'LEAKCHECK-proxy-' + '0123456789abcdef0123456789abcdef'
// 收告警的假 webhook：地址里带一段口令，后面查它没有进日志
const hooks = []
const hookServer = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d }); req.on('end', () => { try { hooks.push({ url: req.url, body: JSON.parse(body) }) } catch { hooks.push({ url: req.url, bad: body }) } res.end('ok') })
})
await new Promise((r) => hookServer.listen(0, '127.0.0.1', r))
const HOOK_URL = 'http://127.0.0.1:' + hookServer.address().port + '/hook/LEAKCHECK-hook-' + '9f8e7d6c5b4a'
let guardOff = false   // 第 3c 节把守卫关掉，让写坏的投影真的写失败，测告警
const env = await createEnv({
  name: 'ops-log', plugins: ['client-api', 'proxy-auth', 'ops-log', '../tests/e2e/fixtures/bad-projection'],
  env: { DSH_SERVE_CLIENT_API_KEY: API_KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY, DSH_SERVE_ALERT_WEBHOOK_SECRET: HOOK_URL },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal}\n"
    + "- id: dsh-serve-ops-log\n  config: {dir: '" + join(e.work, 'logs') + "', retentionDays: 60, presetIntervalMs: 1000, packageScopes: ['@dsh-serve'], alertRepeatMs: 3000" + (guardOff ? ', projectionGuard: false' : '') + "}\n",
})
const { check, section } = env
const dir = join(env.work, 'logs')
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
const file = join(dir, 'ops-' + today + '.jsonl')
const raw = () => existsSync(file) ? readFileSync(file, 'utf8') : ''
const records = () => raw().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { bad: l } } })
const find = (f) => records().filter(f)
const wait = (f, label, ms = 15000) => until(() => find(f).at(-1), ms, label).catch(() => undefined)
const auth = { authorization: 'Bearer ' + API_KEY }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)

let failed
try {
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'ops-20200101.jsonl'), '{}\n')
  await env.start({}, { ready })

  section('1 文件和启动记录')
  const boot = await wait((r) => r.source === 'boot' && r.event === 'start', '启动记录')
  check('按 UTC+8 日期写一个文件，每行是一条带 ts / source / event 的 JSON', !!boot && records().every((r) => !r.bad && r.ts && r.source && r.event), file.split('/').pop())
  check('启动记录里有 dsh 版本和已装的插件版本', !!boot && JSON.stringify(boot).includes('@dsh-serve/dsh-plugin-client-api') && /\d+\.\d+\.\d+/.test(JSON.stringify(boot.dsh ?? boot.version ?? boot)), JSON.stringify(boot?.installed ?? {}).slice(0, 160))
  check('启动后记下各插件的状态', !!await wait((r) => r.source === 'boot' && r.event === 'plugins', '插件状态记录', 20000))
  check('记下了预设的可用情况', !!await wait((r) => r.source === 'preset', '预设记录', 20000), JSON.stringify(find((r) => r.source === 'preset')[0] ?? {}).slice(0, 140))

  section('2 请求记到人')
  await fetch(env.base + '/v1/parameters', { headers: auth })
  const bearer = await wait((r) => r.source === 'request' && String(r.path).startsWith('/v1/parameters') && r.auth === 'bearer', 'bearer 请求记录')
  check('带 key 的接口请求：记下路径、状态、耗时，身份是 bearer', !!bearer && bearer.status === 200 && typeof bearer.ms === 'number', JSON.stringify(bearer ?? {}).slice(0, 200))
  await env.rpc('settings/describe', { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': encodeURIComponent('张三') })
  const proxied = await wait((r) => r.source === 'request' && r.auth === 'proxy', '经代理的请求记录')
  check('经登录代理的请求：记下账号', proxied?.user === '张三' && String(proxied.path).includes('settings/describe'), JSON.stringify(proxied ?? {}).slice(0, 200))
  const n = find((r) => r.source === 'request').length
  await env.rpc('settings/describe', { 'x-dsh-serve-proxy-auth': 'wrong-' + PROXY_KEY.slice(6), 'x-dsh-serve-user': 'mallory' })
  await env.rpc('settings/describe', { 'x-dsh-serve-user': 'mallory' })
  await until(() => find((r) => r.source === 'request').length >= n + 2, 10000, '伪造请求的记录').catch(() => {})
  check('信任头不对或没带时，自报的账号不记', !find((r) => r.user === 'mallory').length && find((r) => r.source === 'request' && r.status === 401).length >= 2, JSON.stringify(find((r) => r.source === 'request').slice(-2).map((r) => [r.auth, r.status, r.user])))

  section('3 配置改动')
  const m = await env.rpc('settings/mutate', { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'alice' }, { ns: 'locale', ops: [{ op: 'set', path: ['preference'], value: 'en' }] })
  const cfg = await wait((r) => r.source === 'config' || (r.source === 'file' && r.why === 'watch'), '配置保存记录', 15000)
  check('网页上保存配置：有记录', m.status === 200 && !!cfg, m.status + ' ' + JSON.stringify(cfg ?? {}).slice(0, 200))

  section('3b 会话投影守卫：插件把投影状态写坏时当场纠正并点名')
  const chat = async (query, user, id = '') => {
    const r = await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query, user, conversation_id: id, inputs: {}, response_mode: 'blocking' }) })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  }
  const alerts = () => find((r) => r.source === 'alert')
  const guardLogs = () => find((r) => r.source === 'log' && r.event === 'error' && String(r.message).includes('e2e.badProjection'))
  const cacheOf = (id) => { try { return readFileSync(join(env.dshHome, 'storages/session_projcache/sessions', id + '.json'), 'utf8') } catch { return '' } }
  const proxied2 = { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'alice' }
  const listed = async (id) => { const r = await env.rpc('session/list', proxied2, { _request: {} }); return { status: r.status, hit: r.text.includes(id), row: r.text.slice(Math.max(0, r.text.indexOf(id) - 40), r.text.indexOf(id) + 260) } }
  const good0 = await chat('第1问：正常提问', 'dave')
  await sleep(1500)
  check('投影状态合规的会话：照常回答，守卫不出声', good0.status === 200 && !guardLogs().length && !alerts().length, good0.status + ' ' + JSON.stringify(guardLogs()[0] ?? {}).slice(0, 160))
  const fixed = await chat('第1问：坏投影', 'erin')
  const named = await wait((r) => r.source === 'log' && r.event === 'error' && String(r.message).includes('e2e.badProjection'), '守卫的报告', 15000)
  check('写坏投影的会话：回答不受影响，日志里一条 error 点名是哪个投影的哪个字段', fixed.status === 200 && String(fixed.body.answer).includes('看到1个提问') && /"e2e\.badProjection".*"note"/.test(named?.message ?? '') && /会话从工作台列表里消失/.test(named?.message ?? ''), fixed.status + ' ' + JSON.stringify(named ?? {}).slice(0, 260))
  await until(() => /"blank":false/.test(cacheOf(fixed.body.conversation_id)), 10000, '投影缓存落盘').catch(() => {})
  const cached = cacheOf(fixed.body.conversation_id)
  check('它的投影缓存照常写进去了：标成非空白，那个投影的状态里没有坏字段；dsh 没有报写失败', /"sessionListMetadata":\{[^}]*"val":\{"blank":false/.test(cached) && /"e2e\.badProjection":\{[^}]*"val":\{"asked":1\}/.test(cached) && !raw().includes('cache stays stale') && !alerts().length,
    (cached.match(/"e2e\.badProjection":\{[^}]*\}[^}]*\}/)?.[0] ?? '没有缓存文件') + ' 写失败 ' + (raw().match(/cache stays stale/g)?.length ?? 0))
  await chat('第2问：坏投影', 'erin', fixed.body.conversation_id)
  await chat('第1问：坏投影', 'frank')
  await sleep(1000)
  check('同一个投影的同一个字段只报一次，不逐条刷屏', guardLogs().length === 1, '报了 ' + guardLogs().length + ' 次')

  section('3c 告警：守卫关掉（或包不到）时，投影缓存写不进去要主动报出来')
  guardOff = true; env.writePatch()
  await env.stop(); await env.start({}, { ready })
  await until(async () => (await env.rpc('session/list', proxied2, { _request: {} })).text.includes('"ok":true'), 20000, '工作台会话列表就绪').catch(() => {})
  const kept = await listed(fixed.body.conversation_id)
  check('重启以后，3b 里被纠正的那个会话还在工作台的会话列表里', kept.status === 200 && kept.hit && !/"blank":true/.test(kept.row), kept.status + ' ' + kept.row.slice(0, 200))
  const good = await chat('第1问：正常提问', 'alice')
  await sleep(1500)
  check('投影状态合规的会话：照常回答，没有告警', good.status === 200 && !alerts().length && !hooks.length, good.status + ' ' + JSON.stringify(alerts()[0] ?? {}).slice(0, 160))
  const bad = await chat('第1问：坏投影', 'bob')
  const raised = await wait((r) => r.source === 'alert' && r.event === 'raised', '告警记录', 15000)
  check('插件把投影状态写坏的会话：回答不受影响，但日志里有一条告警，说清是哪条规则、影响和原文',
    bad.status === 200 && String(bad.body.answer).includes('看到1个提问') && raised?.rule === 'projection-cache-stale' && /会话列表里消失/.test(raised?.hint ?? '') && /cache stays stale/.test(raised?.sample ?? '') && raised.sample.includes(bad.body.conversation_id),
    bad.status + ' ' + JSON.stringify(raised ?? {}).slice(0, 300))
  check('同一条告警写到了进程的标准错误（容器日志里能看到）', /ops-log: ALERT .*会话投影缓存写入失败/.test(env.logs), env.logs.split('\n').find((l) => l.includes('ALERT'))?.slice(0, 160) ?? '')
  await until(() => hooks.length, 10000, 'webhook 收到告警').catch(() => {})
  check('配了 webhook 时推一条：带一段能直接读的文字、规则名和实例', hooks[0]?.body?.rule === 'projection-cache-stale' && /会话投影缓存写入失败/.test(hooks[0]?.body?.text ?? '') && !!hooks[0]?.body?.pod, JSON.stringify(hooks[0] ?? {}).slice(0, 240))
  const before = alerts().filter((r) => r.event === 'raised').length
  await chat('第2问：坏投影', 'bob', bad.body.conversation_id)
  await chat('第1问：坏投影', 'carol')
  const ongoing = await wait((r) => r.source === 'alert' && r.event === 'ongoing', '持续告警', 15000)
  check('继续发生时不逐条刷屏：只报一次，过了间隔再报一条带次数和涉及会话数的', alerts().filter((r) => r.event === 'raised').length === before && before === 1 && ongoing?.count >= 1 && ongoing.total > ongoing.count && ongoing.subjects >= 2,
    JSON.stringify({ raised: before, ongoing }).slice(0, 260))

  section('3d 平台问题：报错日志、告警合并成一条条问题，工作台里看得到')
  const issues = async (headers = proxied2) => { const r = await fetch(env.base + '/dsh-serve/issues', { headers }); return { status: r.status, body: await r.json().catch(() => ({})) } }
  check('没登录看不到问题清单', (await issues({})).status === 401 && (await issues({ 'x-dsh-serve-user': 'mallory' })).status === 401)
  const board = await issues()
  const byKind = (kind, re) => (board.body.items ?? []).find((i) => i.kind === kind && re.test(i.title + ' ' + i.origin))
  const guardIssue = byKind('error', /e2e\.badProjection/), alertIssue = byKind('alert', /projection-cache-stale/)
  check('登录后能看到：3b 里守卫报的 error 是一条问题，带来源、次数、最早和最近时间、原文', board.status === 200 && guardIssue?.count === 1 && guardIssue.origin === 'dsh-serve-ops-log' && !!guardIssue.first && !!guardIssue.last && /note/.test(guardIssue.sample),
    board.status + ' ' + JSON.stringify(guardIssue ?? board.body).slice(0, 260))
  check('3c 里的告警是另一条问题：几次汇报合并成一条，次数累加，带影响和处理办法', alertIssue?.count >= 2 && /会话列表里消失/.test(alertIssue.hint ?? '') && (board.body.items ?? []).filter((i) => i.kind === 'alert').length === 1,
    JSON.stringify({ count: alertIssue?.count, alerts: (board.body.items ?? []).filter((i) => i.kind === 'alert').length }))
  check('清单里说明保留多久，没有把告警级别以下的日志和请求收进来', board.body.retainHours === 48 && (board.body.items ?? []).every((i) => ['error', 'alert', 'plugin', 'preset'].includes(i.kind)) && board.body.total === board.body.items.length,
    JSON.stringify((board.body.items ?? []).map((i) => i.kind + ':' + i.origin)).slice(0, 240))
  check('问题清单里没有密钥', !JSON.stringify(board.body).includes('LEAKCHECK'))
  const beforeRestart = Object.fromEntries((board.body.items ?? []).map((i) => [i.id, i.count]))

  section('4 日志里没有密钥')
  await sleep(500)
  check('接口 key、代理 key、告警 webhook 地址的值都不在日志文件里', !raw().includes(API_KEY) && !raw().includes(PROXY_KEY) && !raw().includes('LEAKCHECK'))

  section('5 保留期清理（插件在启动 60 秒后做第一次清理）')
  check('超过保留期的旧文件被清掉，并留下清理记录', await until(() => !existsSync(join(dir, 'ops-20200101.jsonl')) && find((r) => r.source === 'boot' && r.event === 'pruned').length, 90000, '清理').then(() => true, () => false), readdirSync(dir).join(' '))

  section('6 停止，以及没在跑的时候被改过')
  const startsBefore = find((r) => r.source === 'boot' && r.event === 'start').length
  await env.stop()
  check('正常停止有停止记录', !!find((r) => r.source === 'boot' && r.event === 'stop').length)
  appendFileSync(env.patchFile, '\n# 停机期间有人改了这一行 ' + 'MARK-' + today + '\n')
  await env.start({}, { ready })
  const changed = await wait((r) => r.source === 'file' && r.why === 'since-last-snapshot' && JSON.stringify(r).includes('MARK-' + today), '停机期间的改动记录', 20000)
  check('下次启动时发现配置文件被改过，记下改了哪几行', !!changed && JSON.stringify(changed).includes('MARK-' + today), JSON.stringify(changed ?? {}).slice(0, 220))
  check('重启后多一条启动记录，接着写同一个文件', find((r) => r.source === 'boot' && r.event === 'start').length === startsBefore + 1)
  const after = await issues()
  const same = Object.entries(beforeRestart).filter(([id, n]) => (after.body.items ?? []).find((i) => i.id === id)?.count >= n)
  const doubled = Object.entries(beforeRestart).filter(([id, n]) => { const c = (after.body.items ?? []).find((i) => i.id === id)?.count; return c !== undefined && c >= n * 2 && id === guardIssue?.id })
  check('重启后问题还在：从运维日志重建，次数不丢也不翻倍', after.status === 200 && same.length === Object.keys(beforeRestart).length && !doubled.length,
    JSON.stringify({ before: beforeRestart, after: Object.fromEntries((after.body.items ?? []).map((i) => [i.id, i.count])) }).slice(0, 300))
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
hookServer.closeAllConnections(); hookServer.close()
process.exit(failed ? 1 : 0)
