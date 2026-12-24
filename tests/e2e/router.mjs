#!/usr/bin/env node
/**
 * 用户路由组件的目标域题目 R01～R20、写入权 L04～L07、并发写 C01 / C03：两个真实 dsh 实例（session-postgres + client-api，共用一个测试库和一个工作目录）、
 * 两个路由副本、假模型。每个实例前面有一个只记日志的转发（「实例前端」），用来判断请求落在了哪个实例、上游有没有被断开。
 *   DSH_BIN=<目标版本的 dsh> DSH_SERVE_TEST_PG_URL=postgres://… node tests/e2e/router.mjs [--keep]
 * 先在 router/ 里 npm ci（node scripts/check.mjs 会做）。没设 DSH_SERVE_TEST_PG_URL 时跳过（CI 里必须设）。
 * 库里建一个随机名字的新库和账号，跑完删掉。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT, createEnv, sleep, until } from './harness.mjs'

if (!process.env.DSH_SERVE_TEST_PG_URL) {
  if (process.env.CI) throw new Error('CI 里必须设置 DSH_SERVE_TEST_PG_URL')
  console.log('未设置 DSH_SERVE_TEST_PG_URL，跳过 router 题目')
  process.exit(0)
}
const pg = createRequire(join(ROOT, 'router/package.json'))('pg')
const KEY = 'router-e2e-key', PROXY_KEY = 'router-e2e-proxy-key-0123456789-0123456789'
const CACHE_SECONDS = 2
const listen = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port)))

// ---------- 测试库：新库 + 新账号，跑完删 ----------
const pgUrl = new URL(process.env.DSH_SERVE_TEST_PG_URL)
const database = 'router_e2e_' + randomBytes(4).toString('hex'), role = database + '_user', password = 'pw' + randomBytes(12).toString('hex')
const admin = new pg.Client({ connectionString: pgUrl.href })
await admin.connect()
await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
await admin.query(`CREATE DATABASE ${database} OWNER ${role}`)
const dbUrl = new URL(pgUrl); dbUrl.pathname = '/' + database; dbUrl.username = role; dbUrl.password = password
const db = new pg.Pool({ connectionString: dbUrl.href, max: 4 })
const pgEnv = (port = Number(pgUrl.port || 5432)) => ({ DSH_SERVE_SESSION_PG_HOST: pgUrl.hostname, DSH_SERVE_SESSION_PG_PORT: String(port), DSH_SERVE_SESSION_PG_DATABASE: database, DSH_SERVE_SESSION_PG_USER: role, DSH_SERVE_SESSION_PG_PASSWORD: password })

// 路由组件连库经过这个代理，可以整个断掉（R13，立刻拒绝），也可以变成黑洞（R17，连得上但不回包）；dsh 实例直连，不受影响
let pgDown = false, pgHole = false
const links = new Set()
const held = new Set()
const pgProxy = net.createServer((c) => {
  if (pgDown) { c.destroy(); return }
  if (pgHole) { held.add(c); c.on('error', () => {}); c.on('close', () => held.delete(c)); return }
  const u = net.connect(Number(pgUrl.port || 5432), pgUrl.hostname)
  for (const s of [c, u]) { links.add(s); s.on('error', () => {}); s.on('close', () => { links.delete(s); c.destroy(); u.destroy() }) }
  c.pipe(u); u.pipe(c)
})
const pgProxyPort = await listen(pgProxy)
const cutPg = () => { pgDown = true; for (const s of links) s.destroy() }
// 黑洞：已有连接停止转发（两头都收不到回包），新连接接下来但不连上游
const holePg = () => { pgHole = true; for (const s of links) { s.unpipe(); s.pause() } }
const unholePg = () => { pgHole = false; for (const s of [...links, ...held]) s.destroy() }

// ---------- 两个 dsh 实例：各自的 DSH_HOME，共用库和工作目录（多实例部署里 /workspace 是共用的 NAS 目录） ----------
const shared = mkdtempSync(join(tmpdir(), 'router-e2e-shared-'))
// 关掉工作台只读：L04、L06、L07 考的是工作台恢复了会话、拿走写入权之后用户还能不能续聊；只读时工作台不恢复会话，造不出这个场面（那是 W11 的事）
const makeInstance = (name) => createEnv({
  name: 'router-' + name, plugins: ['session-postgres', 'client-api', 'proxy-auth'], env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY, DSH_SERVE_INSTANCE: name, ...pgEnv() },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + shared + "', agentPreset: minimal, registerUserWorkspaces: false, clientSessionsReadonly: false}\n",
})
const envs = { 'dsh-0': await makeInstance('dsh-0'), 'dsh-1': await makeInstance('dsh-1') }
const main = envs['dsh-0']
const { check, section } = main
const writerOf = async (id) => (await db.query('SELECT writer FROM sessions WHERE session_id = $1', [id])).rows[0]?.writer
/** 绕过路由直接问某个实例 */
const askDirect = (name, user, query, id) => ask(envs[name], user, query, id)
/** 在某个实例的工作台里点开一个会话 */
const workbench = (name, id) => envs[name].openInWorkbench(id, { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' })

/** 实例前端：只转发、记日志；stop() 之后端口拒绝连接（和实例挂了一样） */
function makeFront(env) {
  const self = { log: [], port: 0, server: null, sockets: new Set() }
  const handler = (req, res) => {
    const rec = { user: String(req.headers['x-user-id'] ?? ''), method: req.method, path: req.url.split('?')[0], host: req.headers.host, closedEarly: false, done: false }
    self.log.push(rec)
    const up = http.request({ host: '127.0.0.1', port: env.port, method: req.method, path: req.url, headers: req.headers, agent: false }, (r) => {
      res.writeHead(r.statusCode, r.rawHeaders); r.pipe(res)
    })
    up.on('error', () => req.socket.destroy())
    res.on('close', () => { rec.done = true; if (!res.writableFinished) { rec.closedEarly = true; up.destroy() } })
    req.pipe(up)
  }
  self.start = async () => {
    self.server = http.createServer(handler)
    self.server.on('connection', (s) => { self.sockets.add(s); s.on('close', () => self.sockets.delete(s)) })
    self.port = await listen(self.server, self.port)
  }
  self.stop = async () => { const closed = new Promise((r) => self.server.close(r)); for (const s of self.sockets) s.destroy(); await closed }
  self.of = (user) => self.log.filter((r) => r.user === user)
  return self
}

// ---------- 路由副本 ----------
function makeRouter(name, extra = {}) {
  const self = { name, port: 0, logs: [], raw: '', child: null }
  self.start = async () => {
    const probe = net.createServer(); self.port = await listen(probe); await new Promise((r) => probe.close(r))
    const env = {
      PATH: process.env.PATH, ...pgEnv(pgProxyPort), DSH_SERVE_SESSION_PG_HOST: '127.0.0.1',
      DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_ROUTER_HOST: '127.0.0.1', DSH_SERVE_ROUTER_PORT: String(self.port),
      // dsh-9 是 dsh-1 改名以后的名字（R16）：改名前路由组件的地址表里就要有它
      DSH_SERVE_ROUTER_INSTANCE_URLS: JSON.stringify({ ...Object.fromEntries(Object.entries(fronts).map(([n, f]) => [n, 'http://127.0.0.1:' + f.port])), 'dsh-9': 'http://127.0.0.1:' + fronts['dsh-1'].port }),
      DSH_SERVE_ROUTER_CACHE_SECONDS: String(CACHE_SECONDS), DSH_SERVE_ROUTER_SEEN_SECONDS: '1', DSH_SERVE_ROUTER_CHECK_SECONDS: '3600', DSH_SERVE_ROUTER_SHUTDOWN_SECONDS: '5', DSH_SERVE_ROUTER_PROBE_SECONDS: '1',
      ...extra,
    }
    self.child = spawn(process.execPath, [join(ROOT, 'router/lib/server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    self.child.exited = new Promise((r) => self.child.on('exit', (code) => { self.child.done = { code }; r(code) }))
    let buf = ''
    for (const s of [self.child.stdout, self.child.stderr]) s.on('data', (d) => {
      self.raw += d; buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { self.logs.push(JSON.parse(line)) } catch { self.logs.push({ text: line }) } }
    })
    await until(async () => self.child.done || await fetch(self.base + '/readyz').then((r) => r.ok, () => false), 20000, name + ' 就绪\n' + self.raw.slice(-2000))
    if (self.child.done) throw new Error(name + ' 退出了：' + self.raw.slice(-2000))
  }
  Object.defineProperty(self, 'base', { get: () => 'http://127.0.0.1:' + self.port })
  self.stop = async () => { if (self.child && !self.child.done) { self.child.kill('SIGTERM'); await self.child.exited } }
  self.events = (event) => self.logs.filter((l) => l.event === event)
  return self
}

// ---------- 管理脚本 ----------
function route(args, extraEnv = {}, onChild) {
  return new Promise((resolve) => {
    const child = spawn('bash', [join(ROOT, 'deploy/router/route.sh'), '--local', ...args, '--json'], {
      env: { PATH: process.env.PATH, ...pgEnv(), DSH_SERVE_ROUTER_CACHE_SECONDS: String(CACHE_SECONDS), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    onChild?.(child)
    let out = '', err = ''
    child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
    child.on('exit', (code) => { let json = null; try { json = JSON.parse(out.trim().split('\n').at(-1)) } catch { /* 不是 JSON */ } resolve({ code, json, out, err }) })
  })
}
const routeOf = async (user) => (await db.query('SELECT instance, state, last_seen_at FROM router_user_routes WHERE user_id = $1', [user])).rows[0]
const rowCount = async (user) => (await db.query('SELECT count(*)::int AS n FROM router_user_routes WHERE user_id = $1', [user])).rows[0].n

// ---------- 经路由发请求（网关的样子：Bearer key + X-User-Id，对话类请求体里带 user） ----------
const H = (user, more = {}) => ({ authorization: 'Bearer ' + KEY, ...(user ? { 'x-user-id': user } : {}), ...more })
async function call(r, method, path, { user, body, headers } = {}) {
  const res = await fetch(r.base + path, { method, headers: { ...H(user), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) }
}
const chat = (user, query, id = '', more = {}) => ({ query, user, conversation_id: id, inputs: { scene: 'ask', user_id: user }, ...more })
async function ask(r, user, query, id = '') {
  const res = await call(r, 'POST', '/v1/chat-messages', { user, body: chat(user, query, id, { response_mode: 'blocking' }) })
  return { status: res.status, answer: res.body.answer ?? '', id: res.body.conversation_id ?? id, body: res.body, headers: res.headers }
}
async function stream(r, user, query, id = '', { onFrame, signal } = {}) {
  const t0 = performance.now()
  const res = await fetch(r.base + '/v1/chat-messages', { method: 'POST', signal, headers: { ...H(user), 'content-type': 'application/json' }, body: JSON.stringify(chat(user, query, id, { response_mode: 'streaming' })) })
  const frames = []; let buf = ''
  try {
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString()
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2)
        const data = /^data: (.+)$/m.exec(block)?.[1]
        if (!data) continue
        const f = { at: performance.now() - t0, ...JSON.parse(data) }; frames.push(f); await onFrame?.(f)
      }
    }
  } catch (e) { if (!signal?.aborted) throw e }
  return { status: res.status, frames, answer: frames.filter((f) => f.event === 'message').map((f) => f.answer).join(''), id: frames.find((f) => f.conversation_id)?.conversation_id ?? id }
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
async function upload(r, user) {
  const f = new FormData(); f.append('file', new Blob([PNG], { type: 'image/png' }), 'p.png'); f.append('user', user)
  const res = await fetch(r.base + '/v1/files/upload', { method: 'POST', headers: H(user), body: f })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
const rssKb = (pid) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync('/proc/' + pid + '/status', 'utf8'))?.[1] ?? 0)

const fronts = { 'dsh-0': makeFront(envs['dsh-0']), 'dsh-1': makeFront(envs['dsh-1']) }
const r1 = makeRouter('router-1'), r2 = makeRouter('router-2')
let failed
try {
  await Promise.all(Object.values(envs).map((e) => e.start({}, { ready: () => fetch(e.base + '/v1/parameters', { headers: { authorization: 'Bearer ' + KEY } }).then((r) => r.ok, () => false) })))
  for (const f of Object.values(fronts)) await f.start()

  section('准备：路由上线前的老用户，回填到第一个实例')
  check('登记实例 dsh-0', (await route(['add', 'dsh-0', '--capacity', '200'])).code === 0)
  const old = await fetch(envs['dsh-0'].base + '/v1/chat-messages', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify(chat('u0', '第1问：路由上线前', '', { response_mode: 'blocking' })) })
  const oldBody = await old.json()
  const fill = await route(['backfill', 'dsh-0'])
  check('回填：client_api_conversations 里的老用户登记到 dsh-0', fill.code === 0 && fill.json?.added === 1 && (await routeOf('u0'))?.instance === 'dsh-0', fill.out + fill.err)
  check('回填可以重复跑，已有路由的不动', (await route(['backfill', 'dsh-0'])).json?.added === 0)
  await r1.start(); await r2.start()

  section('R07 没有 X-User-Id')
  const noUser = await call(r1, 'POST', '/v1/chat-messages', { body: chat('', '第1问') })
  check('R07 对话类请求不带 X-User-Id：400 missing_user', noUser.status === 400 && noUser.body.code === 'missing_user', JSON.stringify(noUser.body))
  check('R07 其余接口不带 X-User-Id 也是 400', (await call(r1, 'GET', '/v1/conversations?user=x')).status === 400)
  const p = await call(r1, 'GET', '/v1/parameters'), info = await call(r2, 'GET', '/v1/info')
  check('R07 两个静态接口不带用户：200，转给了某个实例', p.status === 200 && info.status === 200 && 'user_input_form' in p.body && 'name' in info.body)
  check('R07 静态接口不在路由表里造用户', (await db.query("SELECT count(*)::int AS n FROM router_user_routes WHERE user_id = ''")).rows[0].n === 0)

  section('R08 Bearer key 不对')
  const bad = await call(r1, 'POST', '/v1/chat-messages', { user: 'u-badkey', body: chat('u-badkey', '第1问'), headers: { authorization: 'Bearer wrong' } })
  const none = await fetch(r1.base + '/v1/conversations?user=u-badkey', { headers: { 'x-user-id': 'u-badkey' } })
  check('R08 key 不对或没带：401，错误体和 client-api 一致', bad.status === 401 && bad.body.code === 'unauthorized' && bad.body.status === 401 && none.status === 401)
  check('R08 路由表没有新增行，请求没到任何实例', await rowCount('u-badkey') === 0 && Object.values(fronts).every((f) => f.of('u-badkey').length === 0))

  section('R04 / R01 分配新用户')
  const a1 = await ask(r1, 'u1', '第1问：第一个经过路由的用户')
  check('只有 dsh-0 时新用户分给 dsh-0', a1.status === 200 && (await routeOf('u1'))?.instance === 'dsh-0' && fronts['dsh-0'].of('u1').length === 1, a1.answer)
  check('R04 加实例：登记 dsh-1 为 open', (await route(['add', 'dsh-1'])).code === 0)
  const oldAgain = await ask(r2, 'u0', '第2问：老用户', oldBody.conversation_id), u1Again = await ask(r1, 'u1', '第2问：继续', a1.id)
  check('R04 老用户不动：u0、u1 仍在 dsh-0，续聊正常', oldAgain.answer.includes('看到2个提问') && u1Again.answer.includes('看到2个提问') && (await routeOf('u0')).instance === 'dsh-0' && (await routeOf('u1')).instance === 'dsh-0' && fronts['dsh-1'].of('u0').length + fronts['dsh-1'].of('u1').length === 0, oldAgain.answer + ' / ' + u1Again.answer)
  const a2 = await ask(r2, 'u2', '第1问：新用户')
  check('R01 / R04 新用户分到人数最少的 open 实例（dsh-1：0 人，dsh-0：2 人）', a2.status === 200 && (await routeOf('u2'))?.instance === 'dsh-1' && fronts['dsh-1'].of('u2').length === 1 && a2.answer.includes('看到1个提问'), a2.answer)
  const a3 = await ask(r1, 'u3', '第1问：又一个新用户')
  const a4 = await ask(r1, 'u4', '第1问：再一个新用户')
  check('R01 继续按人数最少分：u3 → dsh-1（1 比 2），u4 人数相同按实例名 → dsh-0', (await routeOf('u3')).instance === 'dsh-1' && (await routeOf('u4')).instance === 'dsh-0' && a3.status === 200 && a4.status === 200)

  section('R02 同一用户的各种请求都落在同一实例')
  const rs = [r1, r2]
  let k = 0
  const next = () => rs[k++ % 2]
  const s1 = await stream(next(), 'u2', '第1问：流式')
  const c2 = s1.id
  const b2 = await ask(next(), 'u2', '第2问：阻塞续聊', c2)
  let taskId
  const slow = stream(next(), 'u2', '第3问：慢答', c2, { onFrame: (f) => { taskId ??= f.task_id } })
  await until(() => taskId, 20000, '慢答开始')
  const stop = await call(next(), 'POST', '/v1/chat-messages/' + taskId + '/stop', { user: 'u2', body: { user: 'u2' } })
  await slow
  const hist = await call(next(), 'GET', '/v1/messages?user=u2&limit=20&conversation_id=' + c2, { user: 'u2' })
  const fb = await call(next(), 'POST', '/v1/messages/' + (hist.body.data?.[0]?.id ?? 'x') + '/feedbacks', { user: 'u2', body: { user: 'u2', rating: 'like' } })
  const rn = await call(next(), 'POST', '/v1/conversations/' + c2 + '/name', { user: 'u2', body: { user: 'u2', name: '改名' } })
  const list = await call(next(), 'GET', '/v1/conversations?user=u2&limit=20', { user: 'u2' })
  const up = await upload(next(), 'u2')
  const tmp = await ask(next(), 'u2', '第1问：要删的会话')
  const del = await fetch(next().base + '/v1/conversations/' + tmp.id, { method: 'DELETE', headers: { ...H('u2'), 'content-type': 'application/json' }, body: JSON.stringify({ user: 'u2' }) })
  const statuses = { stream: s1.status, blocking: b2.status, stop: stop.status, history: hist.status, feedback: fb.status, rename: rn.status, list: list.status, upload: up.status, delete: del.status }
  check('R02 续聊、停止、历史、反馈、改名、列表、上传、删除都成功', Object.values(statuses).every((s) => s >= 200 && s < 300) && b2.answer.includes('看到2个提问') && list.body.data?.some((c) => c.id === c2 && c.name === '改名'), JSON.stringify(statuses))
  check('R02 这些请求全部落在 dsh-1，dsh-0 一个都没收到', fronts['dsh-0'].of('u2').length === 0 && fronts['dsh-1'].of('u2').length >= 11, 'dsh-1 收到 ' + fronts['dsh-1'].of('u2').length + ' 个')

  section('R03 两个路由副本同时遇到同一个新用户')
  const racers = Array.from({ length: 12 }, (_, i) => 'race-' + i)
  const raced = await Promise.all(racers.map((u) => Promise.all([r1, r2].map((r) => call(r, 'GET', '/v1/conversations?user=' + u, { user: u })))))
  const rows = await Promise.all(racers.map(rowCount))
  const placed = racers.map((u) => new Set(Object.entries(fronts).filter(([, f]) => f.of(u).length).map(([n]) => n)))
  check('R03 每个用户路由表里只有一行', rows.every((n) => n === 1), rows.join(','))
  check('R03 两个副本的请求都成功，且落在同一实例', raced.flat().every((r) => r.status === 200) && placed.every((s) => s.size === 1) && racers.every((u, i) => fronts[[...placed[i]][0]].of(u).length === 2), placed.map((s) => [...s].join('+')).join(','))

  section('R05 SSE 逐帧到达')
  const s5 = await stream(r1, 'u3', '第2问：慢答', a3.id)
  const msgs = s5.frames.filter((f) => f.event === 'message')
  const buckets = new Set(msgs.map((f) => Math.floor(f.at / 100))).size
  const gaps = msgs.slice(1).map((f, i) => f.at - msgs[i].at)
  check('R05 经过路由的慢答逐帧到达：帧分散在至少 50 个 100 ms 区间里，首帧不到 3 秒', s5.status === 200 && msgs.length >= 150 && buckets >= 50 && msgs[0].at < 3000, `${msgs.length} 帧、${buckets} 个区间、首帧 ${Math.round(msgs[0]?.at)} ms、最大间隔 ${Math.round(Math.max(...gaps))} ms`)

  section('R06 客户端断开，上游随之断开')
  const ac = new AbortController()
  const before6 = fronts['dsh-1'].of('u3').length
  let got = 0
  const s6 = stream(r2, 'u3', '第3问：慢答', a3.id, { signal: ac.signal, onFrame: (f) => { if (f.event === 'message' && ++got === 5) ac.abort() } })
  await s6
  const rec6 = await until(() => fronts['dsh-1'].of('u3').slice(before6).find((r) => r.done), 5000, '实例侧看到请求结束')
  check('R06 回答没完时客户端断开：实例侧的连接提前断开', rec6.closedEarly === true)
  await sleep(500)

  section('R09 用户所在实例停掉')
  const c9 = await ask(r1, 'u2', '第4问：停机前', c2)
  await fronts['dsh-1'].stop(); await envs['dsh-1'].stop()
  const down = await ask(r1, 'u2', '第5问：实例停了', c2)
  check('R09 实例连不上：503 instance_unavailable', down.status === 503 && down.body.code === 'instance_unavailable', JSON.stringify(down.body))
  check('R09 不改派：路由表还是 dsh-1，请求没有落到 dsh-0', (await routeOf('u2')).instance === 'dsh-1' && fronts['dsh-0'].of('u2').length === 0)
  await envs['dsh-1'].start({}, { ready: () => fetch(envs['dsh-1'].base + '/v1/parameters', { headers: { authorization: 'Bearer ' + KEY } }).then((r) => r.ok, () => false) })
  await fronts['dsh-1'].start()
  const back = await ask(r2, 'u2', '第5问：实例回来了', c2)
  check('R09 实例回来后续聊正常、历史还在', back.status === 200 && back.answer.includes('看到5个提问') && c9.answer.includes('看到4个提问'), back.answer)

  section('R10 迁移用户')
  const cA = a1.id
  const writerBefore = (await db.query('SELECT writer FROM sessions WHERE session_id = $1', [cA])).rows[0]?.writer
  const moving = route(['move', 'u1', 'dsh-1', '--drain', '1'])
  await until(async () => (await routeOf('u1'))?.state === 'moving', 5000, '置为 moving')
  await sleep(CACHE_SECONDS * 1000 + 100)   // 等两个副本的缓存都过期
  const during = await ask(r2, 'u1', '第3问：迁移中', cA)
  check('R10 迁移中：503 user_migrating，带 Retry-After', during.status === 503 && during.body.code === 'user_migrating' && Number(during.headers.get('retry-after')) > 0, JSON.stringify(during.body))
  const moved = await moving
  check('R10 管理脚本完成迁移，路由表改为 dsh-1 / active', moved.code === 0 && moved.json?.to === 'dsh-1' && (await routeOf('u1')).instance === 'dsh-1' && (await routeOf('u1')).state === 'active', moved.out + moved.err)
  const before10 = fronts['dsh-1'].of('u1').length
  const after = await ask(r1, 'u1', '第3问：迁移后', cA)
  const writerAfter = (await db.query('SELECT writer FROM sessions WHERE session_id = $1', [cA])).rows[0]?.writer
  check('R10 迁移后在新实例续聊，接得上之前的内容', after.status === 200 && after.answer.includes('看到3个提问') && fronts['dsh-1'].of('u1').length === before10 + 1, after.answer)
  check('R10 PG 里会话的写入者换成了新实例', !!writerBefore && !!writerAfter && writerBefore !== writerAfter)

  section('R11 迁走再迁回')
  await call(r2, 'POST', '/v1/conversations/' + cA + '/name', { user: 'u1', body: { user: 'u1', name: '在 dsh-1 上改的名' } })
  const cB = await ask(r1, 'u1', '第1问：在 dsh-1 上新开的会话')
  const back11 = await route(['move', 'u1', 'dsh-0', '--drain', '0'])
  check('R11 迁回 dsh-0', back11.code === 0 && (await routeOf('u1')).instance === 'dsh-0')
  const list11 = await call(r1, 'GET', '/v1/conversations?user=u1&limit=20', { user: 'u1' })
  const msgs11 = await call(r2, 'GET', '/v1/messages?user=u1&limit=20&conversation_id=' + cA, { user: 'u1' })
  check('R11 会话列表是最新的：有在 dsh-1 上新开的会话，名字是在 dsh-1 上改的', list11.status === 200 && list11.body.data?.some((c) => c.id === cB.id) && list11.body.data?.find((c) => c.id === cA)?.name === '在 dsh-1 上改的名', JSON.stringify(list11.body.data?.map((c) => c.name)))
  check('R11 消息是最新的：有在 dsh-1 上的那一问', msgs11.status === 200 && msgs11.body.data?.length === 3 && msgs11.body.data?.at(-1)?.query?.includes('迁移后'), (msgs11.body.data?.length ?? 0) + ' 条')
  const again11 = await ask(r1, 'u1', '第4问：迁回后', cA)
  check('R11 迁回后的续聊落在 dsh-0', fronts['dsh-0'].of('u1').at(-1)?.path === '/v1/chat-messages')
  check('R11 迁回后续聊，接得上', again11.status === 200 && again11.answer.includes('看到4个提问'), again11.status + ' ' + (again11.answer || JSON.stringify(again11.body)))

  // 以下几题 u1 都在 dsh-0 上，每题用一个新会话
  const slowTurn = async (id, n) => {
    let begun
    const started = new Promise((r) => { begun = r })
    const done = stream(r1, 'u1', '第' + n + '问：慢答', id, { onFrame: (f) => { if (f.event === 'message') begun() } })
    await started
    return { done }
  }
  const complete = (s) => s.frames.at(-1)?.event === 'message_end' && s.answer.includes('慢199')

  section('L04 用户正在回答时，在另一个实例的工作台里点开同一个会话')
  const c4 = await ask(r1, 'u1', '第1问：L04')
  const w4 = await writerOf(c4.id)
  const s4 = await slowTurn(c4.id, 2)
  const bench4 = await workbench('dsh-1', c4.id)
  await sleep(2000)   // 工作台收到历史之后才在后台恢复 Agent
  check('L04 工作台照样看得到历史，但拿不走写入权', bench4.snapshot?.type === 'snapshot' && await writerOf(c4.id) === w4)
  const t4 = await s4.done
  check('L04 这一轮正常答完', complete(t4), JSON.stringify(t4.frames.at(-1)).slice(0, 200))
  const n4 = await ask(r1, 'u1', '第3问：L04 下一轮', c4.id)
  check('L04 下一轮也正常', n4.status === 200 && n4.answer.includes('看到3个提问'), n4.status + ' ' + (n4.answer || JSON.stringify(n4.body)))
  bench4.close()

  section('L06 工作台点开空闲会话之后，用户在另一个实例上续聊')
  const c6 = await ask(r1, 'u1', '第1问：L06')
  const w6 = await writerOf(c6.id)
  const bench6 = await workbench('dsh-1', c6.id)
  await until(async () => await writerOf(c6.id) !== w6, 10000, '工作台恢复会话、取得写入权')
  const n6 = await ask(r1, 'u1', '第2问：L06 续聊', c6.id)
  check('L06 马上能续聊，接得上', n6.status === 200 && n6.answer.includes('看到2个提问') && fronts['dsh-0'].of('u1').at(-1)?.path === '/v1/chat-messages', n6.status + ' ' + (n6.answer || JSON.stringify(n6.body)))
  bench6.close()

  section('C03 两个实例同时收到同一个会话的提问')
  const c3 = await ask(r1, 'u1', '第1问：C03')
  const s3 = await slowTurn(c3.id, 2)
  const other3 = await askDirect('dsh-1', 'u1', '第3问：另一个实例上抢话', c3.id)
  check('C03 后来的那个：400 conversation_busy', other3.status === 400 && other3.body.code === 'conversation_busy', other3.status + ' ' + JSON.stringify(other3.body).slice(0, 200))
  const t3 = await s3.done
  check('C03 先来的那个正常答完', complete(t3), JSON.stringify(t3.frames.at(-1)).slice(0, 200))

  section('C01 两个实例同时改同一个会话')
  const c1x = await ask(r1, 'u1', '第1问：C01'), c1y = await ask(r1, 'u1', '第1问：C01 要删的')
  const s1x = await slowTurn(c1x.id, 2)
  const direct = async (method, path, body) => (await call(envs['dsh-1'], method, path, { user: 'u1', body })).status
  const m1x = (await call(envs['dsh-1'], 'GET', '/v1/messages?user=u1&limit=20&conversation_id=' + c1x.id, { user: 'u1' })).body.data?.[0]?.id
  const wrote = [await direct('POST', '/v1/conversations/' + c1x.id + '/name', { user: 'u1', name: '回答途中改的名' }), await direct('POST', '/v1/messages/' + m1x + '/feedbacks', { user: 'u1', rating: 'like' })]
  await s1x.done
  const s1y = await slowTurn(c1y.id, 2)
  wrote.push(await direct('DELETE', '/v1/conversations/' + c1y.id, { user: 'u1' }))
  await s1y.done
  const after1 = await Promise.all(Object.values(envs).map(async (e) => ({
    list: (await call(e, 'GET', '/v1/conversations?user=u1&limit=50', { user: 'u1' })).body.data ?? [],
    messages: (await call(e, 'GET', '/v1/messages?user=u1&limit=20&conversation_id=' + c1x.id, { user: 'u1' })).body.data ?? [],
  })))
  check('C01 dsh-0 回答途中在 dsh-1 改名、反馈：答完之后都还在，这一轮也在', wrote.every((s) => s < 300) && after1.every((a) => a.list.find((c) => c.id === c1x.id)?.name === '回答途中改的名' && a.messages.length === 2 && a.messages[0].feedback?.rating === 'like'), wrote.join(',') + ' ' + JSON.stringify(after1.map((a) => [a.list.find((c) => c.id === c1x.id)?.name, a.messages.map((m) => m.feedback)])))
  check('C01 dsh-0 回答途中在 dsh-1 删除：答完之后不会又冒出来', after1.every((a) => a.list.length > 0 && !a.list.some((c) => c.id === c1y.id)))

  section('L07 工作台点开过的会话，写入权被另一个实例拿走以后回来续聊')
  const c7 = await askDirect('dsh-1', 'u1', '第1问：L07')
  const w7 = await writerOf(c7.id)
  const bench7 = await workbench('dsh-0', c7.id)   // dsh-0 上这个 Agent 是工作台恢复的，client-api 没经手
  await until(async () => await writerOf(c7.id) !== w7, 10000, '工作台恢复会话、取得写入权')
  const o7 = await askDirect('dsh-1', 'u1', '第2问：L07 在 dsh-1 上', c7.id)
  const n7 = await ask(r1, 'u1', '第3问：L07 回到 dsh-0', c7.id)
  check('L07 不重启就能续聊，接得上', o7.status === 200 && n7.status === 200 && n7.answer.includes('看到3个提问'), o7.status + ' / ' + n7.status + ' ' + (n7.answer || JSON.stringify(n7.body)))
  bench7.close()
  const bench7b = await workbench('dsh-0', c7.id)
  check('L07 工作台再点开，看得到历史', bench7b.snapshot?.type === 'snapshot')
  bench7b.close()

  section('L05 迁移等待期间回答结束，迁完立即续聊')
  const c5 = await ask(r1, 'u1', '第1问：L05')
  const s5m = await slowTurn(c5.id, 2)
  const move5 = route(['move', 'u1', 'dsh-1', '--drain', '12'])
  const t5 = await s5m.done
  check('L05 迁移开始后，正在进行的回答照常答完', complete(t5) && (await routeOf('u1')).state === 'moving', JSON.stringify(t5.frames.at(-1)).slice(0, 200))
  check('L05 迁移完成', (await move5).code === 0 && (await routeOf('u1')).instance === 'dsh-1')
  const n5 = await ask(r1, 'u1', '第3问：迁完马上问', c5.id)
  check('L05 迁完立即续聊成功，接得上', n5.status === 200 && n5.answer.includes('看到3个提问'), n5.status + ' ' + (n5.answer || JSON.stringify(n5.body)))
  await route(['move', 'u1', 'dsh-0', '--drain', '0'])

  section('R12 大文件上传按流转发')
  const SIZE = 160 * 1024 * 1024, boundary = '----router' + randomBytes(6).toString('hex')
  const baseline = rssKb(r1.child.pid)
  let peak = baseline
  const sampler = setInterval(() => { try { peak = Math.max(peak, rssKb(r1.child.pid)) } catch { /* 进程不在 */ } }, 20)
  const big = await new Promise((resolve) => {
    const req = http.request(r1.base + '/v1/files/upload', { method: 'POST', headers: { ...H('u4'), 'content-type': 'multipart/form-data; boundary=' + boundary } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d }); res.on('end', () => resolve({ status: res.statusCode, body: t }))
    })
    req.on('error', (e) => resolve({ status: 0, body: String(e) }))
    const chunk = Buffer.alloc(1024 * 1024, 'a')
    ;(async () => {
      req.write('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n')
      for (let sent = 0; sent < SIZE; sent += chunk.length) { if (!req.write(chunk)) await new Promise((r) => req.once('drain', r)) }
      req.end('\r\n--' + boundary + '--\r\n')
    })()
  })
  clearInterval(sampler)
  const grewMb = Math.round((peak - baseline) / 1024)
  check('R12 160 MB 上传经路由成功', big.status >= 200 && big.status < 300, big.status + ' ' + big.body.slice(0, 150))
  check('R12 路由组件内存不随文件大小涨（增长不到 48 MB）', grewMb < 48, `起始 ${Math.round(baseline / 1024)} MB，峰值 ${Math.round(peak / 1024)} MB`)

  section('R13 路由表所在的库断开')
  await ask(r1, 'u4', '第2问：先进缓存', a4.id)
  cutPg()
  await sleep(CACHE_SECONDS * 1000 + 500)   // 缓存已过期，仍可在库不可用时使用
  const cachedUser = await ask(r1, 'u4', '第3问：库断了', a4.id)
  check('R13 库断开时已缓存的用户照常转发', cachedUser.status === 200 && cachedUser.answer.includes('看到3个提问'), cachedUser.status + ' ' + (cachedUser.answer || JSON.stringify(cachedUser.body)))
  const fresh = await ask(r1, 'u-dbdown', '第1问：库断了的新用户')
  check('R13 新用户 503 route_unavailable', fresh.status === 503 && fresh.body.code === 'route_unavailable', JSON.stringify(fresh.body))
  check('R13 库断开时有缓存的副本仍报就绪', (await fetch(r1.base + '/readyz')).status === 200)
  pgDown = false
  const recovered = await until(async () => { const r = await ask(r1, 'u-dbdown', '第1问：库恢复了'); return r.status === 200 && r }, 20000, '库恢复后新用户能分配')
  check('R13 库恢复后新用户正常分配', recovered.status === 200 && !!(await routeOf('u-dbdown')))

  section('R17 路由表所在的库变成黑洞（连得上但不回包）')
  await ask(r1, 'u4', '第4问：黑洞前进缓存', a4.id)
  holePg()
  await sleep(Math.max(CACHE_SECONDS * 1000, 4000))   // 缓存过期，后台探库也该探到了
  const readyTimes = []
  let readyAll = true
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now()
    const r = await fetch(r1.base + '/readyz', { signal: AbortSignal.timeout(5000) }).catch((e) => ({ status: 'error ' + e.message }))
    readyTimes.push(Date.now() - t0)
    if (r.status !== 200) readyAll = false
  }
  check('R17 库黑洞时 /readyz 不等库、1 秒内返回（就绪探针默认 1 秒超时）', readyTimes.every((ms) => ms < 1000), readyTimes.join(' / ') + ' ms')
  check('R17 库黑洞时有缓存的副本仍报就绪，不会被摘掉', readyAll)
  const t17 = Date.now()
  const hole = await ask(r1, 'u4', '第5问：库成了黑洞', a4.id)
  const ms17 = Date.now() - t17
  check('R17 库黑洞时已缓存的用户照常转发', hole.status === 200 && hole.answer.includes('看到5个提问'), hole.status + ' ' + (hole.answer || JSON.stringify(hole.body)))
  check('R17 已缓存的用户不等连库超时（3 秒）', ms17 < 2500, ms17 + ' ms')
  unholePg()
  const back17 = await until(async () => { const r = await ask(r1, 'u-hole', '第1问：黑洞过去了'); return r.status === 200 && r }, 20000, '黑洞过去后新用户能分配')
  check('R17 黑洞过去后新用户正常分配', back17.status === 200 && !!(await routeOf('u-hole')))

  section('R18 用户迁走以后库断开')
  for (const r of [r1, r2]) await ask(r, 'u18', '第1问：两个副本都有缓存')
  const from18 = (await routeOf('u18')).instance, to18 = from18 === 'dsh-0' ? 'dsh-1' : 'dsh-0'
  const move18 = await route(['move', 'u18', to18, '--drain', '1'])   // 期间和之后都没有请求，缓存里只有迁走之前的
  await ask(r1, 'u4', '第6问：没迁移的用户', a4.id)
  const n18 = fronts[from18].of('u18').length
  cutPg()
  await sleep(CACHE_SECONDS * 1000 + 500)
  const down18 = [await ask(r1, 'u18', '第1问：库断了'), await ask(r2, 'u18', '第1问：库断了')]
  const stay18 = await ask(r1, 'u4', '第7问：库断了', a4.id)
  check('R18 库断开时，已迁走的用户不会被转回旧实例', move18.code === 0 && fronts[from18].of('u18').length === n18, down18.map((r) => r.status + ' ' + (r.body.code ?? '')).join(' / '))
  check('R18 没迁移的用户照常', stay18.status === 200, String(stay18.status))
  pgDown = false
  const back18 = await until(async () => { const r = await ask(r1, 'u18', '第1问：库恢复了'); return r.status === 200 && r }, 20000, '库恢复')
  check('R18 库恢复后在新实例上', back18.status === 200 && fronts[to18].of('u18').length > 0 && fronts[from18].of('u18').length === n18)

  section('R19 取消正在等待的迁移')
  const isMoving = (user) => until(async () => (await routeOf(user)).state === 'moving', 10000, user + ' 置为 moving')
  const t19 = Date.now()
  const move19 = route(['move', 'u18', from18, '--drain', '6'])
  await isMoving('u18')
  const cancel19 = await route(['cancel-move', 'u18'])
  const done19 = await move19, ms19 = Date.now() - t19
  check('R19 cancel-move 之后不会再迁走，move 报告被取消、不等满', cancel19.code === 0 && done19.code !== 0 && !done19.json?.moved && done19.err.includes('取消') && (await routeOf('u18')).instance === to18 && (await routeOf('u18')).state === 'active' && ms19 < 7000, ms19 + ' ms ' + done19.code + ' ' + done19.out + done19.err)
  const idle19 = await route(['cancel-move', 'u18'])
  check('R19 没有在迁移时 cancel-move 如实说', idle19.code !== 0 && idle19.err.includes('没有在迁移'), idle19.out + idle19.err)
  const first19 = route(['move', 'u18', from18, '--drain', '3'])
  await isMoving('u18')
  await route(['cancel-move', 'u18'])
  const second19 = route(['move', 'u18', from18, '--drain', '8'])
  await isMoving('u18')
  const lost19 = await first19
  check('R19 取消后又发起一次：前一个 move 不会提前改掉后一个的路由', lost19.code !== 0 && (await routeOf('u18')).state === 'moving' && (await routeOf('u18')).instance === to18, lost19.out + lost19.err)
  await route(['cancel-move', 'u18']); await second19

  section('R20 move 等待期间断线')
  let child20
  const move20 = route(['move', 'u18', from18, '--drain', '60'], {}, (c) => { child20 = c })
  await isMoving('u18')
  await sleep(1200)
  const list20 = (await route(['list'])).json?.moving
  check('R20 list 列出正在迁移的用户和已持续时长', list20?.length === 1 && list20[0].user === 'u18' && list20[0].instance === to18 && list20[0].seconds >= 1 && list20[0].seconds < 30, JSON.stringify(list20))
  child20.kill('SIGHUP')
  const done20 = await move20
  const row20 = await routeOf('u18')
  check('R20 收到 SIGHUP：置回 active，仍在原实例，用户马上能用', done20.code === 1 && row20.state === 'active' && row20.instance === to18 && (await ask(r1, 'u18', '第1问：断线以后')).status === 200, done20.code + ' ' + done20.err + JSON.stringify(row20))
  await route(['cancel-move', 'u18'])

  section('R14 容量预警和满了照分')
  const loads = (await route(['list'])).json.instances
  // 新用户按人数最少分，不看容量：两个实例容量要相同、空位刚好填完，否则起始人数不齐时会一个超员、另一个还有空位
  const open14 = loads.filter((l) => l.state === 'open'), active14 = open14.reduce((s, l) => s + l.active, 0)
  const each14 = Math.max(Math.ceil((active14 + 10) / open14.length), ...open14.map((l) => l.active))
  const free14 = each14 * open14.length - active14
  for (const l of open14) await route(['capacity', l.instance, String(each14)])
  const status0 = (await route(['list'])).json.status
  const lowBefore = r1.events('capacity_low').length
  const fill14 = []
  for (let i = 0; i < free14; i += 1) fill14.push(await call(r1, 'GET', '/v1/conversations?user=cap-' + i, { user: 'cap-' + i }))
  await sleep(300)
  check('R14 剩余名额低于 20% 时预警', r1.events('capacity_low').length > lowBefore, `开始时容量 ${status0.capacity}、剩余 ${status0.remaining}；预警 ${JSON.stringify(r1.events('capacity_low').at(-1) ?? {})}`)
  const over = await call(r1, 'GET', '/v1/conversations?user=cap-over', { user: 'cap-over' })
  await sleep(300)
  const listed14 = (await route(['list'])).json.status
  check('R14 全部用满后新用户仍被分配，不被拒绝', fill14.every((r) => r.status === 200) && over.status === 200 && !!(await routeOf('cap-over')), 'list：' + JSON.stringify(listed14))
  check('R14 用满后升级告警（capacity_full / capacity_exceeded），管理脚本显示已满', r1.events('capacity_full').length > 0 && r1.events('capacity_exceeded').length > 0 && listed14.level === 'full')

  section('R15 活跃用户按最近 N 天算')
  await db.query("UPDATE router_user_routes SET last_seen_at = now() - interval '40 days' WHERE user_id = 'u0'")
  const l30 = (await route(['list'])).json.instances.find((l) => l.instance === 'dsh-0')
  const l60 = (await route(['list'], { DSH_SERVE_ROUTER_ACTIVE_DAYS: '60' })).json.instances.find((l) => l.instance === 'dsh-0')
  check('R15 40 天没来的用户不算进占用数（30 天）', l30.active === l30.total - 1, JSON.stringify(l30))
  check('R15 天数可配：按 60 天算时又算进去', l60.active === l60.total, JSON.stringify(l60))
  await route(['close', 'dsh-0'])
  await sleep(CACHE_SECONDS * 1000 + 200)
  const before15 = fronts['dsh-0'].of('u0').length
  const ret = await ask(r2, 'u0', '第3问：很久以后回来', oldBody.conversation_id)
  await sleep(300)
  const r15 = await routeOf('u0')
  check('R15 不活跃用户回来仍在原实例（即使原实例已不接新用户），续聊正常', ret.status === 200 && ret.answer.includes('看到3个提问') && r15.instance === 'dsh-0' && fronts['dsh-0'].of('u0').length === before15 + 1, ret.answer)
  check('R15 回来后 last_seen_at 刷新，重新算作活跃', Date.now() - new Date(r15.last_seen_at).getTime() < 60_000)
  await route(['open', 'dsh-0'])

  section('R16 实例改名')
  await route(['close', 'dsh-0'])
  const a16 = await ask(r1, 'u16', '第1问：改名之前')
  await route(['open', 'dsh-0'])
  const before16 = (await route(['list'])).json.instances.find((l) => l.instance === 'dsh-1')
  check('R16 准备：新用户在 dsh-1 上', a16.status === 200 && (await routeOf('u16'))?.instance === 'dsh-1' && !!before16, a16.answer)
  const taken16 = await route(['rename', 'dsh-1', 'dsh-0']), missing16 = await route(['rename', 'dsh-x', 'dsh-y'])
  check('R16 新名字已被占用、旧名字没登记：都拒绝，路由表不变', taken16.code !== 0 && missing16.code !== 0 && (await routeOf('u16')).instance === 'dsh-1', taken16.err + missing16.err)
  const rn16 = await route(['rename', 'dsh-1', 'dsh-9'])
  const list16 = (await route(['list'])).json.instances
  const after16 = list16.find((l) => l.instance === 'dsh-9')
  check('R16 改名：状态、容量、人数原样带到新名字，旧名字下不再有登记和用户',
    rn16.code === 0 && rn16.json?.users === before16.total && !!after16 && after16.state === before16.state && after16.capacity === before16.capacity && after16.total === before16.total && after16.active === before16.active && !list16.some((l) => l.instance === 'dsh-1'),
    rn16.out + rn16.err + JSON.stringify(list16))
  const cached16 = await ask(r1, 'u16', '第2问：缓存里还是旧名字', a16.id)
  check('R16 缓存周期内按旧名字照常转发（地址表里新旧名字都在）', cached16.status === 200 && cached16.answer.includes('看到2个提问'), cached16.status + ' ' + cached16.answer)
  await sleep(CACHE_SECONDS * 1000 + 200)
  const n16 = fronts['dsh-1'].of('u16').length
  const c16 = await ask(r1, 'u16', '第3问：改名以后', a16.id), c16b = await ask(r2, 'u16', '第4问：另一个副本', a16.id)
  const log16 = r1.logs.filter((l) => l.event === 'request' && l.user === 'u16').at(-1)
  check('R16 改名后原来的用户按新名字转到同一个实例，续聊正常', c16.status === 200 && c16b.answer.includes('看到4个提问') && (await routeOf('u16')).instance === 'dsh-9' && log16?.instance === 'dsh-9' && fronts['dsh-1'].of('u16').length === n16 + 2, c16.answer + ' / ' + c16b.answer + ' ' + JSON.stringify(log16))
  await route(['close', 'dsh-0'])
  const new16 = await ask(r2, 'u16-new', '第1问：改名以后的新用户')
  await route(['open', 'dsh-0'])
  check('R16 改名后新用户分到新名字', new16.status === 200 && (await routeOf('u16-new'))?.instance === 'dsh-9', new16.answer)

  section('日志')
  const reqLogs = r1.logs.filter((l) => l.event === 'request')
  check('每个请求一行：用户、实例、路径、状态码、耗时', reqLogs.length > 20 && reqLogs.filter((l) => l.user).every((l) => 'instance' in l && 'status' in l && 'ms' in l && l.path && !String(l.path).includes('?')))
  check('日志里没有 Bearer key 和请求体', !r1.raw.includes(KEY) && !r2.raw.includes(KEY) && !r1.raw.includes('第1问'))

  await r1.stop(); await r2.stop()
  for (const f of Object.values(fronts)) await f.stop()
  for (const e of Object.values(envs)) await e.stop()
  await envs['dsh-1'].finish()
  failed = await main.finish()
  // 两个实例的结果都记在 main 上；dsh-1 的 finish 只为清理
} catch (error) {
  console.log(r1.raw.slice(-3000)); console.log(r2.raw.slice(-1500))
  await r1.stop().catch(() => {}); await r2.stop().catch(() => {})
  await envs['dsh-1'].finish().catch(() => {})
  failed = await main.finish(error)
} finally {
  await db.end().catch(() => {})
  pgProxy.close()
  await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)').catch((e) => console.log('删测试库失败：' + e.message))
  await admin.query('DROP ROLE IF EXISTS ' + role).catch(() => {})
  await admin.end()
  if (!process.argv.includes('--keep')) rmSync(shared, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
