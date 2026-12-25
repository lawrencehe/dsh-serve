#!/usr/bin/env node
/**
 * 经营数据统计服务的目标域题目：用真实 PG、受限账号和造的流水文件，验数字对不对、重复跑变不变、
 * 两个实例有同一会话的流水时重不重、没有流水时提问还算不算，以及页面要登录、不带正文。不需要 dsh。
 *   DSH_SERVE_TEST_PG_URL=<有建库建账号权限的地址> node tests/e2e/usage.mjs     没设就跳过（CI 里必须有）
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const url = process.env.DSH_SERVE_TEST_PG_URL
if (!url) { console.log('没设 DSH_SERVE_TEST_PG_URL，跳过'); process.exit(process.env.CI ? 1 : 0) }
const usage = new URL('../../usage/', import.meta.url).pathname
if (!existsSync(usage + 'node_modules')) { console.error('先在 usage/ 里 npm ci'); process.exit(1) }
const pg = createRequire(usage + 'package.json')('pg')
let pass = 0, fail = 0
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const id = randomBytes(4).toString('hex'), dbName = 'usage_e2e_' + id, role = 'usage_ro_' + id, KEY = 'LEAKCHECK' + 'k'.repeat(32)
const work = mkdtempSync(join(tmpdir(), 'usage-e2e-')), logs = join(work, 'logs')
const admin = new pg.Client({ connectionString: url }); await admin.connect()
await admin.query('CREATE DATABASE ' + dbName)
const dbUrl = new URL(url); dbUrl.pathname = '/' + dbName
const db = new pg.Client({ connectionString: dbUrl.href }); await db.connect()
const all = async (sql, args) => (await db.query(sql, args)).rows
let child

// ---------- 造数据：今天往前数，时间都落在 UTC+8 当天 ----------
const DAY = 86400_000, dayOf = (t) => new Date(t + 8 * 3600_000).toISOString().slice(0, 10)
const today = dayOf(Date.now()), start = Date.parse(today + 'T00:00:00Z') - 8 * 3600_000
const D = (n) => dayOf(start - n * DAY), at = (n, minutes) => start - n * DAY + minutes * 60_000
const convs = new Map()
const ask = (conv, user, mid, t, o = {}) => { if (!convs.has(conv)) convs.set(conv, { user, status: 'normal', messages: [] }); convs.get(conv).messages.push({ id: mid, query: 'SECRET-QUESTION', answer: 'SECRET-ANSWER', inputs: { scene: 'S', channel: 'app' }, created_at: Math.floor(t / 1000), status: 'normal', error: null, ...o }) }
async function saveConvs() {
  for (const [cid, c] of convs) await db.query(`INSERT INTO client_api_conversations VALUES ($1, $2, $3, $4, 1, $5, $6) ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at`,
    [cid, c.user, c.status, JSON.stringify({ id: cid, user: c.user, messages: c.messages }), new Date(c.messages[0].created_at * 1000), new Date(c.messages.at(-1).created_at * 1000)])
}
const line = (inst, kind, t, o) => { mkdirSync(join(logs, inst), { recursive: true }); appendFileSync(join(logs, inst, 'metrics-' + kind + '-' + dayOf(t).replaceAll('-', '') + '.jsonl'), JSON.stringify({ t, ...o }) + '\n') }
const flow = (inst, sid, seq, turn, t0, ms, tools = [], o = {}) => {
  for (const name of tools) line(inst, 'tool', t0 + ms, { sid, turn, name })
  line(inst, 'turn', t0 + ms, { sid, seq, turn, t0, ms, steps: 2, tools: tools.length, toolErrors: 0, in: 10, cache: 80, out: 10, total: 100, ...o })
  if (!o.backfill) line(inst, 'llm', t0 + ms, { sid, in: 10, cache: 80, out: 10, total: 100 })
}
const env = { PATH: process.env.PATH, DSH_SERVE_SESSION_PG_HOST: dbUrl.hostname, DSH_SERVE_SESSION_PG_PORT: dbUrl.port || '5432', DSH_SERVE_SESSION_PG_DATABASE: dbName, DSH_SERVE_USAGE_PG_USER: role, DSH_SERVE_USAGE_PG_PASSWORD: 'LEAKCHECK-pg-' + id,
  DSH_SERVE_USAGE_LOG_ROOT: logs, DSH_SERVE_PROXY_KEY: KEY, DSH_SERVE_USAGE_HOST: '127.0.0.1', DSH_SERVE_USAGE_EXCLUDE_PREFIXES: 'TEST-', DSH_SERVE_USAGE_BIZ_RULES: '[{"name":"甲","prefixes":["a_"]},{"name":"乙","prefixes":["b_"]}]' }
const recalc = (from, to, extra = {}) => { const r = spawnSync(process.execPath, [usage + 'lib/recalc.js', from, to], { env: { ...env, ...extra }, encoding: 'utf8' }); if (r.status !== 0) throw new Error('recalc 失败：' + r.stdout + r.stderr); return JSON.parse(r.stdout) }
let base, output = ''
async function serve() {
  const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise((r) => s.close(r))
  base = 'http://127.0.0.1:' + port; output = ''
  child = spawn(process.execPath, [usage + 'lib/server.js'], { env: { ...env, DSH_SERVE_USAGE_PORT: String(port) } })
  child.stdout.on('data', (d) => { output += d }); child.stderr.on('data', (d) => { output += d })
  for (let i = 0; i < 200 && !/job_(done|failed)/.test(output); i++) await sleep(50)
}
const stop = async () => { const done = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); return done }
const api = async (path, headers = { 'x-dsh-serve-proxy-auth': KEY }, method = 'GET') => { const r = await fetch(base + path, { headers, method }); const text = await r.text(); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status: r.status, text, json } }
const dump = async () => JSON.stringify([await all('SELECT * FROM dsh_usage.usage_turn ORDER BY message_id'), await all('SELECT * FROM dsh_usage.usage_user ORDER BY user_id'), (await all('SELECT * FROM dsh_usage.usage_daily ORDER BY day')).map(({ updated_at, ...r }) => r)])

try {
  await db.query('CREATE TABLE client_api_conversations (id text PRIMARY KEY, user_id text NOT NULL, status text NOT NULL, data text NOT NULL, rev bigint NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL)')
  // 按 deploy/usage/README.md 的授权：会话表只读，只能写自己的 schema
  for (const q of ["CREATE ROLE " + role + " LOGIN PASSWORD 'LEAKCHECK-pg-" + id + "'", 'CREATE SCHEMA dsh_usage', 'GRANT USAGE, CREATE ON SCHEMA dsh_usage TO ' + role, 'GRANT USAGE ON SCHEMA public TO ' + role, 'GRANT SELECT ON client_api_conversations TO ' + role]) await db.query(q)

  // 40 天前：alice 一次（没有流水）；10 天前：bob；昨天：alice 两次（同一会话，跨工具）+ 零点前后；今天：carol 失败一次
  ask('c-old', 'alice', 'm-old', at(40, 600))
  ask('c-bob', 'bob', 'm-bob', at(10, 600)); flow('dsh-0', 'c-bob', 5, 1, at(10, 600) + 400, 4000, ['a_1'])
  ask('c-a', 'alice', 'm-a1', at(1, 600)); flow('dsh-0', 'c-a', 5, 1, at(1, 600) + 300, 1000, ['a_1', 'b_1'])
  ask('c-a', 'alice', 'm-a2', at(1, 600) + 5000); flow('dsh-0', 'c-a', 9, 2, at(1, 600) + 5300, 3000)
  ask('c-late', 'bob', 'm-late', start - 30_000); flow('dsh-0', 'c-late', 5, 1, start - 29_800, 60_000, ['b_2'])   // 昨天 23:59:30 问，今天才答完
  ask('c-del', 'dave', 'm-del', at(1, 700)); convs.get('c-del').status = 'deleted'
  ask('c-t', 'TEST-01', 'm-t', at(1, 600)); flow('dsh-0', 'c-t', 5, 1, at(1, 600), 1000, ['a_1'])
  ask('c-c', 'carol', 'm-c', at(0, 0) + 1000, { status: 'error', error: 'x' })
  // alice 迁到 dsh-1：新实例把整个会话补记了一遍
  flow('dsh-1', 'c-a', 5, 1, at(1, 600) + 300, 1000, ['a_1', 'b_1'], { backfill: true }); flow('dsh-1', 'c-a', 9, 2, at(1, 600) + 5300, 3000, [], { backfill: true })
  line('dsh-0', 'llm', at(1, 601), { sid: 'c-a', total: 7, in: 5, cache: null, out: 2, purpose: 'title' })
  line('dsh-0', 'llm', at(1, 601), { sid: 'c-a', total: 100, relay: true })
  line('dsh-0', 'turn', at(1, 602), { sid: 'workbench-1', seq: 1, turn: 1, t0: at(1, 602), ms: 1, total: 5 })
  writeFileSync(join(logs, 'README'), 'x')
  await saveConvs()

  console.log('U1 第一次启动：从最早的提问算起')
  await serve()
  check('统计完成，没有警告', /job_done/.test(output) && /"warnings":\[\]/.test(output), output)
  const turns = Object.fromEntries((await all('SELECT *, day::text AS d FROM dsh_usage.usage_turn')).map((r) => [r.message_id, r]))
  check('每次提问一行：测试账号不算，工作台不算，删掉的会话照算', Object.keys(turns).sort().join() === 'm-a1,m-a2,m-bob,m-c,m-del,m-late,m-old', Object.keys(turns))
  check('按 UTC+8 切天：23:59:30 的算昨天，00:00:01 的算今天', turns['m-late'].d === D(1) && turns['m-c'].d === D(0) && turns['m-old'].d === D(40), [turns['m-late'].d, turns['m-c'].d])
  check('连续两次提问各配各的耗时；跨零点答完的也配得上', turns['m-a1'].duration_ms === 1000 && turns['m-a2'].duration_ms === 3000 && turns['m-late'].duration_ms === 60000)
  check('迁移后两个实例都有流水：用原实例实时记的那份', turns['m-a1'].instance === 'dsh-0' && turns['m-a2'].instance === 'dsh-0')
  check('按工具归业务，可以多个；没用工具是空；没有流水是 NULL', turns['m-a1'].biz.join() === '甲,乙' && turns['m-a2'].biz.length === 0 && turns['m-del'].biz === null, [turns['m-a1'].biz, turns['m-a2'].biz, turns['m-del'].biz])
  check('没有流水的记 NULL，不记 0', turns['m-old'].duration_ms === null && turns['m-old'].tokens_total === null)
  const daily = Object.fromEntries((await all('SELECT *, day::text AS d FROM dsh_usage.usage_daily')).map((r) => [r.d, r]))
  const y = daily[D(1)], pick = (r) => [r.active_users, r.active_7d, r.active_30d, r.new_users, r.conversations, r.questions, r.failed, r.paired]
  check('昨天：3 人、近 7 日 3 人、近 30 日 3 人、新增 1、3 个会话、4 次提问、配上 3 次', pick(y).join() === '3,3,3,1,3,4,0,3', pick(y))
  check('今天：失败的提问也算活跃', pick(daily[D(0)]).join() === '1,4,4,1,1,1,1,0', pick(daily[D(0)]))
  check('中间没人用的日子也有一行，活跃是 0', daily[D(20)]?.active_users === 0 && daily[D(20)].active_30d === 1, daily[D(20)])
  check('每日 token 含起标题的，不含转交行、测试账号和补记的', Number(y.tokens_total) === 207 && Number(y.tokens_cache) === 160, y)
  check('没有流水的日子 token 是 NULL', daily[D(40)].tokens_total === null)

  console.log('U2 接口和页面')
  for (const h of [{}, { 'x-dsh-serve-proxy-auth': 'x'.repeat(KEY.length) }]) check('没有正确的信任头：401', (await api('/usage/', h)).status === 401 && (await api('/usage/api/summary', h)).status === 401)
  const page = await api('/usage/'), sum = await api('/usage/api/summary?from=' + D(29) + '&to=' + D(0))
  check('页面能打开', page.status === 200 && page.text.includes('用户经营数据'))
  const t = sum.json?.total ?? {}
  check('区间内的人数去重，不是每天相加', t.activeUsers === 4 && t.dau === 1 && t.wau === 4 && t.mau === 4, t)
  check('会话、提问、失败、新增', t.conversations === 5 && t.questions === 6 && t.failed === 1 && t.newUsers === 3, t)
  check('业务分布：没用工具和没有流水分开列', sum.json.biz.map((b) => b.name + b.questions).sort().join() === ['2', '*1', '乙2', '甲2'].sort().join(), sum.json.biz)
  check('用户排行没有测试账号', sum.json.users.map((u) => u.user).join() === 'alice,bob,carol,dave', sum.json.users)
  const whole = page.text + sum.text + output + JSON.stringify(await all('SELECT * FROM dsh_usage.usage_turn'))
  check('页面、接口、统计表、日志里都没有对话正文和口令', !/SECRET-|LEAKCHECK/.test(whole))
  check('日期不合法、范围太长、注入都被拒', (await Promise.all(['from=2026-02-30&to=2026-03-01', 'from=2020-01-01&to=' + D(0), 'from=' + D(0) + '&to=' + D(5), "from=2026-01-01'--&to=2026-01-02"].map((q) => api('/usage/api/summary?' + q)))).every((r) => r.status === 400))
  check('只读：POST 返回 405；别的路径 404', (await api('/usage/', undefined, 'POST')).status === 405 && (await api('/other')).status === 404)
  check('账号改不了会话表', await (async () => { const c = new pg.Client({ connectionString: dbUrl.href.replace(/\/\/[^@]*@/, '//' + role + ':LEAKCHECK-pg-' + id + '@') }); await c.connect(); try { await c.query('DELETE FROM client_api_conversations'); return false } catch (e) { return e.code === '42501' } finally { await c.end() } })())
  check('收到 SIGTERM 正常退出', (await stop()) === 0)

  console.log('U3 重复跑和变化')
  const before = await dump()
  await serve(); await stop()
  check('重启再跑一遍，三张表都不变', (await dump()) === before)
  check('全量重算也不变', recalc(D(40), D(0)).questions === 7 && (await dump()) === before)
  await db.query("UPDATE dsh_usage.usage_user SET account_type = '内部', note = 'n' WHERE user_id = 'alice'")
  convs.get('c-a').messages[0].feedback = 'like'; ask('c-a', 'alice', 'm-a3', at(0, 0) + 2000); await saveConvs()
  recalc(D(2), D(0))
  const alice = (await all("SELECT * FROM dsh_usage.usage_user WHERE user_id = 'alice'"))[0]
  check('新提问和反馈能更新进来，人工标记不被覆盖', alice.account_type === '内部' && alice.note === 'n' && dayOf(alice.last_asked_at.getTime()) === D(0) && dayOf(alice.first_asked_at.getTime()) === D(40) && (await all("SELECT feedback FROM dsh_usage.usage_turn WHERE message_id = 'm-a1'"))[0].feedback === 'like', alice)
  rmSync(join(logs, 'dsh-0'), { recursive: true })
  recalc(D(40), D(0))
  const kept = (await all("SELECT duration_ms, tokens_total, biz FROM dsh_usage.usage_turn WHERE message_id = 'm-bob'"))[0]
  check('流水被清掉以后重算，已经统计到的耗时、token、业务还在', kept.duration_ms === 4000 && Number(kept.tokens_total) === 100 && kept.biz?.join() === '甲' && Number((await all('SELECT tokens_total FROM dsh_usage.usage_daily WHERE day = $1', [D(1)]))[0].tokens_total) === 207, kept)
  recalc(D(40), D(0), { DSH_SERVE_USAGE_EXCLUDE_PREFIXES: 'TEST-,bob' })
  check('排除名单加了人，以前统计进来的也去掉', (await all("SELECT 1 FROM dsh_usage.usage_turn WHERE user_id = 'bob' UNION ALL SELECT 1 FROM dsh_usage.usage_user WHERE user_id = 'bob'")).length === 0 && (await all('SELECT active_users FROM dsh_usage.usage_daily WHERE day = $1', [D(10)]))[0].active_users === 0)

  console.log('U4 出错时')
  await db.query('REVOKE SELECT ON client_api_conversations FROM ' + role)
  const good = await dump(); await serve()
  check('统计失败：服务不退出，旧数据还在，页面能看出最近一次失败', child.exitCode === null && /job_failed/.test(output) && (await dump()) === good && (await api('/usage/api/summary')).json?.lastRun?.ok === false, output)
  await stop()
} catch (e) { fail++; console.error(e, output) } finally {
  if (child && child.exitCode === null) child.kill('SIGKILL')
  await db.end(); await admin.query('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)'); await admin.query('DROP ROLE IF EXISTS ' + role); await admin.end()
  rmSync(work, { recursive: true, force: true })
}
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败')
process.exit(fail ? 1 : 0)
