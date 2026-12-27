#!/usr/bin/env node
/**
 * client-api「工作台上的用户会话只读」的目标域题目 W01～W12：研发在 dsh 自带网页（工作台）上能看用户的会话，但改不了、停不了、归档不了，
 * 用户端不受影响；研发自己的会话和分叉出来的副本照常读写。工作台的动作用它自己的接口（Remote API）发。
 *   DSH_BIN=<目标版本的 dsh> [DSH_SERVE_TEST_PG_URL=postgres://…] node tests/e2e/workbench-readonly.mjs [--keep]
 * W07、W11 要两个实例共用一个库，没设 DSH_SERVE_TEST_PG_URL 时跳过（CI 里必须设）；另要 router/ 里 npm ci 过（用它的 pg）。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT, createEnv, sleep, until } from './harness.mjs'

const PG = process.env.DSH_SERVE_TEST_PG_URL
if (!PG && process.env.CI) throw new Error('CI 里必须设置 DSH_SERVE_TEST_PG_URL')
const KEY = 'e2e-key', PROXY_KEY = 'readonly-e2e-proxy-key-0123456789-0123456789'
const DEV = { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' }
const auth = { authorization: 'Bearer ' + KEY }
const READONLY = '只能查看', UNKNOWN = '暂时无法确认会话归属'
let readonlyOn = true
const clientApi = (e, cwd, more = '') => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + cwd + "', agentPreset: minimal, idleReleaseMs: 1500" + more + '}\n'
const env = await createEnv({
  name: 'workbench-readonly', plugins: ['client-api', 'proxy-auth', 'ops-log', '../tests/e2e/fixtures/inspect'], env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => clientApi(e, e.workspace, readonlyOn ? '' : ', clientSessionsReadonly: false') + "- id: dsh-serve-ops-log\n  config: {dir: '" + join(e.work, 'logs') + "'}\n"
    + "- id: session-query-sqlite\n  config: {path: ':memory:', openAt: first-search}\n",   // 全文搜索 dsh 默认不开
})
const { check, section } = env

/** 一个实例上的用户端和工作台 */
function on(e) {
  const self = {}
  const http = async (method, path, body, headers = {}) => {
    const r = await fetch(e.base + path, { method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  }
  self.http = http
  self.ready = () => http('GET', '/v1/parameters').then((r) => r.status === 200, () => false)
  self.ask = async (user, query, id = '', more = {}) => {
    const r = await http('POST', '/v1/chat-messages', { query, user, conversation_id: id, inputs: {}, response_mode: 'blocking', ...more })
    return { status: r.status, answer: r.body.answer ?? '', id: r.body.conversation_id ?? id, body: r.body }
  }
  self.history = async (user, id) => (await http('GET', '/v1/messages?limit=50&user=' + user + '&conversation_id=' + id)).body.data ?? []
  self.live = async (id) => (await http('GET', '/e2e-inspect/live?id=' + id)).body.live
  /** 工作台调一个方法：{ ok, value, error, message } */
  self.rpc = async (endpoint, args) => {
    const r = await e.rpc(endpoint, DEV, args)
    let j = {}; try { j = JSON.parse(r.text) } catch { /* 不是 JSON */ }
    const result = j.payload ?? j.result ?? j
    return { ok: result.ok === true, value: result.value, message: result.error?.message ?? '', raw: r.status + ' ' + r.text.slice(0, 200) }
  }
  self.prompt = (id, text, mode = 'queue') => self.rpc('session/prompt', { request: { sessionId: id, requestId: randomUUID(), content: [{ type: 'text', text }], mode } })
  self.events = async (id) => { const r = await self.rpc('session/events', { request: { address: { kind: 'session', sessionId: id }, limit: 200 } }); return JSON.stringify(r.value ?? '') }
  self.open = (id) => e.openInWorkbench(id, DEV)
  /** 订阅会话，把收到的都记下来 */
  self.follow = (id) => new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + e.port + '/api/remote.mux', { headers: DEV })
    const got = { text: '', close: () => ws.close() }
    ws.onopen = () => ws.send(JSON.stringify({ type: 'open', streamId: 's', endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId: id }, activate: true, assistantStream: true } } } }))
    ws.onmessage = (m) => { got.text += m.data; resolve(got) }
    ws.onerror = (x) => reject(new Error('工作台连不上：' + x.message))
  })
  /** 会话内容搜索（dsh 0.4 起是流式的 session/searchStream）：收到 done 帧为止，返回全部原文 */
  self.search = (query) => new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + e.port + '/api/remote.mux', { headers: DEV })
    let text = ''
    const end = () => { clearTimeout(timer); ws.close(); resolve(text) }
    const timer = setTimeout(end, 5000)
    ws.onopen = () => ws.send(JSON.stringify({ type: 'open', streamId: 'q', endpoint: 'session/searchStream', payload: { args: { request: { query } } } }))
    ws.onmessage = (m) => { text += m.data; if (/"type":"done"|"type":"(end|error|close)"/.test(m.data)) end() }
    ws.onerror = (x) => { clearTimeout(timer); reject(new Error('工作台连不上：' + x.message)) }
  })
  self.workspaceOf = async (cwd) => (await self.rpc('workspace/create', { request: { path: cwd } })).value?.workspace?.workspaceId
  self.cool = (id) => until(async () => !(await self.live(id)), 15000, '会话空闲释放')
  return self
}
const denied = (r, text = READONLY) => !r.ok && r.message.includes(text)
const all = (list, f = denied) => list.every((r) => f(r))
const brief = (list) => list.map((r) => r.ok ? '接受了' : r.message.slice(0, 40) || r.raw).join(' | ')

const w = on(env)
let failed
try {
  await env.start({}, { ready: w.ready })
  await until(async () => (await w.rpc('session/list', { _request: {} })).ok, 20000, '工作台接口就绪')

  section('W01 发消息、插话、改排队消息、斜杠命令')
  const c1 = await w.ask('u1', '第1问：你好')
  const tries = [
    await w.prompt(c1.id, '第9问：工作台代问'), await w.prompt(c1.id, '第9问：工作台插话', 'steer'),
    await w.rpc('session/updateQueue', { request: { sessionId: c1.id, itemId: randomUUID(), action: { kind: 'remove' } } }),
    await w.rpc('commands/execute', { agentId: c1.id, line: '/compact', submittedAttachments: [] }),
  ]
  check('W01 全部被拒，提示说明原因', all(tries), brief(tries))
  await sleep(500)
  check('W01 会话日志里没有工作台的消息', !(await w.events(c1.id)).includes('第9问'))
  const n1 = await w.ask('u1', '第2问：继续', c1.id)
  check('W01 用户下一问，模型只看到用户自己的 2 个提问', n1.answer.includes('看到2个提问'), n1.answer)
  const schedule = await w.rpc('schedule/create', { request: { title: 't', prompt: '第9问：定时', timing: { kind: 'after', after_seconds: 3600 }, target: { kind: 'session', sessionId: c1.id } } })
  check('W01 不能建一个往用户会话里发消息的定时任务', denied(schedule), brief([schedule]))

  section('W02 用户回答途中，工作台停止、插话')
  const c2 = await w.ask('u2', '第1问：开头')
  const before2 = env.model.state.slowStarted
  const slow = w.ask('u2', '第2问：慢答', c2.id)
  await until(() => env.model.state.slowStarted > before2, 20000, '慢答开始')
  const stop = [await w.rpc('session/cancel', { request: { sessionId: c2.id } }), await w.prompt(c2.id, '第9问：插话', 'steer')]
  const got = await w.follow(c2.id)
  const s2 = await slow
  check('W02 停止、插话被拒', all(stop), brief(stop))
  check('W02 用户收到完整回答', s2.status === 200 && s2.answer.includes('慢199'), s2.answer.slice(-20))
  check('W08 回答途中工作台看得到逐字生成', got.text.includes('assistant-stream') && got.text.includes('慢199'))
  got.close()

  section('W03 归档、整组归档、移除工作区')
  const c3 = await w.ask('u3', '第1问：你好')
  const ws3 = await w.workspaceOf(join(env.workspace, 'users/u3'))
  const arch = [
    await w.rpc('workspace/archiveSession', { request: { sessionId: c3.id } }), await w.rpc('workspace/archiveAllSessions', { request: { workspaceId: ws3 } }),
    await w.rpc('workspace/delete', { request: { workspaceId: ws3 } }),
  ]
  check('W03 全部被拒', !!ws3 && all(arch), brief(arch))
  const n3 = await w.ask('u3', '第2问：继续', c3.id)
  check('W03 用户继续提问有回答', n3.status === 200 && n3.answer.includes('看到2个提问'), n3.status + ' ' + (n3.answer || JSON.stringify(n3.body)))

  section('W04 改标题、换模型、切换预设、开终端、改目标')
  const c4 = await w.ask('u4', '第1问：你好')
  const change = [
    await w.rpc('session/rename', { request: { sessionId: c4.id, title: '工作台改的' } }), await w.rpc('session/selectModel', { request: { sessionId: c4.id, provider: 'mock', model: 'mock' } }),
    await w.rpc('agentPresets/select', { agentId: c4.id, agentPreset: 'minimal' }), await w.rpc('terminal/create', { agentId: c4.id, request: { id: 'e2e-term', cols: 80, rows: 24 } }), await w.rpc('goals/create', { agentId: c4.id, request: { objective: 'x' } }),
  ]
  check('W04 全部被拒', all(change), brief(change))

  section('W05 只看不恢复会话')
  await w.cool(c1.id)
  const view = await w.open(c1.id)
  const reads = [
    await w.rpc('commands/list', { agentId: c1.id }), await w.rpc('goals/get', { agentId: c1.id }), await w.rpc('agentPresets/composed', { agentId: c1.id }),
    await w.rpc('fileReferences/list', { agentId: c1.id, query: '' }), await w.rpc('sessionReferenceResolver/candidates', { agentId: c1.id, query: '' }),
    await w.rpc('skills/list', { request: { sessionId: c1.id } }), await w.rpc('sessionStatus/mark', { sessionId: c1.id, action: { type: 'read', throughTurn: 1 } }),
    await w.rpc('agentPresets/label', { agentId: c1.id }),
  ]
  await sleep(2000)   // 工作台收到历史之后才在后台恢复会话
  check('W05 点开并读完页面要的内容，会话没有被恢复', view.snapshot?.type === 'snapshot' && await w.live(c1.id) === false)
  check('W05 页面要的内容都读得到，不报错', reads.every((r) => r.ok), brief(reads))
  check('W05 斜杠命令列表是空的，不是报错', reads[0].ok && Array.isArray(reads[0].value) && reads[0].value.length === 0, reads[0].raw)
  view.close()

  let found = ''
  // 索引在后台建，刚启动时可能还没收录
  await until(async () => (found = await w.search('第1问')).includes(c1.id), 15000, '搜索收录').catch(() => {})
  check('W08 搜索搜得到用户会话', found.includes(c1.id), found.slice(0, 300))

  section('W06 用户删掉的会话、子 agent 会话')
  const c6 = await w.ask('u6', '第1问：要删的')
  await w.http('DELETE', '/v1/conversations/' + c6.id, { user: 'u6' })
  const gone = await w.prompt(c6.id, '第9问：已删除')
  check('W06 用户已删除的会话同样只读', denied(gone), brief([gone]))
  const child = randomUUID(), grandchild = randomUUID()
  const made = (await w.http('GET', '/e2e-inspect/child?id=' + c4.id + '&child=' + child + '&cwd=' + env.cwd)).body
  const made2 = (await w.http('GET', '/e2e-inspect/child?id=' + child + '&child=' + grandchild + '&cwd=' + env.cwd)).body
  const kids = [await w.rpc('subagents/prompt', { request: { requestId: randomUUID(), childSessionId: child, delivery: 'queue', content: [{ type: 'text', text: '第9问' }] } }), await w.rpc('subagents/interruptByUser', { childSessionId: grandchild })]
  check('W06 子 agent、子 agent 的子 agent 同样只读', !made.error && !made2.error && all(kids), brief(kids) + ' ' + (made.error ?? made2.error ?? ''))

  section('W08 正例：看历史、附件、搜索')
  const form = new FormData(); form.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 'p.png')
  const up = await (await fetch(env.base + '/v1/files/upload', { method: 'POST', headers: { ...auth, 'x-user-id': 'u8' }, body: form })).json()
  const c8 = await w.ask('u8', '第1问：看附件', '', { files: [{ type: 'image', transfer_method: 'local_file', upload_file_id: up.id }] })
  const page = await w.events(c8.id)
  const find = (v) => { if (!v || typeof v !== 'object') return undefined; if (v.type === 'image' && v.attachment) return v.attachment; for (const x of Object.values(v)) { const f = find(x); if (f) return f } return undefined }
  const picture = await w.rpc('session/attachment', { request: { sessionId: c8.id, attachment: find(JSON.parse(page)) } })
  check('W08 看得到历史，图片取得到', page.includes('第1问：看附件') && picture.ok && !!picture.value?.data, picture.raw.slice(0, 120))

  section('W09 正例：分叉副本、研发自己的会话')
  await w.cool(c8.id)
  const fork = await w.rpc('session/fork', { request: { sessionId: c8.id } })
  const fid = fork.value?.sessionId
  const asked = await w.prompt(fid, '第2问：在副本里调试')
  await until(async () => (await w.events(fid)).includes('看到2个提问'), 15000, '副本里的回答').catch(() => {})
  check('W09 能从用户会话分叉，副本里能提问', fork.ok && asked.ok && (await w.events(fid)).includes('看到2个提问'), brief([fork, asked]))
  check('W09 原会话没有多出内容', !(await w.events(c8.id)).includes('在副本里调试') && (await w.history('u8', c8.id)).length === 1)
  const own = (await w.rpc('session/create', { request: { cwd: env.cwd } })).value?.sessionId
  const mine = [
    await w.prompt(own, '第1问：研发自己的'), await w.rpc('session/rename', { request: { sessionId: own, title: '我的' } }), await w.rpc('commands/list', { agentId: own }),
    await w.rpc('session/rename', { request: { sessionId: fid, title: '副本' } }), await w.rpc('workspace/archiveSession', { request: { sessionId: fid } }),
  ]
  check('W09 研发自己的会话和副本：发消息、改名、归档都正常', mine.every((r) => r.ok) && mine[2].value.length > 0, brief(mine))
  const absent = await w.prompt(randomUUID(), '第1问')
  check('W09 不存在的会话：仍是 dsh 自己的「不存在」', !absent.ok && !denied(absent) && /not found/.test(absent.message), absent.message)

  section('W10 正例：用户端不受影响')
  const task = []
  const r10 = await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query: '第1问：慢答', user: 'u10', inputs: {}, response_mode: 'streaming' }) })
  let buf = '', stopped
  for await (const chunk of r10.body) {
    buf += Buffer.from(chunk).toString()
    const f = /^data: (.+)$/m.exec(buf)?.[1]
    if (f && !stopped && buf.includes('慢3')) { task.push(JSON.parse(f)); stopped = await w.http('POST', '/v1/chat-messages/' + task[0].task_id + '/stop', { user: 'u10' }) }
  }
  const id10 = task[0].conversation_id
  check('W10 用户自己能停止', stopped?.status === 200 && buf.includes('message_end') && !buf.includes('慢199'))
  const m10 = (await w.history('u10', id10))[0]
  const user10 = [(await w.ask('u10', '第2问：继续', id10)).status, (await w.http('POST', '/v1/conversations/' + id10 + '/name', { user: 'u10', name: '新名字' })).status, (await w.http('POST', '/v1/messages/' + m10.id + '/feedbacks', { user: 'u10', rating: 'like' })).status]
  check('W10 续聊、改名、反馈、删除都正常', user10.every((s) => s === 200) && (await fetch(env.base + '/v1/conversations/' + id10, { method: 'DELETE', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ user: 'u10' }) })).status === 204, user10.join(','))
  await env.stop()

  section('W12 关掉开关恢复原行为；已归档的会话')
  readonlyOn = false; env.writePatch()
  await env.start({}, { ready: w.ready })
  await until(async () => (await w.rpc('session/list', { _request: {} })).ok, 20000, '工作台接口就绪')
  const off = [await w.rpc('session/rename', { request: { sessionId: c4.id, title: '工作台改的' } }), await w.rpc('workspace/archiveSession', { request: { sessionId: c3.id } })]
  check('W12 关掉以后工作台能改名、归档', off.every((r) => r.ok), brief(off))
  const a3 = await w.ask('u3', '第3问：归档以后', c3.id)
  check('W12 会话已归档：用户提问得到明确的错误，不是空白回答', a3.status === 400 && a3.body.code === 'conversation_archived', a3.status + ' ' + JSON.stringify(a3.body).slice(0, 160))
  await env.stop()
  readonlyOn = true; env.writePatch()
  await env.start({}, { ready: w.ready })
  await until(async () => (await w.rpc('session/list', { _request: {} })).ok, 20000, '工作台接口就绪')
  check('W06 重启以后（内存里没有归属）仍是只读', denied(await w.prompt(c6.id, '第9问')) && denied(await w.prompt(c1.id, '第9问')))
  const back = await w.rpc('workspace/unarchiveSession', { request: { sessionId: c3.id } })
  const b3 = await w.ask('u3', '第3问：恢复以后', c3.id)
  check('W08 工作台能把误归档的恢复，用户接着能问', back.ok && b3.status === 200 && b3.answer.includes('看到3个提问'), brief([back]) + ' ' + b3.answer)
  await env.stop()
  const logs = readdirSync(join(env.work, 'logs')).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(env.work, 'logs', f), 'utf8')).join('').split('\n').filter((l) => l.includes('写操作已拒绝'))
  check('W01 拒绝时留有日志：方法名和会话 id，没有消息内容', logs.some((l) => l.includes('session/prompt') && l.includes(c1.id)) && !logs.some((l) => l.includes('第9问')), logs.length + ' 条')

  if (!PG) console.log('\n未设置 DSH_SERVE_TEST_PG_URL，跳过 W07、W11')
  else await twoInstances()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)

/** W07、W11：两个实例共用一个库，dsh-0 连库经过一个可以断开的代理 */
async function twoInstances() {
  const pg = createRequire(join(ROOT, 'router/package.json'))('pg')
  const url = new URL(PG), database = 'readonly_e2e_' + randomBytes(4).toString('hex')
  const admin = new pg.Client({ connectionString: url.href })
  await admin.connect(); await admin.query('CREATE DATABASE ' + database)
  const target = new URL(url); target.pathname = '/' + database
  const db = new pg.Client({ connectionString: target.href })
  await db.connect()
  let down = false
  const links = new Set()
  const proxy = net.createServer((c) => {
    if (down) { c.destroy(); return }
    const u = net.connect(Number(url.port || 5432), url.hostname)
    for (const s of [c, u]) { links.add(s); s.on('error', () => {}); s.on('close', () => { links.delete(s); c.destroy(); u.destroy() }) }
    c.pipe(u); u.pipe(c)
  })
  const proxyPort = await new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(proxy.address().port)))
  const shared = mkdtempSync(join(tmpdir(), 'readonly-e2e-shared-'))
  const make = (name, host, port) => createEnv({
    name: 'readonly-' + name, plugins: ['session-postgres', 'client-api', 'proxy-auth', '../tests/e2e/fixtures/inspect'],
    env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY, DSH_SERVE_INSTANCE: name, DSH_SERVE_SESSION_PG_HOST: host, DSH_SERVE_SESSION_PG_PORT: String(port), DSH_SERVE_SESSION_PG_DATABASE: database, DSH_SERVE_SESSION_PG_USER: decodeURIComponent(url.username), DSH_SERVE_SESSION_PG_PASSWORD: decodeURIComponent(url.password) },
    patch: (e) => clientApi(e, shared, ', registerUserWorkspaces: false'),
  })
  const envs = []
  try {
    envs.push(await make('dsh-0', '127.0.0.1', proxyPort), await make('dsh-1', url.hostname, url.port || 5432))
    const [w0, w1] = envs.map(on)
    await Promise.all(envs.map((e, i) => e.start({}, { ready: [w0, w1][i].ready })))
    await until(async () => (await w0.rpc('session/list', { _request: {} })).ok, 20000, '工作台接口就绪')
    const writer = async (id) => (await db.query('SELECT writer FROM sessions WHERE session_id = $1', [id])).rows[0]?.writer

    section('W11 在 dsh-0 的工作台上看 dsh-1 的用户会话')
    const c = await w1.ask('u11', '第1问：在 dsh-1 上'), d = await w1.ask('u11', '第1问：W07 用')
    const owner = await writer(c.id)
    const tried = [await w0.prompt(c.id, '第9问：别的实例'), await w0.rpc('session/rename', { request: { sessionId: c.id, title: 'x' } })]
    check('W11 同样只读', all(tried), brief(tried))
    const seen = await w0.open(c.id)
    await w0.rpc('commands/list', { agentId: c.id })
    await sleep(2000)
    check('W11 看得到历史，会话没有在 dsh-0 上恢复，写入权不变', seen.snapshot?.type === 'snapshot' && await w0.live(c.id) === false && !!owner && await writer(c.id) === owner)
    seen.close()
    const next = await w1.ask('u11', '第2问：继续', c.id)
    check('W11 用户在 dsh-1 上接着问，正常', next.answer.includes('看到2个提问'), next.answer)

    section('W07 库断开')
    const own = (await w0.rpc('session/create', { request: { cwd: envs[0].cwd } })).value?.sessionId
    await w0.prompt(own, '第1问：研发自己的')
    await until(async () => (await w0.events(own)).includes('看到1个提问'), 15000, '研发会话的回答')
    down = true; for (const s of links) s.destroy()
    const cut = [await w0.prompt(d.id, '第9问'), await w0.rpc('workspace/archiveSession', { request: { sessionId: d.id } }), await w0.prompt(own, '第2问')]
    check('W07 查不到归属时写操作拒绝，并说明原因', all(cut, (r) => denied(r, UNKNOWN)), brief(cut))
    const known = await w0.prompt(c.id, '第9问')
    check('W07 已经确认过的用户会话，仍提示只读', denied(known), brief([known]))
    down = false
    await until(async () => denied(await w0.prompt(d.id, '第9问')), 20000, '库恢复后认出用户会话')
    const again = await until(async () => { const r = await w0.prompt(own, '第2问：恢复后'); return r.ok && r }, 20000, '库恢复后研发自己的会话能用')
    check('W07 恢复后：用户会话只读，研发自己的会话能发消息，不用重启', again.ok)
    for (const e of envs) await e.stop()
  } finally {
    for (const e of envs) await e.finish()
    await db.end().catch(() => {}); proxy.close(); for (const s of links) s.destroy()
    await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)').catch((e) => console.log('删测试库失败：' + e.message))
    await admin.end()
    if (!process.argv.includes('--keep')) rmSync(shared, { recursive: true, force: true })
  }
}
