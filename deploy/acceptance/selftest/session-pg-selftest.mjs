#!/usr/bin/env node
// 会话存 PG 的线上自测：证明 dsh 的聊天内容和会话列表是从 PG 读的，不是从磁盘或内存读的。全过退出码 0。
//   node deploy/acceptance/selftest/session-pg-selftest.mjs --restart
// 在运维机上跑，要 kubectl、psql，读环境文件和密钥文件（库口令）。会调真实模型。
// 会重启一次 dsh 容器（工作台和接口中断约 1 分钟），所以必须带 --restart；最近 5 分钟有别人在对话就不重启、直接退出。
// 什么时候跑：升级 dsh、升级 session-postgres / client-api、改部署清单的 DSH_SERVE_SESSION_PG_* 之后。
// 做法：新建两个会话，各记一个暗号 → 重启清空内存 → 扫磁盘 → 把 A 会话在 PG 里的暗号改掉（聊天内容表、会话列表表改成不同的值）
//       → 再问 A、B：A 答出改后的值、B（不改，对照）答出原值，才说明读的是 PG。
// 另外直接在 PG 里造三个从没聊过的会话，从业务网关看：造的能列出、能打开、能续聊；标记删除立即消失；直接删行重启后消失。
// 只改自己新建的测试会话；结束时从会话列表删掉它们（聊天内容行没有删除接口，留在库里）。
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { loadEnv, need, json, gatewayHeaders } from '../lib/env.mjs'

if (!process.argv.includes('--restart')) { console.error('会重启 dsh 容器，确认后带 --restart 再跑'); process.exit(2) }
loadEnv()
const [NS, DEPLOY, GW, USER_A, USER_B, PG_HOST, PG_PORT, PG_USER, PG_DB, PG_PASSWORD, D, HOME_DIR, WORK_DIR] = need('DSH_SERVE_NAMESPACE', 'DSH_SERVE_DEPLOY', 'DSH_SERVE_GATEWAY_URL',
  'DSH_SERVE_TEST_USER_A', 'DSH_SERVE_TEST_USER_B', 'DSH_SERVE_TEST_PG_HOST', 'DSH_SERVE_SESSION_PG_PORT', 'DSH_SERVE_SESSION_PG_USER', 'DSH_SERVE_SESSION_PG_DATABASE',
  'DSH_SERVE_SESSION_PG_PASSWORD', 'DSH_SERVE_DSH_HOME', 'DSH_SERVE_USER_HOME', 'DSH_SERVE_WORKSPACE_DIR')
const INPUTS = json('DSH_SERVE_TEST_INPUTS')
const run = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['pipe', 'pipe', 'pipe'], ...opt })
const kubectl = (...a) => run('kubectl', ['-n', NS, ...a])
const POD = ['exec', '-i', 'deploy/' + DEPLOY, '-c', 'dsh', '--']
const sh = (s) => kubectl(...POD, 'sh', '-c', s)
const sql = (q) => run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-h', PG_HOST, '-p', PG_PORT, '-U', PG_USER, '-d', PG_DB, '-qAtc', q], { env: { PATH: process.env.PATH, PGPASSWORD: PG_PASSWORD } }).trim()
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const podInfo = () => { const p = JSON.parse(kubectl('get', 'pod', '-l', 'app=' + DEPLOY, '-o', 'json')).items.filter(x => !x.metadata.deletionTimestamp)[0]; return { name: p.metadata.name, image: p.status.containerStatuses[0].imageID.split('@').pop() } }

let failed = 0
const check = (ok, name, detail = '') => { if (!ok) failed += 1; console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === '' ? '' : '  —— ' + detail)) }

// 同一段客户端代码：A 在 dsh 容器里直连 client-api，B 从本机经业务网关。这个函数会原样送进容器里执行，不能引用外面的变量
async function client({ base, headers, user, conversation, query, op, inputs }) {
  const H = { 'content-type': 'application/json', ...headers }
  if (op === 'history') { const r = await fetch(base + '/messages?user=' + user + '&conversation_id=' + conversation + '&limit=50', { headers: H }); return { status: r.status, text: JSON.stringify((await r.json()).data ?? null) } }
  if (op === 'list') { const r = await fetch(base + '/conversations?user=' + user + '&limit=100', { headers: H }); return { status: r.status, ids: ((await r.json()).data ?? []).map(c => c.id) } }
  if (op === 'delete') { const r = await fetch(base + '/conversations/' + conversation, { method: 'DELETE', headers: H, body: JSON.stringify({ user }) }); return { status: r.status } }
  const r = await fetch(base + '/chat-messages', { method: 'POST', headers: H, signal: AbortSignal.timeout(120000), body: JSON.stringify({ query, user, conversation_id: conversation ?? '', response_mode: 'streaming', inputs }) })
  const out = { status: r.status, answer: '', conversation }
  for (const l of (await r.text()).split('\n')) {
    if (!l.startsWith('data:')) continue
    let d; try { d = JSON.parse(l.slice(5)) } catch { continue }
    if (d.conversation_id) out.conversation = d.conversation_id
    if (d.event === 'message') out.answer += d.answer ?? ''
  }
  return out
}
const direct = async (p) => JSON.parse(run('kubectl', ['-n', NS, ...POD, 'node', '--input-type=module', '-'], {
  input: client.toString() + ';const p=' + JSON.stringify({ ...p, user: USER_A, inputs: INPUTS }) + ';p.base="http://"+process.env.POD_IP+":"+process.env.DSH_PORT+"/v1";p.headers={authorization:"Bearer "+process.env.DSH_SERVE_CLIENT_API_KEY};console.log(JSON.stringify(await client(p)))',
}).trim().split('\n').at(-1))
const gateway = (p) => client({ ...p, user: USER_B, inputs: INPUTS, base: GW, headers: gatewayHeaders(USER_B) })

// 暗号带字母前缀，替换时不会碰到时间戳、id 里的数字
const used = new Set()
const code = () => { for (;;) { const c = 'KTN' + (1000 + Math.floor(Math.random() * 9000)); if (!used.has(c)) { used.add(c); return c } } }
const A0 = code(), A_EVENTS = code(), A_INDEX = code(), B0 = code(), F0 = code()
const remember = (c) => '请记住一个暗号：' + c + '。只回复"记住了"。'
const recall = '我让你记住的暗号是什么？只回复暗号，不要查任何数据。'
console.log('暗号：A 原值 ' + A0 + '，聊天内容表改成 ' + A_EVENTS + '，会话列表表改成 ' + A_INDEX + '；B 原值 ' + B0 + '（不改）')

const began = sh('date +%s').trim()
const [a, b] = await Promise.all([direct({ query: remember(A0) }), gateway({ query: remember(B0) })])
for (const x of [a, b]) if (x.status !== 200 || !/^[0-9a-f-]{36}$/.test(x.conversation ?? '')) throw new Error('建会话失败：' + JSON.stringify([a, b]))
const ids = "'" + a.conversation + "','" + b.conversation + "'"
console.log('A ' + a.conversation + '（直连 client-api）；B ' + b.conversation + '（经 网关）')
for (let i = 0; sql("SELECT count(*) FROM sessions WHERE session_id IN (" + ids + ")") !== '2'; i += 1) { if (i > 20) throw new Error('新会话没有写进 PG'); await sleep(500) }
check(sql("SELECT count(DISTINCT session_id) FROM session_events WHERE (session_id='" + a.conversation + "' AND data LIKE '%" + A0 + "%') OR (session_id='" + b.conversation + "' AND data LIKE '%" + B0 + "%')") === '2', '两个新会话的内容写进了 PG')

// 在 PG 里造会话：照 B 抄一份，换新 id 和新暗号。F 用来打开和续聊，SOFT 标记删除，HARD 直接删行。都没经过 dsh，磁盘和内存里不可能有
const codes = (s) => [...new Set(s.match(/KTN\d{4}/g) ?? [])].join(',') || '无'
const F = randomUUID(), SOFT = randomUUID(), HARD = randomUUID()
const listed = async () => { const r = await gateway({ op: 'list' }); if (r.status !== 200) throw new Error('会话列表接口 HTTP ' + r.status); return r.ids }
const known = await listed() // 先让 dsh 把这个用户的列表读进内存，后面的变化才是运行中看到的
check(known.includes(b.conversation) && ![F, SOFT, HARD].some(x => known.includes(x)), '造会话之前：网关侧列表有 B，没有三个假会话')
for (const id of [F, SOFT, HARD]) {
  const swap = (col) => "replace(replace(" + col + ", '" + b.conversation + "', '" + id + "'), '" + B0 + "', '" + F0 + "')"
  const src = " = '" + b.conversation + "'"
  sql('INSERT INTO sessions (session_id, workspace, header, format_version, inherited_event_count, event_count, incarnation, created_at, updated_at) SELECT ' + "'" + id + "', workspace, " + swap('header') + ', format_version, inherited_event_count, event_count, gen_random_uuid(), created_at, updated_at FROM sessions WHERE session_id' + src
    + '; INSERT INTO session_events (session_id, seq, data) SELECT ' + "'" + id + "', seq, " + swap('data') + ' FROM session_events WHERE session_id' + src
    + '; INSERT INTO client_api_conversations (id, user_id, status, data, rev, created_at, updated_at) SELECT ' + "'" + id + "', user_id, status, " + swap('data') + ", nextval('client_api_rev'), created_at, updated_at FROM client_api_conversations WHERE id" + src)
}
const made = await listed()
check([F, SOFT, HARD].every(x => made.includes(x)), '在 PG 里造的会话：不重启，网关侧列表立即出现')
const hf = await gateway({ op: 'history', conversation: F })
check(codes(hf.text) === F0, '造的会话：从 网关侧打开，历史是造的内容', codes(hf.text))
const qf = await gateway({ query: recall, conversation: F })
check(codes(qf.answer) === F0, '造的会话：从 网关侧续聊，模型答出造的暗号 ' + F0, qf.answer.trim().slice(0, 80))

sql("UPDATE client_api_conversations SET status = 'deleted', data = replace(data, '\"status\":\"normal\",\"created_at\"', '\"status\":\"deleted\",\"created_at\"'), rev = nextval('client_api_rev') WHERE id = '" + SOFT + "' AND data LIKE '%\"status\":\"normal\",\"created_at\"%'")
sql("DELETE FROM client_api_conversations WHERE id = '" + HARD + "'; DELETE FROM sessions WHERE session_id = '" + HARD + "'")
const cut = await listed()
check(!cut.includes(SOFT), '在 PG 里标记删除：不重启，网关侧列表立即消失')
console.log('INFO  在 PG 里直接删行：重启前 网关侧列表' + (cut.includes(HARD) ? '仍显示（dsh 内存里还有，只取有更新的行，察觉不到删行）' : '已消失'))

const busy = sql("SELECT count(*) FROM sessions WHERE updated_at > now() - interval '5 minutes' AND coalesce(workspace, '') NOT LIKE '%/users/" + USER_A + "' AND coalesce(workspace, '') NOT LIKE '%/users/" + USER_B + "'")
if (busy !== '0') { console.error('最近 5 分钟有 ' + busy + ' 个别人的会话在写，不重启。等空闲再跑'); process.exit(3) }
const before = podInfo(), t = Date.now()
kubectl('rollout', 'restart', 'deploy/' + DEPLOY)
kubectl('rollout', 'status', 'deploy/' + DEPLOY, '--timeout=300s')
for (let i = 0; ; i += 1) { const ok = await gateway({ op: 'history', conversation: b.conversation }).then(r => r.status === 200, () => false); if (ok) break; if (i > 60) throw new Error('重启后 2 分钟内接口没恢复'); await sleep(2000) }
const after = podInfo()
check(after.name !== before.name, '容器已重建，内存清空', before.name + ' → ' + after.name + '，' + Math.round((Date.now() - t) / 1000) + ' 秒后接口可用；镜像' + (after.image === before.image ? '没变' : '变了'))

const back = await listed()
check(!back.includes(HARD), '在 PG 里直接删行：重启后 网关侧列表消失')
const hh = await gateway({ op: 'history', conversation: HARD })
check(codes(hh.text ?? '') === '无', '直接删行的会话：重启后打不开历史', 'HTTP ' + hh.status)
check(back.includes(F) && !back.includes(SOFT), '重启后：造的会话还在，标记删除的仍不显示')

// 提问之前扫盘：关停时的落盘也算进来
const fresh = sh('find ' + D + '/sessions ' + D + '/client-api -type f -newermt @' + began + ' | head -20').trim()
check(fresh === '', '旧会话目录 sessions/、client-api/ 没有新写入', fresh)
const named = sh("find / -xdev \\( -name '*" + a.conversation + "*' -o -name '*" + b.conversation + "*' \\) 2>/dev/null; find " + D + ' ' + HOME_DIR + ' ' + WORK_DIR + ' ' + "\\( -name '*" + a.conversation + "*' -o -name '*" + b.conversation + "*' \\) 2>/dev/null; true").trim().split('\n').filter(Boolean)
const holding = sh("grep -rlE '" + A0 + '|' + B0 + "' " + D + ' ' + HOME_DIR + ' ' + WORK_DIR + ' /tmp --exclude-dir=node_modules --exclude-dir=.pnpm-store 2>/dev/null; true').trim().split('\n').filter(Boolean)
const onDisk = [...new Set([...named, ...holding])]
const other = onDisk.filter(f => !f.startsWith(D + '/storages/session_projcache/'))
check(other.length === 0, '除投影缓存外，磁盘上没有新会话的文件或暗号', other.join(' '))
console.log('INFO  磁盘上含新会话的文件：' + (onDisk.join(' ') || '无') + '；其中含原暗号的：' + (holding.join(' ') || '无'))

const tampered = [['session_events', 'session_id', A_EVENTS], ['client_api_conversations', 'id', A_INDEX]].map(([table, key, to]) =>
  Number(sql('WITH u AS (UPDATE ' + table + " SET data = replace(data, '" + A0 + "', '" + to + "') WHERE " + key + " = '" + a.conversation + "' AND data LIKE '%" + A0 + "%' RETURNING 1) SELECT count(*) FROM u")))
if (tampered.some(n => n < 1)) throw new Error('改 PG 没有命中：' + tampered)
console.log('INFO  已改 PG：聊天内容 ' + tampered[0] + ' 行，会话列表 ' + tampered[1] + ' 行')

const [ha, hb] = await Promise.all([direct({ op: 'history', conversation: a.conversation }), gateway({ op: 'history', conversation: b.conversation })])
check(codes(ha.text) === A_INDEX, '改过的会话：历史消息接口返回 PG 会话列表表里的新值', codes(ha.text))
check(codes(hb.text) === B0, '对照会话：历史消息接口返回原值', codes(hb.text))
const [qa, qb] = await Promise.all([direct({ query: recall, conversation: a.conversation }), gateway({ query: recall, conversation: b.conversation })])
check(codes(qa.answer) === A_EVENTS, '改过的会话：模型答出 PG 聊天内容表里的新值', qa.answer.trim().slice(0, 80))
check(codes(qb.answer) === B0, '对照会话：重启后模型答出原值', qb.answer.trim().slice(0, 80))
check(sql("SELECT count(*) FROM sessions s LEFT JOIN (SELECT session_id, count(*) n, max(seq) hi FROM session_events GROUP BY 1) e USING (session_id) WHERE s.event_count <> coalesce(e.n, 0) OR (e.n > 0 AND e.hi <> e.n - 1)") === '0', '全库会话事件条数和序号连续')
const late = sh('find ' + D + '/sessions ' + D + '/client-api -type f -newermt @' + began + ' | head').trim()
check(late === '', '续聊之后旧会话目录仍没有写入', late)

const gone = await Promise.all([direct({ op: 'delete', conversation: a.conversation }), gateway({ op: 'delete', conversation: b.conversation }), gateway({ op: 'delete', conversation: F })])
sql("DELETE FROM client_api_conversations WHERE id = '" + SOFT + "'; DELETE FROM sessions WHERE session_id = '" + SOFT + "'")
console.log('INFO  清理测试会话：HTTP ' + gone.map(r => r.status).join(' / '))
console.log(failed ? failed + ' 项没过' : '全部通过')
process.exit(failed ? 1 : 0)
