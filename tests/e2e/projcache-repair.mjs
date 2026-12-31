#!/usr/bin/env node
/**
 * 找回脚本 deploy/projcache-repair.mjs 的目标域题目：插件把会话投影写坏、缓存停在建会话那一刻以后，
 * 会话重启后从工作台列表里消失；原因修掉也不会自己回来。脚本把缓存补上三栏，会话带标题回到列表，接着聊不受影响。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/projcache-repair.mjs [--keep]
 * 升级 dsh 后这套题必须重跑：脚本只认它测过的缓存格式。
 */
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createEnv, sleep, until, ROOT } from './harness.mjs'

const TOOL = join(ROOT, 'deploy/projcache-repair.mjs')
const KEY = 'exp-key-0123456789', PROXY = 'exp-proxy-key-0123456789-0123456789-0123456789'
let guardOff = true
const env = await createEnv({ name: 'projcache-repair', plugins: ['client-api', 'proxy-auth', 'ops-log', '../tests/e2e/fixtures/bad-projection'], env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal}\n"
    + "- id: dsh-serve-ops-log\n  config: {dir: '" + join(e.work, 'logs') + "'" + (guardOff ? ', projectionGuard: false' : '') + "}\n" })
const { check } = env
const auth = { authorization: 'Bearer ' + KEY }, px = { 'x-dsh-serve-proxy-auth': PROXY, 'x-dsh-serve-user': 'admin' }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)
const ask = async (q, user, id = '') => { const j = await (await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query: q, user, conversation_id: id, inputs: {}, response_mode: 'blocking' }) })).json(); return { id: j.conversation_id, answer: j.answer } }
const list = async () => { await until(async () => (await env.rpc('session/list', px, { _request: {} })).text.includes('"ok":true'), 20000, 'list'); return JSON.parse((await env.rpc('session/list', px, { _request: {} })).text).result.value.items ?? JSON.parse((await env.rpc('session/list', px, { _request: {} })).text) }
const P = join(env.dshHome, 'storages/session_projcache/sessions')
const doc = (id) => { try { return JSON.parse(readFileSync(join(P, id + '.json'), 'utf8')) } catch { return undefined } }
const tool = (mode, extra = {}) => execFileSync(process.execPath, [TOOL], { env: { PATH: process.env.PATH, MODE: mode, SOURCE: 'jsonl', DSH_HOME: env.dshHome, DSH_SERVE_PROXY_KEY: PROXY, DSH_PORT: String(env.port), ...extra }, encoding: 'utf8' })
const find = (items, id) => (Array.isArray(items) ? items : []).find((i) => i.sessionId === id)
let failed
try {
  await env.start({}, { ready })
  const a = await ask('第1问：坏投影 甲', 'ua'); await ask('第2问：坏投影 甲', 'ua', a.id)
  const b = await ask('第1问：坏投影 乙', 'ub')
  await sleep(1500)
  check('准备：写坏投影的会话缓存停在建会话那一刻', doc(a.id)?.record.rows.sessionListMetadata.seq === -1 && doc(a.id).record.rows.sessionListMetadata.val.blank === true)
  guardOff = false; env.writePatch(); await env.stop(); await env.start({}, { ready })
  const k = await ask('第1问：坏投影 对照', 'uk'); await ask('第2问：坏投影 对照', 'uk', k.id)
  await sleep(1500)
  let items = await list()
  check('插件修好并重启后，旧会话在列表里仍是空白（不会自己恢复）', find(items, a.id)?.blank === true, JSON.stringify(find(items, a.id) ?? items).slice(0, 200))
  const before = readFileSync(join(P, k.id + '.json'), 'utf8')
  const dry = tool('dry')
  check('只统计模式不改文件', doc(a.id).record.rows.sessionListMetadata.seq === -1 && /"repaired": 2/.test(dry), dry.match(/"stub": \d+|"repaired": \d+|"blank": \d+/g)?.join(' '))
  await env.stop()
  const out = tool('apply')
  const da = doc(a.id)
  check('改了以后：只动三栏，其余栏还在 -1；正常会话的缓存一个字没变', da.record.rows.sessionListMetadata.val.blank === false && typeof da.record.rows.title.val === 'string' && da.record.rows.turnBoundary.seq === -1 && readFileSync(join(P, k.id + '.json'), 'utf8') === before,
    JSON.stringify({ meta: da.record.rows.sessionListMetadata, title: da.record.rows.title, snap: da.record.rows.titleSnapshot }).slice(0, 420))
  check('改之前的文件有备份，输出里说了怎么回退', /projcache-repair-backup-/.test(out) && /回退/.test(out), out.split('\n').at(-2)?.slice(0, 160))
  check('再跑一遍不重复改', /"repaired": 0/.test(tool('apply')))
  // 格式不认识的缓存文件一个都不动
  const other = join(P, b.id + '.json'), keepB = readFileSync(other, 'utf8')
  writeFileSync(other, keepB.replace('"version":7', '"version":8'))
  const skipped = tool('apply', { ONLY: b.id })
  check('缓存格式不是脚本认识的版本：不动，并说明', readFileSync(other, 'utf8').includes('"version":8') && /"otherVersion": 1/.test(skipped) && /没有动/.test(skipped), skipped.match(/"otherVersion": \d+/)?.[0])
  writeFileSync(other, keepB)
  await env.start({}, { ready })
  items = await list()
  const ra = find(items, a.id), rb = find(items, b.id), rk = find(items, k.id)
  check('重启后旧会话回到列表：不是空白、带标题、有最近提问时间', ra?.blank === false && typeof ra.projections?.values?.title === 'string' && ra.projections.values.title.length > 0 && rb?.blank === false,
    JSON.stringify({ blank: ra?.blank, title: ra?.projections?.values?.title, updatedAt: ra?.updatedAt, kind: ra?.projections?.kind, controlTitle: rk?.projections?.values?.title }))
  const seen = tool('verify', { WORKSPACE: 'users/ua' })
  check('校验模式：报出列表里共几个、空白几个、没标题几个，并列出指定工作区的会话', /"mode":"verify"/.test(seen) && /"shownWithoutTitle":0/.test(seen) && seen.includes(a.id) && !/\[空白\]/.test(seen), seen.slice(0, 260).replaceAll('\n', ' | '))
  const opened = await env.openInWorkbench(a.id, px).then((o) => { o.close(); return 'ok' }, (e) => String(e.message))
  check('工作台里点开它不报错', opened === 'ok', opened.slice(0, 200))
  const more = await ask('第3问：坏投影 甲', 'ua', a.id)
  const more2 = await ask('第3问：坏投影 对照', 'uk', k.id)
  check('用户接着聊：历史都在（模型看到 3 个提问）', /看到3个提问/.test(more.answer ?? ''), String(more.answer).slice(0, 60))
  await until(() => doc(a.id)?.record.rows.turnBoundary.seq > 0, 10000, '缓存重写').catch(() => {})
  await sleep(1500)
  const fa = doc(a.id).record.rows, fk = doc(k.id).record.rows
  const seqs = [...new Set(Object.values(fa).map((r) => r.seq))]
  const strip = (v) => JSON.stringify(v).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>').replace(/\d{10,}/g, 'T').replace(/users\/u[ak]/g, 'users/u').replace(/(甲|对照)/g, 'X').replace(/"(ttftMs|llmMs|toolMs|decodeMs|durationMs|ms)":\d+(\.\d+)?/g, '"$1":0')
  const diff = Object.keys(fk).filter((key) => strip(fa[key]?.val) !== strip(fk[key].val))
  check('接着聊以后缓存整份重写：各栏到同一个序号，没有停在 -1 的', seqs.length === 1 && seqs[0] > 0, JSON.stringify(seqs))
  check('各栏的内容和从没出过问题的对照会话一样（去掉会话号、时间后逐栏比较）', diff.length === 0, '不同的栏：' + diff.join(',') + ' ' + diff.slice(0, 2).map((key) => key + ' ' + strip(fa[key]?.val).slice(0, 160) + ' VS ' + strip(fk[key].val).slice(0, 160)).join(' || '))
  check('从 -1 接着折叠的栏数对了：三次提问都数到', fa['e2e.badProjection'].val.asked === 3 && fa.turnBoundary.val.lastTurn === 3, JSON.stringify({ asked: fa['e2e.badProjection'].val, turn: fa.turnBoundary.val.lastTurn }))
  await env.stop(); await env.start({}, { ready })
  items = await list()
  check('再重启一次，它还在列表里', find(items, a.id)?.blank === false)
  await env.stop()
  failed = await env.finish()
} catch (e) { failed = await env.finish(e) }
process.exit(failed ? 1 : 0)
