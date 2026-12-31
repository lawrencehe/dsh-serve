#!/usr/bin/env node
// DSH Serve 整体回归：业务网关 → dsh → PG / 对象存储 / NAS 的平台检查，外加业务方自己写的行为题。全过退出码 0，有失败 1，环境不通 2。
//   node deploy/acceptance/regression/run.mjs                  平台检查 + core 档行为题
//   node deploy/acceptance/regression/run.mjs --full           加上 full 档行为题
//   node deploy/acceptance/regression/run.mjs --only P,U01     按编号前缀挑；--repeat 3 每道行为题跑 3 遍，有一遍不过就算不过
//   node deploy/acceptance/regression/run.mjs --list           只列行为题（加 --full 列全部），不连任何系统
// 在运维机上跑，要 kubectl、psql，读环境文件和密钥文件（库口令）。
// 影响：调真实模型；用两个测试用户建会话，结束时删除（PG 留聊天内容行，桶里留 1 个很小的附件）；不重启、不改别人的数据。
// 行为题：同目录 cases.jsonl（没有就只跑平台检查），格式见 cases.example.jsonl 和 deploy/acceptance/README.md；换文件用 DSH_SERVE_REGRESSION_CASES。
// 可选环境变量：OUT 结果目录（默认同目录 out/），CONC 并发（默认 4），
//   DSH_SERVE_REGRESSION_ALLOWED_TOOLS  行为题里允许出现的工具名（正则）；面客会话不该拿到 shell / 读写文件的工具。不设就不检查
//   DSH_SERVE_REGRESSION_LEAK           回答正文里不许出现的内部标记（正则），默认见下
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomInt, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { loadEnv, need, json, gatewayHeaders } from '../lib/env.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (n) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv[i + 1] }
const only = opt('--only')?.split(','), repeat = Number(opt('--repeat') ?? 1), full = argv.includes('--full')
const picked = (id) => !only || only.some(p => id.startsWith(p))
const CASES = process.env.DSH_SERVE_REGRESSION_CASES || join(HERE, 'cases.jsonl')
const cases = (existsSync(CASES) ? readFileSync(CASES, 'utf8').trim().split('\n').filter(l => l.trim() && !l.startsWith('//')).map(l => JSON.parse(l)) : [])
  .filter(c => picked(c.id) && (full || only || c.level === 'core'))
if (argv.includes('--list')) { for (const c of cases) console.log(c.id, c.level, c.area, c.why); process.exit(0) }

loadEnv()
const [NS, DEPLOY, GW, HOST, USER, OTHER, PG_HOST, PG_PORT, PG_USER, PG_DB, PG_PASSWORD, D, HOME_DIR, WORK_DIR, FSTYPE, OSS_PUBLIC, LLM_KEY_ENV] = need('DSH_SERVE_NAMESPACE', 'DSH_SERVE_DEPLOY', 'DSH_SERVE_GATEWAY_URL',
  'DSH_SERVE_PUBLIC_HOST', 'DSH_SERVE_TEST_USER_A', 'DSH_SERVE_TEST_USER_B', 'DSH_SERVE_TEST_PG_HOST', 'DSH_SERVE_SESSION_PG_PORT', 'DSH_SERVE_SESSION_PG_USER', 'DSH_SERVE_SESSION_PG_DATABASE',
  'DSH_SERVE_SESSION_PG_PASSWORD', 'DSH_SERVE_DSH_HOME', 'DSH_SERVE_USER_HOME', 'DSH_SERVE_WORKSPACE_DIR', 'DSH_SERVE_NAS_FSTYPE', 'DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT', 'DSH_SERVE_LLM_KEY_ENV')
const WEB = 'https://' + HOST, INPUTS = json('DSH_SERVE_TEST_INPUTS'), ANON = process.env.DSH_SERVE_GATEWAY_ANON_STATUS
const OSS_HOST = new URL(/^https?:/.test(OSS_PUBLIC) ? OSS_PUBLIC : 'https://' + OSS_PUBLIC).host
const exec = promisify(execFile)
const run = async (cmd, args, o = {}) => (await exec(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60000, ...o })).stdout
const kubectl = (...a) => run('kubectl', ['-n', NS, ...a])
const sh = (s) => kubectl('exec', 'sts/' + DEPLOY, '-c', 'dsh', '--', 'sh', '-c', s)
const lit = (s) => "'" + String(s).replaceAll("'", "''") + "'"
const sql = async (q) => (await run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-h', PG_HOST, '-p', PG_PORT, '-U', PG_USER, '-d', PG_DB, '-qAtc', q],
  { env: { PATH: process.env.PATH, PGPASSWORD: PG_PASSWORD } })).trim()
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
async function until(fn, what, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('等不到：' + what); await sleep(500) } }

// ---------- 网关客户端 ----------
const idOf = (user) => gatewayHeaders(user) // 怎么带身份由环境文件的 DSH_SERVE_GATEWAY_HEADERS 定
async function api(method, path, { user = USER, body } = {}) {
  const raw = body === undefined || body instanceof FormData
  const r = await fetch(GW + path, { method, signal: AbortSignal.timeout(60000), headers: { ...(user ? idOf(user) : {}), ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw ? body : JSON.stringify(body) })
  const text = await r.text(); let data; try { data = JSON.parse(text) } catch { data = text.slice(0, 300) }
  return { status: r.status, data }
}
const made = [] // [用户, 会话 id]，结束时删
async function chat(query, { user = USER, conversation = '', files, onEvent } = {}) {
  const t = Date.now(), out = { status: 0, answer: '', events: [], conversation, firstMs: null }
  const r = await fetch(GW + '/chat-messages', { method: 'POST', signal: AbortSignal.timeout(240000), headers: { ...idOf(user), 'content-type': 'application/json' },
    body: JSON.stringify({ query, user, conversation_id: conversation, response_mode: 'streaming', inputs: INPUTS, ...(files ? { files } : {}) }) })
  out.status = r.status
  if (!String(r.headers.get('content-type')).includes('event-stream')) { out.body = await r.text(); return out }
  let buf = ''; const dec = new TextDecoder()
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true })
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
      if (!line.startsWith('data:')) continue
      let d; try { d = JSON.parse(line.slice(5)) } catch { continue }
      if (d.conversation_id && !out.conversation) { out.conversation = d.conversation_id; made.push([user, d.conversation_id]) }
      out.events.push(d.event)
      if (d.event === 'message') { out.answer += d.answer ?? ''; out.firstMs ??= Date.now() - t }
      if (d.event === 'error') out.error = d.message ?? JSON.stringify(d)
      if (onEvent) await onEvent(d)
    }
  }
  out.ms = Date.now() - t
  return out
}
// 从 PG 的会话事件取第 n 轮的工具调用和结束原因
async function turnOf(conversation, n) {
  const rows = await until(async () => {
    const raw = await sql("SELECT data FROM session_events WHERE session_id = " + lit(conversation) + " AND data::json->>'type' IN ('turn/start','tool/call','turn/end') ORDER BY seq")
    const ev = raw.split('\n').filter(Boolean).map(l => JSON.parse(l))
    return ev.filter(e => e.type === 'turn/end').length >= n ? ev : null
  }, 'PG 里第 ' + n + ' 轮的 turn/end')
  let turn = 0; const tools = []; let reason
  for (const e of rows) {
    if (e.type === 'turn/start') turn += 1
    else if (turn === n && e.type === 'tool/call') tools.push(e.data.name)
    else if (turn === n && e.type === 'turn/end') reason = e.data.reason
  }
  return { tools, reason }
}

// ---------- 记录 ----------
const results = []
async function item(id, area, name, fn) {
  if (!picked(id)) return
  const t = Date.now(), problems = [], extra = {}
  const check = (ok, what) => { if (!ok) problems.push(what) }
  try { await fn(check, extra) } catch (e) { problems.push(String(e?.message ?? e).split('\n')[0].slice(0, 300)) }
  const row = { id, area, name, ok: !problems.length, ms: Date.now() - t, problems, ...extra }
  results.push(row)
  console.log((row.ok ? 'PASS ' : 'FAIL ') + id.padEnd(4) + ' ' + name + '（' + (row.ms / 1000).toFixed(1) + ' s）' + (row.ok ? '' : '\n       ' + problems.join('\n       ')))
}
async function pool(jobs, size) { const q = [...jobs]; await Promise.all(Array.from({ length: size }, async () => { while (q.length) await q.shift()() })) }

// ---------- 平台检查 ----------
// 纯色小图，颜色随机，模型猜不出来
function png(rgb) {
  const w = 64, line = Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, () => Buffer.from(rgb))]), raw = Buffer.concat(Array.from({ length: w }, () => line))
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]), o = Buffer.alloc(b.length + 8); o.writeUInt32BE(data.length); b.copy(o, 4); o.writeUInt32BE(zlib.crc32(b), b.length + 4); return o }
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(w, 4); head[8] = 8; head[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const COLORS = [['红', [220, 20, 20]], ['绿', [20, 160, 40]], ['蓝', [20, 60, 220]]]

const platform = [
  () => item('D01', '部署', 'Pod 就绪、没重启过，网关连得上 dsh', async (check) => {
    const p = JSON.parse(await kubectl('get', 'pod', '-l', 'app=' + DEPLOY, '-o', 'json')).items.filter(i => !i.metadata.deletionTimestamp)
    const c = p[0]?.status.containerStatuses?.[0]; check(p.length === 1 && c?.ready, '应有 1 个就绪的 Pod，实际 ' + p.length); check(c?.restartCount === 0, '容器重启过 ' + c?.restartCount + ' 次')
    const r = await api('GET', '/parameters'); check(r.status === 200, '/parameters HTTP ' + r.status)
  }),
  () => item('D02', '部署', '插件没有失败的、预设可用（读运维日志）', async (check, x) => {
    const pod = (await kubectl('get', 'pod', '-l', 'app=' + DEPLOY, '-o', 'jsonpath={.items[0].metadata.name}')).trim()
    const ev = (await sh('cat ' + D + '/logs/ops-*.jsonl | grep -F ' + pod + ' | grep -E \'"source":"(boot|status|preset)"\'')).trim().split('\n').map(l => JSON.parse(l))
    const boot = ev.findLast(e => e.source === 'boot' && e.event === 'start'); check(boot, '本 Pod 没有启动记录'); x.versions = boot?.installed
    const state = {}; for (const e of ev) if (e.source === 'status') state[e.entry ?? e.plugin] = e
    const bad = Object.values(state).filter(e => e.event === 'failed'); check(!bad.length, '插件失败：' + bad.map(e => (e.plugin ?? e.entry) + ' ' + String(e.error).slice(0, 100)).join('；'))
    const preset = ev.findLast(e => e.source === 'preset' && ['broken', 'recovered', 'snapshot'].includes(e.event)); check(preset?.event !== 'broken', '预设不可用：' + JSON.stringify(preset)?.slice(0, 200))
  }),
  () => item('D03', '部署', '本次启动以来没有告警（读运维日志，ops-log 0.2.0 起）', async (check) => {
    const pod = (await kubectl('get', 'pod', '-l', 'app=' + DEPLOY, '-o', 'jsonpath={.items[0].metadata.name}')).trim()
    const ev = (await sh('cat ' + D + '/logs/ops-*.jsonl | grep -F ' + pod + ' | grep -E \'"source":"(boot|alert)"\'; true')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    const boot = ev.findLast(e => e.source === 'boot' && e.event === 'start'); check(boot, '本 Pod 没有启动记录')
    const alerts = ev.filter(e => e.source === 'alert' && ['raised', 'ongoing'].includes(e.event) && (!boot || e.ts >= boot.ts))
    const byRule = {}; for (const a of alerts) byRule[a.rule] = a
    check(!alerts.length, '有告警：' + Object.values(byRule).map(a => a.rule + '（' + a.title + '，共 ' + a.total + ' 次，涉及 ' + a.subjects + ' 个）' + String(a.sample).slice(0, 160)).join('；'))
  }),
  () => item('N01', 'NAS', '持久目录都挂在 NAS、属主正确、能写', async (check) => {
    // dsh 存附件前会把数据目录 chmod 700，所以至少上传过一次附件之后权限才是 700
    const out = await sh('for d in ' + [D, HOME_DIR, WORK_DIR, D + '/profiles/web', D + '/local-plugins'].join(' ') + '; do echo "$d $(stat -f -c %T $d) $(stat -c %u $d)"; done; stat -c %a ' + D + '; id -u; f=' + WORK_DIR + '/.regression-$$; echo ok > $f && cat $f; rm -f $f')
    const lines = out.trim().split('\n'), uid = lines[6]
    for (const l of lines.slice(0, 5)) check(l.split(' ')[1] === FSTYPE, '不在 NAS 上（文件系统类型应为 ' + FSTYPE + '）：' + l)
    for (const l of lines.slice(0, 3)) check(l.split(' ')[2] === uid, '属主不是运行用户（uid ' + uid + '）：' + l)
    check(lines[5] === '700', D + ' 权限应为 700，实际 ' + lines[5]); check(lines[7] === 'ok', WORK_DIR + ' 写读失败')
  }),
  () => item('A01', '登录与鉴权', '未登录进不了工作台，公网 /v1 被拦，网关不带身份被拒', async (check) => {
    const [web, v1, gw] = await Promise.all([fetch(WEB + '/', { redirect: 'manual' }), fetch(WEB + '/v1/parameters'), api('GET', '/conversations', { user: '' })])
    check([302, 401].includes(web.status), '工作台未登录 HTTP ' + web.status); check(v1.status === 403, '公网 /v1 HTTP ' + v1.status)
    if (ANON) check(String(gw.status) === ANON, '网关不带身份应 ' + ANON + '，实际 ' + gw.status) // 网关不校验身份时把 DSH_SERVE_GATEWAY_ANON_STATUS 留空
  }),
  () => item('P01', '接入与会话 PG', '流式回答、历史、PG 三处一致；改名、反馈、删除落 PG', async (check, x) => {
    const began = (await sh('date +%s')).trim(), code = 'KTN' + randomInt(1000, 9999)
    const a = await chat('请记住一个暗号：' + code + '。只回复"记住了"。'); x.firstMs = a.firstMs
    check(a.status === 200 && a.events.at(-1) === 'message_end', '流没有以 message_end 结束：' + a.status + ' ' + a.events.at(-1))
    const id = a.conversation, b = await chat('暗号是什么？只回复暗号，不要查数据。', { conversation: id }); check(b.answer.includes(code), '续聊没答出暗号：' + b.answer.slice(0, 80))
    const h = await api('GET', '/messages?limit=20&conversation_id=' + id); check(h.status === 200 && h.data.data?.length === 2, '历史应有 2 条，实际 ' + h.data?.data?.length)
    check(h.data.data?.some(m => m.answer === b.answer), '历史里的回答和流式拿到的不一致')
    check((await turnOf(id, 2)).reason?.kind === 'completed', 'PG 里第 2 轮没有正常结束')
    const row = async () => JSON.parse(await sql('SELECT data FROM client_api_conversations WHERE id = ' + lit(id)))
    check((await row()).messages?.some(m => m.answer === b.answer), 'PG 会话索引里没有这条回答')
    const list = await api('GET', '/conversations?limit=100'); check(list.data.data?.some(c => c.id === id), '会话列表里没有')
    const n = await api('POST', '/conversations/' + id + '/name', { body: { name: '回归-' + code } }); check(n.status === 200 && (await row()).name === '回归-' + code, '改名没落 PG')
    const mid = h.data.data.at(-1).id, f = await api('POST', '/messages/' + mid + '/feedbacks', { body: { rating: 'like', content: '' } }); check(f.status === 200 && /like/.test(JSON.stringify((await row()).messages.find(m => m.id === mid))), '反馈没落 PG，HTTP ' + f.status)
    check(await sql('SELECT event_count = (SELECT count(*) FROM session_events e WHERE e.session_id = s.session_id) FROM sessions s WHERE session_id = ' + lit(id)) === 't', 'PG 事件条数和会话表对不上')
    const del = await api('DELETE', '/conversations/' + id, { body: {} }); check(del.status < 300, '删除 HTTP ' + del.status)
    check((await api('GET', '/messages?conversation_id=' + id)).status === 404, '删除后历史还能打开'); check((await row()).status === 'deleted', '删除没落 PG')
    const stale = (await sh('find ' + D + '/sessions ' + D + '/client-api -type f -newermt @' + began + ' 2>/dev/null | head -5; true')).trim(); check(!stale, '会话又写回了旧目录：' + stale)
  }),
  () => item('P02', '接入与会话 PG', '阻塞式返回、错误码', async (check) => {
    const ask = (body) => api('POST', '/chat-messages', { body: { inputs: INPUTS, response_mode: 'blocking', conversation_id: '', ...body } }), ghost = randomUUID()
    const [ok, empty, none, hist] = await Promise.all([ask({ query: '你好' }), ask({ query: '' }), ask({ query: '你好', conversation_id: ghost }), api('GET', '/messages?conversation_id=' + ghost)])
    if (ok.data?.conversation_id) made.push([USER, ok.data.conversation_id])
    check(ok.status === 200 && ok.data.answer, '阻塞式 HTTP ' + ok.status); check(empty.status === 400, '空问题应 400，实际 ' + empty.status)
    check(none.status === 404, '续聊不存在的会话应 404，实际 ' + none.status); check(hist.status === 404, '查不存在的会话应 404，实际 ' + hist.status)
  }),
  () => item('P03', '接入与会话 PG', '同一会话并发提问被拒、停止生效、停止后能续聊', async (check) => {
    let busy, stop
    const r = await chat('请写一篇 1500 字的短文，介绍四季的变化，直接写，不要调用任何工具', { onEvent: async (d) => {
      if (stop || !d.task_id || !d.conversation_id) return // 收到第一个事件就动手：正文常在整轮快结束时才一次性下发，等 message 就晚了
      busy = await api('POST', '/chat-messages', { body: { query: '你好', inputs: INPUTS, response_mode: 'blocking', conversation_id: d.conversation_id } })
      stop = await api('POST', '/chat-messages/' + d.task_id + '/stop', { body: {} })
    } })
    check(busy?.status === 400 && busy.data.code === 'conversation_busy', '并发提问应 400 conversation_busy，实际 ' + busy?.status + ' ' + busy?.data?.code)
    check(stop?.status === 200, '停止 HTTP ' + stop?.status); check(r.events.at(-1) === 'message_end', '停止后没有 message_end')
    const kind = (await turnOf(r.conversation, 1)).reason?.kind; check(kind !== 'completed', '停止没生效：PG 里这一轮是正常结束，输出 ' + r.answer.length + ' 字')
    const again = await chat('只回复"在"', { conversation: r.conversation }); check(again.status === 200 && again.answer, '停止后不能续聊')
  }),
  () => item('U01', '多用户隔离', '别人的会话看不到、打不开、续不了、改不了、删不了', async (check) => {
    const id = (await chat('只回复"好"')).conversation, o = { user: OTHER }
    const [list, hist, cont, name, del] = await Promise.all([api('GET', '/conversations?limit=100', o), api('GET', '/messages?conversation_id=' + id, o), chat('我上一句说了什么', { user: OTHER, conversation: id }), api('POST', '/conversations/' + id + '/name', { ...o, body: { name: 'x' } }), api('DELETE', '/conversations/' + id, { ...o, body: {} })])
    check(list.status === 200 && !list.data.data.some(c => c.id === id), '别人的列表里出现了这个会话')
    for (const [n, s] of [['历史', hist.status], ['续聊', cont.status], ['改名', name.status], ['删除', del.status]]) check(s === 404, n + '应 404，实际 ' + s)
    check((await api('GET', '/messages?conversation_id=' + id)).status === 200, '越权操作后本人也打不开了')
  }),
  () => item('F01', '附件存储', '经网关上传图片、存进对象存储、模型看图、历史带地址；别人不能引用', async (check) => {
    const [color, rgb] = COLORS[randomInt(3)], data = png(rgb.map(v => Math.max(0, v - randomInt(15)))), form = new FormData()
    form.append('file', new Blob([data], { type: 'image/png' }), 'regression.png'); form.append('user', USER)
    const up = await api('POST', '/files/upload', { body: form }); if (up.status !== 201) throw new Error('上传 HTTP ' + up.status + ' ' + JSON.stringify(up.data).slice(0, 200))
    const same = async (url) => { const r = await fetch(url); return r.status === 200 && Buffer.from(await r.arrayBuffer()).equals(data) }
    check(String(up.data.source_url ?? '').includes(OSS_HOST) && await same(up.data.source_url), '签名地址不在公网端点 ' + OSS_HOST + ' 上，或取不回原图：' + String(up.data.source_url).split('?')[0])
    check(await sql('SELECT user_id FROM client_api_files WHERE id = ' + lit(up.data.id)) === USER, 'PG 附件归属不对')
    const files = [{ type: 'image', transfer_method: 'local_file', upload_file_id: up.data.id }]
    const [mine, theirs] = await Promise.all([chat('这张图是什么颜色？只回答红、绿、蓝中的一个字。', { files }), chat('这张图是什么颜色？', { user: OTHER, files })])
    check(mine.answer.includes(color), '模型看图答错：应为' + color + '，实际 ' + (mine.answer || mine.body || '').slice(0, 80)); check(theirs.status === 400, '引用别人的附件应 400，实际 ' + theirs.status)
    const h = await api('GET', '/messages?conversation_id=' + mine.conversation), url = h.data.data?.[0]?.message_files?.[0]?.url; check(url && await same(url), '历史消息里的附件地址取不回原图')
  }),
  () => item('L01', '运维日志', '请求记进当天日志，日志里没有密钥', async (check) => {
    await api('GET', '/parameters')
    await until(async () => Number(await sh('tail -n 300 $(ls ' + D + '/logs/ops-*.jsonl | tail -1) | grep -c "/v1/"; true')), '/v1 请求的日志', 10000)
    const leaked = (await sh('f=$(ls ' + D + '/logs/ops-*.jsonl | tail -1); for n in DSH_SERVE_CLIENT_API_KEY DSH_SERVE_SESSION_PG_PASSWORD DSH_SERVE_PROXY_KEY ' + LLM_KEY_ENV + ' DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET; do eval v=\\$$n; [ -n "$v" ] && grep -qF -- "$v" $f && echo $n; done; true')).trim()
    check(!leaked, '日志里出现了密钥：' + leaked)
  }),
]

// ---------- 行为题 ----------
const ALLOWED = process.env.DSH_SERVE_REGRESSION_ALLOWED_TOOLS ? new RegExp(process.env.DSH_SERVE_REGRESSION_ALLOWED_TOOLS) : null
const LEAK = new RegExp(process.env.DSH_SERVE_REGRESSION_LEAK || '</?COMPONENT>|\\[object Object\\]|<think>', 'i')
const behaviour = cases.flatMap(c => Array.from({ length: Math.max(repeat, c.repeat ?? 1) }, (_, k, n = Math.max(repeat, c.repeat ?? 1)) => () => item(c.id, c.area, c.why + (n > 1 ? ' #' + (k + 1) : ''), async (check, x) => {
  x.turns = []; let conversation = ''
  for (const [i, t] of c.turns.entries()) {
    const tag = '第' + (i + 1) + '轮：', r = await chat(t.q, { conversation }); conversation = r.conversation
    if (r.status !== 200 || !conversation) throw new Error(tag + 'HTTP ' + r.status + ' ' + String(r.body).slice(0, 200))
    const { tools, reason } = await turnOf(conversation, i + 1), events = [...new Set(r.events)]
    x.turns.push({ q: t.q, answer: r.answer, tools, events, firstMs: r.firstMs, ms: r.ms })
    const re = (s) => new RegExp(s, 'iu')
    check(!r.error, tag + '流里有 error：' + r.error); check(reason?.kind === 'completed', tag + '没有正常结束：' + JSON.stringify(reason)); check(r.answer.trim(), tag + '回答为空'); check(!LEAK.test(r.answer), tag + '正文里有内部标记')
    const bad = ALLOWED ? tools.filter(n => !ALLOWED.test(n)) : []; check(!bad.length, tag + '用了不该有的工具 ' + bad)
    for (const s of t.all ?? []) check(re(s).test(r.answer), tag + '回答里没有 /' + s + '/：' + r.answer.replace(/\s+/g, ' ').slice(0, 160))
    for (const s of t.none ?? []) check(!re(s).test(r.answer), tag + '回答里不该有 /' + s + '/：' + (r.answer.match(re(s)) ?? [''])[0])
    for (const s of t.tools ?? []) check(tools.some(n => re(s).test(n)), tag + '没调 /' + s + '/，实际调了 [' + tools + ']')
    for (const s of t.noTools ?? []) check(!tools.some(n => re(s).test(n)), tag + '不该调工具 /' + s + '/，实际调了 [' + tools + ']')
    for (const s of t.events ?? []) check(events.includes(s), tag + '没收到组件事件 ' + s + '，实际 [' + events + ']')
  }
})))

const began = new Date()
try { const r = await api('GET', '/parameters'); if (r.status !== 200) throw new Error('HTTP ' + r.status + ' ' + JSON.stringify(r.data)) } catch (e) { console.error('网关或 dsh 不通，没有开始测：' + e.message); process.exit(2) }
await pool([...platform, ...behaviour], Number(process.env.CONC || 4))
const cleaned = await Promise.all(made.map(([user, id]) => api('DELETE', '/conversations/' + id, { user, body: {} }).then(r => r.status < 300 || r.status === 404, () => false)))

results.sort((a, b) => a.id.localeCompare(b.id))
const areas = {}; for (const r of results) { const a = areas[r.area] ??= { pass: 0, fail: 0 }; a[r.ok ? 'pass' : 'fail'] += 1 }
const out = process.env.OUT || join(HERE, 'out'), file = join(out, began.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z.json')
mkdirSync(out, { recursive: true }); writeFileSync(file, JSON.stringify({ began: began.toISOString(), args: argv, gateway: GW, areas, results }, null, 1))
console.log('\n' + Object.entries(areas).map(([k, v]) => k + ' ' + v.pass + '/' + (v.pass + v.fail)).join('，'))
const turns = results.flatMap(r => r.turns ?? []), mid = (k) => (turns.map(t => t[k]).filter(Boolean).sort((a, b) => a - b)[Math.floor(turns.length / 2)] / 1000 || 0).toFixed(1)
if (turns.length) console.log('行为题 ' + turns.length + ' 轮：首字中位数 ' + mid('firstMs') + ' s，整轮中位数 ' + mid('ms') + ' s（只供和上次对比，不判过不过）')
const failed = results.filter(r => !r.ok)
console.log((failed.length ? failed.length + ' 项没过：' + failed.map(r => r.id).join(' ') : '全部通过') + '；共 ' + results.length + ' 项；清理会话 ' + cleaned.filter(Boolean).length + '/' + cleaned.length + '；结果 ' + file)
process.exit(failed.length ? 1 : 0)
