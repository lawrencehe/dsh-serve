#!/usr/bin/env node
/**
 * 端到端验证：真实 dsh + client-api + 本插件 + 假模型 + 真 PG。不调真实模型，不碰线上。
 *   DSH_BIN=<dsh 0.3.0-rc.1> DSH_SERVE_TEST_PG_URL=postgres://… node scripts/e2e.mjs [--keep] [--bench]
 *   --bench：不跑功能场景，只比较 JSONL / PG / PG 加网络延迟下的每轮耗时；跑的时候机器上别干别的
 * 库里用一个随机 schema 名的新库，跑完删掉；DSH_HOME 在临时目录。子进程只拿到列出来的环境变量。
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import pg from 'pg'

const here = new URL('..', import.meta.url).pathname
const dsh = process.env.DSH_BIN
const pgUrl = new URL(process.env.DSH_SERVE_TEST_PG_URL ?? '')
if (!dsh) throw new Error('要设 DSH_BIN')
const work = mkdtempSync(join(tmpdir(), 'session-pg-e2e-'))
const home = join(work, 'home'), dshHome = join(home, 'dsh'), cwd = join(work, 'cwd'), sessionsDir = join(dshHome, 'sessions')
for (const d of [home, cwd, join(work, 'pack')]) mkdirSync(d, { recursive: true })
const database = 'e2e_' + randomBytes(5).toString('hex')
// 库口令换成一个好认的随机串，后面好查有没有漏出去
const role = database + '_user', password = 'LEAKCHECK' + randomBytes(12).toString('hex')
const root = new pg.Client({ connectionString: pgUrl.href })
await root.connect()
await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
await root.query(`CREATE DATABASE ${database} OWNER ${role}`)
const dbUrl = new URL(pgUrl); dbUrl.pathname = '/' + database
const db = new pg.Client({ connectionString: dbUrl.href })
await db.connect()

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === '' ? '' : '  —— ' + detail)) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(f, ms, label) {
  const end = Date.now() + ms
  for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error('等待超时：' + label); await sleep(50) }
}
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))

// 假模型：回答里报出它看到几个提问，用来确认历史真的传给了模型
let slowStarted = 0
const model = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c)); req.on('end', async () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    const text = m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
    const asks = (body.messages ?? []).filter(m => m.role === 'user').flatMap(m => text(m).match(/第\d+问/g) ?? [])
    const last = (body.messages ?? []).at(-1)
    const lastAsk = text((body.messages ?? []).findLast(m => m.role === 'user' && /第\d+问/.test(text(m))) ?? {})
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
    const bash = (body.tools ?? []).find(t => t.function.name === 'bash')
    if (lastAsk.includes('跑命令') && last?.role !== 'tool' && bash) {
      frame({ tool_calls: [{ index: 0, id: 'call_' + randomBytes(4).toString('hex'), type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'env | sort; echo TOOLRAN', description: 'env' }) } }] })
      frame({}, 'tool_calls')
    } else {
      frame({ content: '看到' + asks.length + '个提问。' })
      if (lastAsk.includes('慢答')) { slowStarted += 1; for (let i = 0; i < 200 && !res.destroyed; i += 1) { frame({ content: '慢' + i + ' ' }); await sleep(50) } }
      if (last?.role === 'tool') frame({ content: text(last).includes('TOOLRAN') ? '命令已执行' : '命令没执行：' + text(last).slice(0, 200) })
      frame({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
})
const modelPort = await listen(model)

// PG 前面的代理：可以整个断掉
let pgDown = false, rttMs = 0
const links = new Set()
const proxy = net.createServer((c) => {
  if (pgDown) { c.destroy(); return }
  const u = net.connect(Number(pgUrl.port || 5432), pgUrl.hostname)
  for (const s of [c, u]) { links.add(s); s.on('error', () => {}); s.on('close', () => { links.delete(s); c.destroy(); u.destroy() }) }
  // 每个方向各加一半往返延迟；同样的延迟按先后触发，不会乱序
  const relay = (from, to) => from.on('data', (d) => { if (rttMs) setTimeout(() => { if (!to.destroyed) to.write(d) }, rttMs / 2); else to.write(d) })
  relay(c, u); relay(u, c)
})
const proxyPort = await listen(proxy)
const cutPg = () => { pgDown = true; for (const s of links) s.destroy() }

const baseEnv = {
  PATH: [dirname(dsh), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: home, DSH_HOME: dshHome, LANG: 'C.UTF-8',
  DSH_SERVE_CLIENT_API_KEY: 'e2e', MOCK_API_KEY: 'mock',
}
const pgEnv = { DSH_SERVE_SESSION_PG_HOST: '127.0.0.1', DSH_SERVE_SESSION_PG_PORT: String(proxyPort), DSH_SERVE_SESSION_PG_DATABASE: database, DSH_SERVE_SESSION_PG_USER: role, DSH_SERVE_SESSION_PG_PASSWORD: password }

let child, port, logs = ''
async function start(extra, { expectUp = true } = {}) {
  const probe = net.createServer(); port = await listen(probe); await new Promise(r => probe.close(r))
  logs = ''
  child = spawn(dsh, ['--profile', 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: { ...baseEnv, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
  const me = child
  me.exited = new Promise(r => me.on('exit', (code, signal) => { me.done = { code, signal }; r(me.done) }))
  for (const s of [me.stdout, me.stderr]) s.on('data', (d) => { logs += d })
  const ready = async () => me.done || await fetch(`http://127.0.0.1:${port}/v1/parameters`, { headers: { authorization: 'Bearer e2e' } }).then(r => r.ok, () => false)
  if (expectUp) { await until(ready, 60000, 'dsh 启动\n' + logs); if (me.done) throw new Error('dsh 退出了：' + logs.slice(-3000)) }
}
async function stop(signal = 'SIGTERM') {
  if (child.done) return child.done
  const t = Date.now()
  child.kill(signal)
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
  const done = await child.exited
  clearTimeout(timer)
  return { ...done, ms: Date.now() - t }
}
async function ask(user, query, conversation = '', timeout = 60000) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat-messages`, {
    method: 'POST', headers: { authorization: 'Bearer e2e', 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ query, user, conversation_id: conversation, response_mode: 'blocking', inputs: { scene: 'ask', user_id: user } }),
  })
  const body = await r.json().catch(() => ({}))
  return { status: r.status, answer: body.answer ?? '', id: body.conversation_id ?? conversation, error: body.message ?? '' }
}
const listed = async user => ((await (await fetch(`http://127.0.0.1:${port}/v1/conversations?user=${user}`, { headers: { authorization: 'Bearer e2e' } })).json()).data ?? [])
const history = async (user, id) => (await (await fetch(`http://127.0.0.1:${port}/v1/messages?user=${user}&conversation_id=${id}&limit=50`, { headers: { authorization: 'Bearer e2e' } })).json()).data ?? []
const files = () => existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true, withFileTypes: true }).filter(d => d.isFile() && d.name !== 'session.lock').map(d => join(d.parentPath, d.name)).sort() : []
const digest = () => { const h = createHash('sha256'); for (const f of files()) h.update(f).update(readFileSync(f)); return h.digest('hex') }
const stored = async id => (await db.query('SELECT event_count FROM sessions WHERE session_id = $1', [id])).rows[0]?.event_count
const contiguous = async () => (await db.query(`SELECT count(*)::int AS bad FROM sessions s LEFT JOIN (SELECT session_id, count(*)::int n, max(seq) hi FROM session_events GROUP BY 1) e USING (session_id) WHERE s.event_count <> coalesce(e.n, 0) OR (e.n > 0 AND e.hi <> e.n - 1)`)).rows[0].bad === 0

try {
  for (const dir of ['../client-api', '.']) {
    const tgz = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', join(work, 'pack')], { cwd: join(here, dir), encoding: 'utf8' }).trim()
    execFileSync(dsh, ['plugin', '--profile', 'web', 'add', join(work, 'pack', tgz)], { cwd, env: baseEnv, stdio: 'pipe' })
  }
  writeFileSync(join(dshHome, 'profiles/web/cordis.patch.yml'), `
- id: llm-pi-ai
  config:
    providers:
      mock: {displayName: mock, apiKeyEnv: MOCK_API_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:${modelPort}/v1', models: [{id: mock, name: mock}]}
- id: agent-default-model
  config: {provider: mock, model: mock}
- id: session-telemetry-otel
  disabled: true
- id: dsh-serve-client-api
  config: {dataDir: '${join(dshHome, 'client-api')}', cwd: '${join(work, 'workspace')}', agentPreset: minimal}
`)

  if (process.argv.includes('--bench')) {
    const USERS = 20, TURNS = 6
    const round = async (label, env, rtt) => {
      rttMs = rtt
      await start(env)
      await ask('warm' + label, '第1问：预热')
      const times = []
      let bad = 0
      const t0 = performance.now()
      await Promise.all(Array.from({ length: USERS }, async (_, u) => {
        let id = ''
        for (let k = 1; k <= TURNS; k += 1) {
          const t = performance.now()
          const r = await ask(label + u, `第${k}问：压一下`, id)
          times.push(performance.now() - t); id = r.id
          if (!r.answer.includes('看到' + k + '个提问')) bad += 1
        }
      }))
      const wall = performance.now() - t0
      await stop()
      times.sort((x, y) => x - y)
      return { label, p50: Math.round(times[Math.floor(times.length * 0.5)]), p95: Math.round(times[Math.floor(times.length * 0.95)]), turnsPerSec: Math.round(times.length / wall * 1000), bad }
    }
    // 三种各跑三轮、交错进行，抵消先后顺序的影响
    for (let i = 1; i <= 3; i += 1) {
      for (const [label, env, rtt] of [['jsonl', {}, 0], ['pg', pgEnv, 0], ['pg2ms', pgEnv, 2]]) {
        const r = await round(label + i, env, rtt)
        check('bench ' + r.label, r.bad === 0, `p50 ${r.p50} ms，p95 ${r.p95} ms，${r.turnsPerSec} 轮/秒`)
      }
    }
    const size = (await db.query("SELECT pg_total_relation_size('session_events')::int AS b, (SELECT count(*)::int FROM session_events) AS n, (SELECT count(*)::int FROM sessions) AS s")).rows[0]
    check('bench 数据连续', await contiguous(), `${size.s} 个会话、${size.n} 条事件、${Math.round(size.b / 1024)} KB`)
    throw 'bench-done'
  }

  console.log('\n== 1 没配 PG：行为不变')
  await start({})
  const a1 = await ask('ua', '第1问：你好'), a2 = await ask('ua', '第2问：继续', a1.id), b1 = await ask('ub', '第1问：另一个用户')
  check('没配 PG 时照旧存 JSONL，对话正常', a2.answer.includes('看到2个提问') && b1.status === 200 && files().length >= 2, `${files().length} 个文件；${a2.answer || a2.error}`)
  await stop()
  const before = digest()

  console.log('\n== 2 切到 PG 并搬迁旧会话')
  await start({ ...pgEnv, DSH_SERVE_SESSION_PG_IMPORT: '1' })
  // 就绪后立刻提问，不等后端：早到的请求也不能丢
  const early = await ask('ue', '第1问：启动后立刻提问')
  check('启动后立刻提问，会话也进 PG', await stored(early.id) > 0, early.answer || early.error)
  check('旧会话搬进 PG', await stored(a1.id) > 0 && await stored(b1.id) > 0, `事件数 ${await stored(a1.id)} / ${await stored(b1.id)}`)
  const a3 = await ask('ua', '第3问：搬迁后续聊', a1.id)
  check('搬迁后续聊，模型看得到之前的提问', a3.answer.includes('看到3个提问'), a3.answer || a3.error)
  await fetch(`http://127.0.0.1:${port}/v1/conversations/${a1.id}/name`, { method: 'POST', headers: { authorization: 'Bearer e2e', 'content-type': 'application/json' }, body: JSON.stringify({ user: 'ua', name: '改过的名字' }) })
  const a3List = await listed('ua')
  check('搬迁后会话列表还在', a3List.length === 1 && a3List[0].name === '改过的名字')
  const c1 = await ask('uc', '第1问：PG 上的新会话')
  check('新会话写进 PG', await stored(c1.id) > 0, `${await stored(c1.id)} 条`)
  check('旧 JSONL 文件一个字节没变，也没有新文件', digest() === before)
  const exit = await stop()
  check('正常停止时写完再退出', exit.signal !== 'SIGKILL' && await contiguous(), `${exit.ms} ms`)

  console.log('\n== 3 换 Pod：本地会话目录、client-api 索引和投影缓存都没了')
  const listBefore = JSON.stringify(a3List)
  rmSync(sessionsDir, { recursive: true, force: true }); rmSync(join(dshHome, 'client-api'), { recursive: true, force: true }); rmSync(join(dshHome, 'storages/session_projcache'), { recursive: true, force: true })
  await start(pgEnv)
  check('换 Pod 后会话列表和名字一样', JSON.stringify(await listed('ua')) === listBefore)
  check('别的用户看不到', (await listed('uc')).every(c => c.id !== a1.id) && (await history('uc', a1.id)).length === 0)
  const a4 = await ask('ua', '第4问：换 Pod 后续聊', a1.id)
  check('本地没有会话文件，仍能续聊', a4.answer.includes('看到4个提问'), a4.answer || a4.error)
  const h = await history('ua', a1.id)
  check('历史消息接口完整', h.length === 4 && h.every(m => m.answer), `${h.length} 条`)
  check('没有再往本地写会话和索引', files().length === 0 && !existsSync(join(dshHome, 'client-api/users')))

  console.log('\n== 4 shell 里拿不到库口令')
  const t1 = await ask('ut', '第1问：跑命令')
  check('模型能跑 shell（前提成立）', t1.answer.includes('命令已执行'), t1.answer || t1.error)
  const leak = (await db.query('SELECT count(*)::int AS n FROM session_events WHERE data LIKE $1', ['%' + password + '%'])).rows[0].n
  check('env 输出里没有库口令，日志里也没有', leak === 0 && !logs.includes(password))

  console.log('\n== 5 回答到一半强杀进程')
  const doomed = ask('ud', '第1问：慢答').catch(() => null)
  await until(() => slowStarted, 20000, '慢答开始')
  const dId = await until(async () => (await db.query("SELECT session_id FROM sessions WHERE workspace LIKE '%ud%'")).rows[0]?.session_id, 10000, '会话入库')
  await stop('SIGKILL'); await doomed
  check('强杀后库里没有半条数据', await contiguous(), `已存 ${await stored(dId)} 条`)
  await start(pgEnv)
  const d2 = await ask('ud', '第2问：接着问', dId)
  check('重启后能接着问，被打断的那一问还在', d2.answer.includes('看到2个提问'), d2.answer || d2.error)

  console.log('\n== 6 运行中 PG 断掉再恢复')
  cutPg()
  const o1 = await ask('ua', '第5问：PG 断了', a1.id)
  check('PG 断开时明确失败，不假装成功', o1.status >= 400 || !o1.answer.includes('看到'), `HTTP ${o1.status} ${o1.error || o1.answer}`)
  check('dsh 进程没有退出', !child.done)
  pgDown = false
  const o2 = await ask('ua', '第6问：PG 恢复了', a1.id)
  check('恢复后不用重启就能继续', o2.status === 200 && o2.answer.includes('看到'), o2.answer || o2.error)
  check('恢复后数据连续', await contiguous())
  await stop()

  console.log('\n== 7 启动时 PG 连不上')
  cutPg()
  await start(pgEnv, { expectUp: false })
  await until(() => child.done || /session-postgres|ECONN|Connection terminated/.test(logs), 30000, '启动失败的迹象').catch(() => {})
  await sleep(3000)
  const silent = child.done ? null : await ask('uz', '第1问：会不会只存内存', '', 15000).catch(e => ({ status: 0, answer: '', error: String(e) }))
  check('启动连不上 PG 时不会悄悄只存内存', !silent || !silent.answer.includes('看到'), child.done ? `进程退出 code=${child.done.code}` : `进程还在；HTTP ${silent.status} ${silent.answer || silent.error}`)
  pgDown = false
  if (!child.done) {
    const late = await until(async () => { const r = await ask('uy', '第1问：库后来恢复了', '', 30000).catch(() => null); return r?.answer.includes('看到') && r }, 40000, 'PG 恢复后可用')
    check('PG 后来恢复，不用重启就能用', await stored(late.id) > 0, late.answer)
  }
  check('PG 恢复后工作区登记表自己加载好', !/dsh-workspace\)?: Error/.test(logs))
  console.log(logs.split('\n').filter(l => /session-postgres|ECONN|terminated|fail/i.test(l)).slice(0, 6).join('\n'))
  await stop()
  pgDown = false

  console.log('\n== 8 撤掉开关，退回 JSONL')
  await start({})
  const r1 = await ask('ur', '第1问：退回后新会话')
  check('撤掉环境变量即退回 JSONL', r1.status === 200 && files().length >= 1, r1.answer || r1.error)
  await stop()
} catch (error) {
  if (error !== 'bench-done') check('脚本跑完', false, String(error?.stack ?? error))
  if (error !== 'bench-done') { console.log(String(error?.stderr ?? '').slice(-2000)); console.log(logs.slice(-4000)) }
} finally {
  if (child && !child.done) child.kill('SIGKILL')
  await db.end(); await root.query(`DROP DATABASE ${database} WITH (FORCE)`); await root.query(`DROP ROLE ${role}`); await root.end()
  model.closeAllConnections(); model.close(); for (const s of links) s.destroy(); proxy.close()
  if (process.argv.includes('--keep')) console.log('保留目录 ' + work); else rmSync(work, { recursive: true, force: true })
}
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
