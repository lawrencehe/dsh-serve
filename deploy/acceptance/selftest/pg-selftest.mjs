// 会话库自测题：证明会话真的写进 PG、也真的从 PG 读，而不是磁盘或内存。会调真实模型（约 8 问）。
// 在 dsh 容器里跑，用容器自己的环境变量连库和接口，主机上不需要 psql、node。用同目录的 pg-selftest.sh 一条命令跑完，单主机和 K8S 都行。
//   PHASE=before：建会话、查库、改库（不重启）；最后一行 STATE <base64> 交给后面的阶段
//   PHASE=busy  ：最近 5 分钟有别人的会话在写就退出码 3
//   PHASE=after ：dsh 重启之后跑，STATE 从环境变量传入
//   PHASE=clean ：只清理（不重启的跑法用）
// 只改自己新建的会话。结束时从会话列表删掉它们；聊天内容行没有删除接口，留在库里（账号以 DSH-TEST- 开头）。
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'

const E = process.env, PHASE = E.PHASE || 'before'
if (!E.DSH_SERVE_SESSION_PG_HOST) { console.log('FAIL  没有设 DSH_SERVE_SESSION_PG_HOST：现在会话存的是文件，不是 PG'); process.exit(1) }
const USER = 'DSH-TEST-PG-01', OTHER = 'DSH-TEST-PG-02'
const BASE = 'http://' + (E.POD_IP || hostname()) + ':' + (E.DSH_PORT || 3080) + '/v1'
const { Client } = createRequire(E.DSH_HOME + '/profiles/web/package.json')('pg')
const db = new Client({ host: E.DSH_SERVE_SESSION_PG_HOST, port: Number(E.DSH_SERVE_SESSION_PG_PORT || 5432), user: E.DSH_SERVE_SESSION_PG_USER,
  database: E.DSH_SERVE_SESSION_PG_DATABASE || 'dsh_serve', password: E.DSH_SERVE_SESSION_PG_PASSWORD, application_name: 'dsh-pg-selftest', statement_timeout: 30000 })
const sql = async (q, a = []) => (await db.query(q, a)).rows
const one = async (q, a) => Object.values((await sql(q, a))[0] ?? {})[0]
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const until = async (fn, n = 20) => { for (let i = 0; i < n; i += 1) { if (await fn()) return true; await sleep(500) } return false }

let failed = 0
const made_ = [] // before 阶段建的会话，中途失败时要删
const check = (id, ok, name, detail = '') => { if (!ok) failed += 1; console.log((ok ? 'PASS  ' : 'FAIL  ') + id + ' ' + name + (detail === '' ? '' : '  —— ' + String(detail).replace(/\s+/g, ' ').slice(0, 160))) }
const info = (s) => console.log('INFO  ' + s)

const H = (user) => ({ 'content-type': 'application/json', authorization: 'Bearer ' + E.DSH_SERVE_CLIENT_API_KEY, 'x-user-id': user })
async function ask(query, conversation = '') {
  const r = await fetch(BASE + '/chat-messages', { method: 'POST', headers: H(USER), signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ query, user: USER, conversation_id: conversation, response_mode: 'streaming', inputs: {} }) })
  const out = { status: r.status, id: conversation, answer: '', error: '' }, text = await r.text()
  if (r.status !== 200) out.error = text
  for (const l of text.split('\n')) {
    if (!l.startsWith('data:')) continue
    let d; try { d = JSON.parse(l.slice(5)) } catch { continue }
    if (d.conversation_id) out.id = d.conversation_id
    if (d.event === 'message') out.answer += d.answer ?? ''
    if (d.event === 'error') out.error = JSON.stringify(d)
  }
  return out
}
const list = async (user = USER) => { const r = await fetch(BASE + '/conversations?user=' + user + '&limit=100', { headers: H(user) }); if (r.status !== 200) throw new Error('会话列表 HTTP ' + r.status); return (await r.json()).data ?? [] }
const listed = async (user) => (await list(user)).map(c => c.id)
const history = async (id, user = USER) => { const r = await fetch(BASE + '/messages?user=' + user + '&conversation_id=' + id + '&limit=50', { headers: H(user) }); return { status: r.status, text: await r.text() } }
const remove = async (id) => (await fetch(BASE + '/conversations/' + id, { method: 'DELETE', headers: H(USER), body: JSON.stringify({ user: USER }) })).status

// 暗号带字母前缀，替换时不会碰到时间戳、id 里的数字
const used = new Set()
const code = () => { for (;;) { const c = 'KTN' + (1000 + Math.floor(Math.random() * 9000)); if (!used.has(c)) { used.add(c); return c } } }
const codes = (s) => [...new Set(String(s).match(/KTN\d{4}/g) ?? [])].join(',') || '无'
const remember = (c) => '请记住一个暗号：' + c + '。只回复"记住了"。'
const RECALL = '我让你记住的暗号是什么？只回复暗号，不要查任何数据。'
// 把一个会话在某张表里的暗号换掉，返回改了几行
const EVENTS = (id, from, to) => db.query("UPDATE session_events SET data = replace(data, $2, $3) WHERE session_id = $1 AND data LIKE '%' || $2 || '%'", [id, from, to]).then(r => r.rowCount)
const INDEX = (id, from, to) => db.query("UPDATE client_api_conversations SET data = replace(data, $2, $3), rev = nextval('client_api_rev') WHERE id = $1 AND data LIKE '%' || $2 || '%'", [id, from, to]).then(r => r.rowCount)

async function clean(s) {
  const codes_ = []
  for (const id of [s.A, s.B, s.C, s.F]) codes_.push(await remove(id))
  // 这两个从没被 dsh 打开过，可以整行删掉
  await db.query('DELETE FROM client_api_conversations WHERE id = ANY($1)', [[s.SOFT, s.HARD]])
  await db.query('DELETE FROM sessions WHERE session_id = ANY($1)', [[s.SOFT, s.HARD]])
  const n = Number(await one("SELECT count(*) FROM client_api_conversations WHERE id = ANY($1) AND status = 'deleted'", [[s.A, s.B, s.C, s.F]]))
  check('P11', n === 4, '接口删除会话：PG 里 4 行都标成已删除', 'HTTP ' + codes_.join('/') + '，' + n + ' 行')
}

async function before() {
  const [v] = await sql('SELECT version() v, current_database() d, current_user u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) s')
  info('库 ' + v.d + '，账号 ' + v.u + '，' + v.v.split(' on ')[0])
  if (v.s) info('提醒：这个账号是超级用户，建议换成只管这个库的专用账号')
  const tables = Number(await one("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('sessions','session_events','client_api_conversations','client_api_files')"))
  check('P01', tables === 4, '4 张表都在', tables)
  if (tables !== 4) throw new Error('连的不是 dsh 在用的会话库，或插件没建好表，后面的题不跑了')
  const conns = await sql("SELECT application_name a FROM pg_stat_activity WHERE datname = current_database() AND application_name IN ('dsh-session-postgres','dsh-client-api')")
  info('dsh 到这个库的连接：' + (conns.map(c => c.a).join('、') || '当前没有（空闲会断开）'))

  const s = { A0: code(), A1: code(), A2: code(), B0: code(), C0: code(), C1: code(), C2: code(), F0: code() }
  const [a, b, c] = await Promise.all([s.A0, s.B0, s.C0].map(x => ask(remember(x))))
  check('P02', [a, b, c].every(x => x.status === 200 && x.id && x.answer && !x.error), '新建 3 个会话，模型都有回答', [a, b, c].map(x => x.answer || x.error).join(' | '))
  made_.push(...[a, b, c].map(x => x.id).filter(Boolean))
  if (![a, b, c].every(x => x.id && !x.error)) throw new Error('建会话失败，后面的题不跑了')
  Object.assign(s, { A: a.id, B: b.id, C: c.id })
  const row = (id) => sql('SELECT s.workspace w, s.event_count n, (SELECT count(*)::int FROM session_events e WHERE e.session_id = s.session_id) e, (SELECT max(seq) FROM session_events e WHERE e.session_id = s.session_id) m FROM sessions s WHERE s.session_id = $1', [id]).then(r => r[0])
  let r
  const ok = await until(async () => { r = await row(s.B); return r && r.n > 0 && r.n === r.e && r.m === r.e - 1 })
  check('P03', ok && String(r?.w).endsWith('/' + USER), 'PG 会话表有这个会话：归属对、条数和内容表一致、序号连续', JSON.stringify(r))
  const hits = Number(await one("SELECT count(DISTINCT session_id) FROM session_events WHERE (session_id, true) IN (($1, data LIKE '%' || $2 || '%'), ($3, data LIKE '%' || $4 || '%'))", [s.A, s.A0, s.B, s.B0]))
  check('P04', hits === 2, 'PG 内容表里有刚才说的暗号', hits + ' 个会话')
  const [ix] = await sql('SELECT user_id u, status t, data d FROM client_api_conversations WHERE id = $1', [s.B])
  check('P05', ix?.u === USER && ix.t === 'normal' && codes(ix.d) === s.B0, 'PG 会话列表表有这个会话：用户、状态、内容都对', [ix?.u, ix?.t, codes(ix?.d)].join(' '))
  const n0 = r?.e ?? 0, more = await ask(RECALL, s.B)
  check('P06', codes(more.answer) === s.B0 && await until(async () => (await row(s.B)).e > n0), '续聊：答出暗号，PG 里条数跟着增加', more.answer.trim() + '，' + n0 + ' → ' + (await row(s.B)).e)
  const oh = await history(s.B, OTHER)
  check('P07', !(await listed(OTHER)).includes(s.B) && oh.status === 404, '别的用户看不到、打不开这个会话', 'HTTP ' + oh.status)

  // 改库，不重启
  const ci = await INDEX(s.C, s.C0, s.C1), hc = await history(s.C), nc = (await list()).find(x => x.id === s.C)?.name
  check('P08', ci === 1 && codes(hc.text) === s.C1 && !String(nc).includes(s.C0), '改 PG 会话列表表：不重启，标题和历史消息立即跟着变', s.C0 + ' → ' + codes(hc.text) + '，标题「' + nc + '」')
  const ce = await EVENTS(s.C, s.C0, s.C2), qc = await ask(RECALL, s.C)
  info('改 PG 内容表（' + ce + ' 行）后不重启就问：模型答 ' + codes(qc.answer) + '（' + (codes(qc.answer) === s.C0 ? '原值：会话还在 dsh 内存里，正常' : codes(qc.answer) === s.C2 ? '新值：会话已从内存释放，重新读了 PG' : '两个都不是') + '）；重启后的见 R04')

  // 照 B 抄三个会话进 PG，换新 id 和新暗号：没经过 dsh，磁盘和内存里不可能有
  Object.assign(s, { F: randomUUID(), SOFT: randomUUID(), HARD: randomUUID() })
  for (const id of [s.F, s.SOFT, s.HARD]) {
    const p = [s.B, id, s.B0, s.F0], swap = (col) => 'replace(replace(' + col + ', $1, $2), $3, $4)'
    await db.query('BEGIN')
    await db.query('INSERT INTO sessions (session_id, workspace, header, format_version, inherited_event_count, event_count, incarnation, created_at, updated_at) SELECT $2, workspace, ' + swap('header') + ', format_version, inherited_event_count, event_count, gen_random_uuid(), created_at, updated_at FROM sessions WHERE session_id = $1', p)
    await db.query('INSERT INTO session_events (session_id, seq, data) SELECT $2, seq, ' + swap('data') + ' FROM session_events WHERE session_id = $1', p)
    await db.query("INSERT INTO client_api_conversations (id, user_id, status, data, rev, created_at, updated_at) SELECT $2, user_id, status, " + swap('data') + ", nextval('client_api_rev'), created_at, updated_at FROM client_api_conversations WHERE id = $1", p)
    await db.query('COMMIT')
  }
  const made = await listed(), hf = await history(s.F), qf = await ask(RECALL, s.F)
  check('P09', [s.F, s.SOFT, s.HARD].every(x => made.includes(x)) && codes(hf.text) === s.F0 && codes(qf.answer) === s.F0, '直接在 PG 里造的会话：列表立即出现、能打开、能续聊并答出造的暗号', codes(hf.text) + ' / ' + qf.answer.trim())
  const soft = await db.query("UPDATE client_api_conversations SET status = 'deleted', data = jsonb_set(data::jsonb, '{status}', '\"deleted\"')::text, rev = nextval('client_api_rev') WHERE id = $1", [s.SOFT])
  check('P10', soft.rowCount === 1 && !(await listed()).includes(s.SOFT), '在 PG 里标记删除：不重启，列表里立即消失')
  await db.query('DELETE FROM client_api_conversations WHERE id = $1', [s.HARD]); await db.query('DELETE FROM sessions WHERE session_id = $1', [s.HARD])
  console.log('STATE ' + Buffer.from(JSON.stringify(s)).toString('base64'))
}

async function after(s) {
  await until(async () => (await history(s.B).catch(() => ({}))).status === 200, 60)
  const ids = await listed()
  check('R01', [s.A, s.B, s.C, s.F].every(x => ids.includes(x)), '重启后：会话都还在（包括直接在 PG 里造的）')
  check('R02', !ids.includes(s.SOFT) && !ids.includes(s.HARD), '重启后：标记删除的、整行删掉的都不出现')
  // A 重启后还没人打开过，这时改 PG，模型只能从 PG 读到新值
  const n = [await EVENTS(s.A, s.A0, s.A1), await INDEX(s.A, s.A0, s.A2)]
  const ha = await history(s.A), hb = await history(s.B)
  check('R03', n[0] > 0 && n[1] === 1 && codes(ha.text) === s.A2 && codes(hb.text) === s.B0, '历史消息：改过的返回 PG 新值，没改的（对照）是原值', s.A0 + ' → ' + codes(ha.text) + '；对照 ' + codes(hb.text))
  const [qa, qb, qc] = [await ask(RECALL, s.A), await ask(RECALL, s.B), await history(s.C)]
  check('R04', codes(qa.answer) === s.A1, '模型：改过的会话答出 PG 内容表里的新值', s.A0 + ' → ' + (qa.answer.trim() || qa.error))
  check('R05', codes(qb.answer) === s.B0, '模型：没改的会话（对照）仍答原值', qb.answer.trim() || qb.error)
  check('R06', codes(qc.text).includes(s.C1), '重启前改过列表表的会话，重启后仍是改后的值', codes(qc.text))
  const bad = Number(await one('SELECT count(*) FROM sessions s LEFT JOIN (SELECT session_id, count(*) n, max(seq) hi FROM session_events GROUP BY 1) e USING (session_id) WHERE s.event_count <> coalesce(e.n, 0) OR (e.n > 0 AND e.hi <> e.n - 1)'))
  check('R07', bad === 0, '全库：每个会话的条数和序号都连续', bad + ' 个不对')
  await clean(s)
}

try {
  await db.connect()
  const s = E.STATE ? JSON.parse(Buffer.from(E.STATE, 'base64').toString()) : undefined
  if (PHASE === 'before') await before()
  else if (PHASE === 'busy') {
    const n = Number(await one("SELECT count(*) FROM sessions WHERE updated_at > now() - interval '5 minutes' AND coalesce(workspace, '') NOT LIKE '%/' || $1", [USER]))
    if (n) { console.log('最近 5 分钟有 ' + n + ' 个别人的会话在写'); await db.end(); process.exit(3) }
  } else if (PHASE === 'after') await after(s)
  else if (PHASE === 'clean') await clean(s)
  else throw new Error('不认识的 PHASE：' + PHASE)
} catch (error) {
  check('X00', false, '脚本跑完', error?.message ?? error)
  if (PHASE === 'before') for (const id of made_) await remove(id).catch(() => {})
}
await db.end().catch(() => {})
process.exit(failed ? 1 : 0)
