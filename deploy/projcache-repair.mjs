#!/usr/bin/env node
// 找回「聊过、但从工作台会话列表里消失了」的会话：把停在「空白、无标题」的会话投影缓存补上三栏。
//
// 什么时候用：dsh 给每个会话存一份投影缓存（标题、是否空白、各插件注册的状态），整份一起校验、一起写。
// 写失败时（最常见：某个插件的投影状态里有值为 undefined 的字段）缓存停在建会话那一刻，dsh 重启后工作台按它列会话，
// 这些会话被当成空白会话藏起来。聊天内容都还在会话存储里，只是列表不显示。
// **先把写失败的原因修掉**（装上 ops-log 0.3.0 起的会话投影守卫，或修掉写坏投影的插件），否则修完还会再坏。
// dsh 的缓存不会回头读会话日志重算，原因修掉以后旧会话也不会自己回来，所以要跑这个脚本。
//
// 做什么：对每个「缓存停在建会话那一刻（sessionListMetadata 在 seq -1、blank: true），但会话日志里其实聊过」的会话，
//         按会话日志算出 是否空白 / 最近提问时间 / 标题，只改缓存文件里这三栏（sessionListMetadata、title、titleSnapshot），其余栏原样不动。
//         每一栏带自己的事件序号，没动的栏仍停在 -1，会话下次被加载时 dsh 从各栏自己的位置接着折叠。
// 不做什么：不碰会话存储；真的没聊过的空白会话不动；缓存正常的会话不动；身份（createdAt、cwd）对不上的不动；缓存格式不是它认识的版本就一个都不动。
// 生效：dsh 启动时把缓存整份读进内存，**改完要重启 dsh 才看得到**。运行中改文件是安全的（内存里的旧值不受影响；会话此时被加载的话，dsh 自己写的会覆盖，那份是对的）。
//
// 在 dsh 容器里跑，用容器自己的环境变量连会话库（脚本从标准输入送进去，不用拷文件）：
//   <进容器> env MODE=dry    node --input-type=module - < deploy/projcache-repair.mjs     只统计，不改
//   <进容器> env MODE=apply  node --input-type=module - < deploy/projcache-repair.mjs     真改，改前自动备份
//   重启 dsh
//   <进容器> env MODE=verify node --input-type=module - < deploy/projcache-repair.mjs     看工作台的会话列表：共几个、空白几个、没标题几个
//   <进容器> 例：kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh --    或    docker exec -i <容器名>
// 环境变量：MODE=dry（默认）| apply | verify；ONLY=会话号,会话号（只处理这几个）；LIMIT=N（最多改 N 个）；
//           SOURCE=pg（默认，会话存 PostgreSQL）| jsonl（dsh 自带的文件后端，JSONL_ROOT 默认 $DSH_HOME/sessions）；DSH_HOME（默认 /data/dsh）；
//           verify 另认 WORKSPACE=<工作目录的结尾，如 users/alice>（列出这个工作区最近的会话）、DSH_PORT（默认 3080）。
// 备份：改之前把要改的文件原样拷到 $DSH_HOME/storages/projcache-repair-backup-<时间>/，回退就是拷回去再重启。
// 只认缓存格式第 7 版（dsh 0.4.0-rc.1）。升级 dsh 后先跑 tests/e2e/projcache-repair.mjs，过了才能在新版本上用。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'

/** 会话日志里的相关事件 → 要补的三栏；没聊过（没有 turn/start）返回 undefined。events 按 seq 升序，lastSeq 是日志最后一条的序号。 */
export function buildRows(events, lastSeq) {
  if (!events.some((e) => e.type === 'turn/start')) return undefined
  const prompt = events.findLast((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
  const titled = events.findLast((e) => e.type === 'session/title' && typeof e.data?.title === 'string')
  const rows = { sessionListMetadata: { ver: 1, seq: lastSeq, val: { blank: false, lastPromptAt: prompt?.time ?? null } } }
  if (titled) {
    rows.title = { ver: 1, seq: lastSeq, val: titled.data.title }
    rows.titleSnapshot = { ver: 1, seq: lastSeq, val: { title: titled.data.title, messageSeqs: titled.data.messageSeqs ?? [], source: titled.data.source, eventSeq: titled.seq, updatedAt: titled.time } }
  }
  return rows
}

/** 只认这一版缓存格式（dsh 0.4.0-rc.1）。格式变了就一个都不动，先重跑题目。 */
export const CACHE_VERSION = 7

/** 缓存文件是不是停在建会话那一刻。只认这一种形态，别的一律不动。 */
export function isStub(doc) {
  const r = doc?.record?.rows
  return doc?.version === CACHE_VERSION && r?.sessionListMetadata?.ver === 1 && r.sessionListMetadata.seq === -1 && r.sessionListMetadata.val?.blank === true
    && (r.title === undefined || (r.title.ver === 1 && r.title.seq === -1)) && (r.titleSnapshot === undefined || (r.titleSnapshot.ver === 1 && r.titleSnapshot.seq === -1))
}

const WANTED = ['turn/start', 'user/message', 'session/title']
async function openSource(kind, home) {
  if (kind === 'jsonl') {
    const root = process.env.JSONL_ROOT ?? join(home, 'sessions')
    // dsh 自带的文件后端：sessions/<工作目录>/<会话号>/session.v4.jsonl.zstd
    const find = (dir, id) => { for (const d of readdirSync(dir, { withFileTypes: true })) { if (!d.isDirectory()) continue; const p = join(dir, d.name); if (d.name === id) return p; const hit = find(p, id); if (hit) return hit } }
    return { async load(id) {
      const folder = existsSync(root) ? find(root, id) : undefined
      const name = folder && readdirSync(folder).find((n) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(n))
      if (!name) return undefined
      const raw = readFileSync(join(folder, name))
      const lines = (name.endsWith('.zstd') ? zstdDecompressSync(raw) : raw).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      const header = lines.find((l) => l.type === undefined && l.createdAt !== undefined) ?? lines[0]
      const events = lines.filter((l) => typeof l.type === 'string' && typeof l.seq === 'number')
      return { createdAt: header.createdAt, cwd: header.cwd, lastSeq: events.at(-1)?.seq ?? -1, events: events.filter((e) => WANTED.includes(e.type)) }
    }, async close() {} }
  }
  const pg = createRequire(join(home, 'profiles/web/'))('pg')
  const env = process.env
  if (!env.DSH_SERVE_SESSION_PG_HOST) throw new Error('没有 DSH_SERVE_SESSION_PG_HOST：会话不在 PostgreSQL 里的话用 SOURCE=jsonl')
  const schema = env.DSH_SERVE_SESSION_PG_SCHEMA
  if (schema && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) throw new Error('DSH_SERVE_SESSION_PG_SCHEMA 不是合法的名字')
  const pool = new pg.Pool({ host: env.DSH_SERVE_SESSION_PG_HOST, port: Number(env.DSH_SERVE_SESSION_PG_PORT ?? 5432), database: env.DSH_SERVE_SESSION_PG_DATABASE ?? 'dsh_serve', user: env.DSH_SERVE_SESSION_PG_USER, password: env.DSH_SERVE_SESSION_PG_PASSWORD, max: 2,
    ...(schema ? { options: '-c search_path=' + schema } : {}) })
  return { async load(id) {
    const s = await pool.query('SELECT header, event_count FROM sessions WHERE session_id = $1', [id])
    if (!s.rows[0]) return undefined
    const header = JSON.parse(s.rows[0].header)
    const e = await pool.query(`SELECT data FROM session_events WHERE session_id = $1 AND (${WANTED.map((t) => "data LIKE '{\"type\":\"" + t + "\"%'").join(' OR ')}) ORDER BY seq`, [id])
    const last = await pool.query('SELECT max(seq) AS seq FROM session_events WHERE session_id = $1', [id])
    return { createdAt: header.createdAt, cwd: header.cwd, lastSeq: last.rows[0].seq ?? -1, events: e.rows.map((r) => JSON.parse(r.data)) }
  }, close: () => pool.end() }
}

/** 像工作台那样取会话列表（经登录代理的信任头），看修复有没有生效。只读。 */
async function verify() {
  const port = process.env.DSH_PORT || 3080, key = process.env.DSH_SERVE_PROXY_KEY
  if (!key) throw new Error('没有 DSH_SERVE_PROXY_KEY，取不了工作台的会话列表')
  const { hostname } = await import('node:os')
  const hosts = ['127.0.0.1', process.env.POD_IP, hostname()].filter(Boolean)
  let body
  for (let i = 0; i < 40 && !body; i += 1) {
    for (const h of hosts) {
      try {
        const r = await fetch('http://' + h + ':' + port + '/api/session/list', { method: 'POST', signal: AbortSignal.timeout(20000),
          headers: { 'content-type': 'application/json', 'x-dsh-serve-proxy-auth': key, 'x-dsh-serve-user': 'projcache-repair' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'verify', method: 'session/list', payload: { args: { _request: {} } } }) })
        const text = await r.text()
        if (text.includes('"ok":true')) { body = JSON.parse(text); break }
      } catch { /* 还没起好，或这个地址不通：换下一个 */ }
    }
    if (!body) await new Promise((r) => setTimeout(r, 1500))
  }
  if (!body) throw new Error('取不到工作台的会话列表（dsh 没起好，或端口、信任头不对）')
  const find = (o) => { if (Array.isArray(o) && o[0]?.sessionId) return o; if (o && typeof o === 'object') for (const v of Object.values(o)) { const hit = find(v); if (hit) return hit } }
  const items = find(body) ?? []
  const titleOf = (i) => i.projections?.values?.title
  console.log(JSON.stringify({ mode: 'verify', total: items.length, blank: items.filter((i) => i.blank).length, shownWithoutTitle: items.filter((i) => !i.blank && !titleOf(i)).length }))
  const ws = process.env.WORKSPACE
  if (ws) {
    const mine = items.filter((i) => String(i.cwd ?? '').endsWith(ws)).sort((a, b) => b.updatedAt - a.updatedAt)
    console.log('工作区 ' + ws + '：' + mine.length + ' 个会话，其中空白 ' + mine.filter((i) => i.blank).length + ' 个')
    for (const i of mine.slice(0, 20)) console.log('  ' + new Date(i.updatedAt).toISOString() + ' ' + (i.blank ? '[空白] ' : '') + (titleOf(i) ?? '（没有标题）') + ' ' + i.sessionId)
  }
}

async function main() {
  if (process.env.MODE === 'verify') return verify()
  const home = process.env.DSH_HOME || '/data/dsh'
  const dir = join(home, 'storages/session_projcache/sessions')
  const apply = process.env.MODE === 'apply', only = process.env.ONLY?.split(',').filter(Boolean), limit = Number(process.env.LIMIT ?? Infinity)
  const source = await openSource(process.env.SOURCE ?? 'pg', home)
  const count = { files: 0, otherVersion: 0, stub: 0, repaired: 0, blank: 0, noLog: 0, mismatch: 0, changedMeanwhile: 0, noTitle: 0 }
  const backup = join(home, 'storages', 'projcache-repair-backup-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15))
  const samples = []
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (only && !only.includes(id)) continue
      count.files += 1
      const file = join(dir, name)
      let doc
      try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      if (doc?.version !== CACHE_VERSION) { count.otherVersion += 1; continue }
      if (!isStub(doc)) continue
      count.stub += 1
      const log = await source.load(id)
      if (!log) { count.noLog += 1; continue }
      if (log.createdAt !== doc.record.identity?.createdAt || log.cwd !== doc.record.identity?.cwd) { count.mismatch += 1; continue }
      const rows = buildRows(log.events, log.lastSeq)
      if (!rows) { count.blank += 1; continue }
      if (!rows.title) count.noTitle += 1
      if (count.repaired >= limit) continue
      if (apply) {
        // 查库的这一会儿它可能被加载并由 dsh 自己写过了：重读一遍，不是原来那种形态就不动
        const again = readFileSync(file, 'utf8')
        if (!isStub(JSON.parse(again))) { count.changedMeanwhile += 1; continue }
        mkdirSync(backup, { recursive: true, mode: 0o700 })
        cpSync(file, join(backup, name))
        const next = JSON.parse(again)
        Object.assign(next.record.rows, rows)
        const tmp = file + '.repair-tmp'
        writeFileSync(tmp, JSON.stringify(next), { mode: statSync(file).mode & 0o777 })
        renameSync(tmp, file)
      }
      count.repaired += 1
      if (samples.length < 5) samples.push({ id, cwd: log.cwd, title: rows.title?.val ?? null, lastSeq: log.lastSeq })
    }
  } finally { await source.close() }
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry', dir, ...count, backup: apply && count.repaired ? backup : undefined, samples }, null, 1))
  if (count.otherVersion) console.log('有 ' + count.otherVersion + ' 个缓存文件不是第 ' + CACHE_VERSION + ' 版格式，没有动：这个脚本只在它测过的 dsh 版本上用。')
  console.log(apply ? '已改 ' + count.repaired + ' 个缓存文件；重启 dsh 后生效。回退：把 ' + backup + ' 里的文件拷回 ' + dir + ' 再重启。' : '只统计，没有改任何文件。会修复 ' + count.repaired + ' 个；真的没聊过的 ' + count.blank + ' 个不动。')
}
if (process.env.PROJCACHE_REPAIR_LIB !== '1') await main()
