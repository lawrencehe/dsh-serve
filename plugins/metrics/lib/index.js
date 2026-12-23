/**
 * @dsh-serve/dsh-plugin-metrics：监控流水。说明见本目录 README.md 和仓库 docs/DSH-Serve.md。
 *
 * dsh 的会话日志已经把「说了什么、调了什么、返回了什么」记全了，这里不抄正文，只做三件事：
 *   1. 把能统计的小字段（时间、模型、用量、耗时、工具名、结束原因、报错原文的开头）提成流水，每发生一次记一行；
 *      每行带会话号和事件序号，拿着它能回到会话日志里的那个事件。
 *   2. 记 dsh 没记的：用户、入口、工作台账号、进程采样。
 *   3. 提供查询接口和页面（默认要登录）。
 *   另外包住 llm/stream，把**每一次**模型请求记成 llm 行：会话日志只有 agent 循环里的调用，起标题、压缩、
 *   业务插件自己发的请求只有这一层看得到。包的那一层原样转交每一片，只在旁边读用量和结束帧。
 * 文件：<dir>/metrics-<call|tool|turn|proc|event|llm>-YYYYMMDD.jsonl（UTC+8 日期），<dir>/metrics-cursor.json 记每个会话处理到第几号事件。
 * 只读观察，不改 dsh 的任何行为；自身出错只写 stderr（metrics: 开头），不影响 dsh。
 */
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { SessionTracker, dayOf, llmRow, summarize, userFromCwd } from './util.js'

export const name = 'dsh-serve-metrics'
const KINDS = ['call', 'tool', 'turn', 'proc', 'event', 'llm']
const PAGE = new URL('./page.html', import.meta.url)

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || '/data/dsh'
  const dir = config.dir || join(home, 'logs')
  const route = String(config.route || '/ops-monitor').replace(/\/+$/, '')
  const flushMs = Number(config.flushMs ?? 1000)
  const procIntervalMs = Number(config.procIntervalMs ?? 10_000)
  const retentionDays = Number(config.retentionDays ?? 0)          // 0 = 不清理
  const userDirMarker = config.userDirMarker ?? 'users'
  const longInputTokens = Number(config.longInputTokens ?? 50_000)
  const promptPath = config.promptPath ?? '/api/session/prompt'
  const accountMatchMs = Number(config.accountMatchMs ?? 5000)
  const proxyKey = Buffer.from(process.env[config.proxyKeyEnv || 'DSH_SERVE_PROXY_KEY'] ?? '')
  const pod = hostname()
  let disposed = false
  const warn = (what, e) => console.error('metrics: ' + what, e?.message ?? e)
  const safe = (fn) => (...a) => { try { return fn(...a) } catch (e) { warn('listener', e) } }

  // ---------- 写盘：行先进内存，每 flushMs 一起追加；退出时同步写完 ----------
  const pending = new Map()                 // 文件名 -> 行数组
  const counters = { rows: 0, dropped: 0, backfilled: 0 }
  const fileOf = (kind, t) => join(dir, 'metrics-' + kind + '-' + dayOf(t) + '.jsonl')
  function rec(kind, row) {
    if (disposed) return
    const f = fileOf(kind, row.t)
    if (!pending.has(f)) pending.set(f, [])
    pending.get(f).push(JSON.stringify({ ts: new Date(row.t).toISOString(), pod, ...row }))
    counters.rows += 1
  }
  const cursors = new Map()                 // 会话号 -> 已处理到的事件序号
  let cursorsDirty = false, cursorsSavedAt = 0
  const cursorFile = join(dir, 'metrics-cursor.json')
  try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(cursorFile, 'utf8')))) cursors.set(k, v) } catch (e) { if (e?.code !== 'ENOENT') warn('read cursor', e) }
  const takePending = () => { const batch = [...pending]; pending.clear(); return batch }
  let writing = mkdir(dir, { recursive: true }).catch((e) => warn('mkdir', e))
  function flush() {
    const batch = takePending()
    const saveCursor = cursorsDirty && Date.now() - cursorsSavedAt > 5000
    if (!batch.length && !saveCursor) return writing
    if (saveCursor) { cursorsDirty = false; cursorsSavedAt = Date.now() }
    const snapshot = saveCursor ? JSON.stringify(Object.fromEntries(cursors)) : null
    writing = writing.then(async () => {
      for (const [f, lines] of batch) await appendFile(f, lines.join('\n') + '\n', { mode: 0o640 }).catch((e) => { counters.dropped += lines.length; warn('write', e) })
      if (snapshot !== null) { await writeFile(cursorFile + '.tmp', snapshot, { mode: 0o640 }); await rename(cursorFile + '.tmp', cursorFile) }
    }).catch((e) => warn('flush', e))
    return writing
  }
  function flushSync() {
    try {
      mkdirSync(dir, { recursive: true })
      for (const [f, lines] of takePending()) appendFileSync(f, lines.join('\n') + '\n', { mode: 0o640 })
      writeFileSync(cursorFile, JSON.stringify(Object.fromEntries(cursors)), { mode: 0o640 })
    } catch (e) { warn('final flush', e) }
  }

  // ---------- 工作台账号：提问请求（带登录代理的信任头）和随后出现的用户消息按时间配对 ----------
  const header = (req, k) => { const v = req.headers?.[k]; return Array.isArray(v) ? v[0] : v }
  function accountOf(req) {
    const key = header(req, 'x-dsh-serve-proxy-auth')
    if (typeof key !== 'string' || proxyKey.length < 32) return undefined
    const got = Buffer.from(key)
    if (got.length !== proxyKey.length || !timingSafeEqual(got, proxyKey)) return undefined
    const user = header(req, 'x-dsh-serve-user')
    try { return user ? decodeURIComponent(user) : undefined } catch { return user }
  }
  let prompts = []                          // 最近的工作台提问请求 { t, account }
  ctx.on('webserver/request', (req, res, next) => {
    try {
      if (req.method === 'POST' && String(req.url ?? '').split('?')[0] === promptPath) {
        const account = accountOf(req)
        if (account) { const now = Date.now(); prompts = prompts.filter((p) => now - p.t < 60_000); prompts.push({ t: now, account }) }
      }
    } catch (e) { warn('request', e) }
    return next()
  })
  function matchAccount(t) {
    const near = prompts.filter((p) => p.t <= t + 1000 && t - p.t <= accountMatchMs)
    const names = [...new Set(near.map((p) => p.account))]
    if (names.length !== 1) return { account: null, accountAmbiguous: names.length > 1 || undefined }
    const hit = near.at(-1); prompts = prompts.filter((p) => p !== hit)
    return { account: hit.account }
  }

  // ---------- 会话事件 -> 流水 ----------
  const live = new Map()                    // 会话号 -> { tracker, chain, meta, account }
  function metaOf(session) {
    const h = session.header ?? {}
    return { sid: String(session.id), user: userFromCwd(h.cwd, userDirMarker) ?? null, cwd: h.cwd ?? null, preset: h.agentPreset ?? null, fmt: h.version ?? null, ...(h.parentSession ? { parent: String(h.parentSession) } : {}), ...(h.origin ? { origin: h.origin } : {}) }
  }
  function handle(entry, ev, backfill) {
    for (const [kind, row] of entry.tracker.feed(ev)) {
      if (kind === 'question') { if (!backfill && row.rpc) Object.assign(entry, matchAccount(row.t)); else { entry.account = null; entry.accountAmbiguous = undefined } continue }
      const extra = kind === 'turn' || kind === 'call' || kind === 'tool'
        ? { entry: row.entry ?? entry.tracker.turn?.entry ?? null, account: entry.account ?? null, ...(entry.accountAmbiguous ? { accountAmbiguous: true } : {}) } : {}
      rec(kind, { ...row, ...entry.meta, ...extra, ...(backfill ? { backfill: true } : {}) })
      if (backfill) counters.backfilled += 1
    }
    if (typeof ev.seq === 'number' && ev.seq > (cursors.get(entry.meta.sid) ?? -1)) { cursors.set(entry.meta.sid, ev.seq); cursorsDirty = true }
  }
  /** 第一次见到一个会话：把它「上次处理到的序号」之后、当前事件之前的事件从会话日志补进来 */
  async function catchUp(entry, session, untilSeq) {
    const sid = entry.meta.sid
    const from = Math.max((cursors.get(sid) ?? -1) + 1, Number(session.inheritedEventCount ?? 0))
    if (!(from < untilSeq)) return
    const events = await session.readEvents(from, untilSeq)
    const before = counters.backfilled
    for (const ev of events) handle(entry, ev, true)
    rec('event', { t: Date.now(), type: 'metrics/backfill', ...entry.meta, fromSeq: from, toSeq: untilSeq - 1, rows: counters.backfilled - before })
  }
  ctx.on('session/event', safe((session, ev) => {
    if (disposed || !session?.id || typeof ev?.seq !== 'number') return
    const sid = String(session.id)
    let entry = live.get(sid)
    if (!entry) {
      entry = { tracker: new SessionTracker(), meta: metaOf(session), account: null, chain: Promise.resolve() }
      live.set(sid, entry)
      const until = ev.seq
      entry.chain = catchUp(entry, session, until).catch((e) => warn('backfill ' + sid, e))
    }
    entry.chain = entry.chain.then(() => handle(entry, ev, false)).catch((e) => warn('event ' + sid, e))
  }))
  ctx.on('session/created', safe((session) => { rec('event', { t: Date.now(), type: 'session/created', ...metaOf(session) }) }))
  ctx.on('session/disposed', safe((session) => {
    const sid = String(session?.id), entry = live.get(sid)
    rec('event', { t: Date.now(), type: 'session/disposed', ...(entry?.meta ?? metaOf(session)), ...(entry?.tracker.running ? { midTurn: true } : {}) })
    live.delete(sid)
  }))

  // ---------- 每一次模型请求：包住 llm/stream，原样转交，只在旁边看 ----------
  // 插件可以在处理 llm/stream 时自己再发一次请求（先分类再回答，或者干脆拿内层的结果当回答）。
  // 用 AsyncLocalStorage 认出「在另一次请求里面发起的」：内层没带会话号就沿用外层的；
  // 外层如果只是把内层的用量帧转交出去（自己没有再发请求），标成 relay，汇总时不算一次请求。
  const nesting = new AsyncLocalStorage()
  const sameUsage = (a, b) => !!a && !!b && a.total !== null && a.total > 0 && a.in === b.in && a.cache === b.cache && a.out === b.out && a.total === b.total
  async function* observe(source, info, scope) {
    const it = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()
    let first = null, usage, usageChunk, finish, error, ended = false
    try {
      for (;;) {
        let step
        try { step = await nesting.run(scope, () => it.next()) } catch (e) { ended = true; throw e }
        if (step.done) { ended = true; return step.value }
        const chunk = step.value
        try {
          const type = chunk?.type
          if (type === 'usage') { usage = chunk.usage; usageChunk = chunk }
          else if (type === 'finish') finish = chunk.reason
          else if (first === null) first = Date.now()
        } catch (e) { warn('llm chunk', e) }
        yield chunk
      }
    } catch (e) { error = e; throw e } finally {
      if (!ended) { try { await nesting.run(scope, () => it.return?.()) } catch (e) { warn('llm return', e) } }
      try {
        const row = llmRow(info, { now: Date.now(), first, usage, finish, error })
        if (scope.parent) { row.nested = true; if (info.sidFromOuter) row.sidFromOuter = true; scope.parent.inner.push({ chunk: usageChunk, usage, row }) }
        if (scope.inner.some((k) => (usageChunk && (k.chunk === usageChunk || k.usage === usage)) || sameUsage(k.row, row))) row.relay = true
        const entry = row.sid ? live.get(row.sid) : undefined
        let meta = entry?.meta
        if (!meta && row.sid) { const s = ctx.get('sessions')?.get(row.sid); if (s) meta = metaOf(s) }
        rec('llm', { ...row, ...(meta ?? {}), ...(entry ? { entry: entry.tracker.turn?.entry ?? null, account: entry.account ?? null } : {}) })
      } catch (e) { warn('llm row', e) }
    }
  }
  ctx.on('llm/stream', (options, next) => {
    if (disposed) return next()
    let info, scope
    try {
      const parent = nesting.getStore() ?? null
      const own = options?.sessionId ? String(options.sessionId) : null
      info = { t0: Date.now(), provider: options?.provider, model: options?.model, purpose: options?.purpose, sid: own ?? parent?.sid ?? null, sidFromOuter: !own && !!parent?.sid }
      scope = { sid: info.sid, parent, inner: [] }
    } catch (e) { warn('llm options', e); return next() }
    return observe(nesting.run(scope, () => next()), info, scope)
  }, { global: true })

  // ---------- 进程采样 ----------
  const eld = monitorEventLoopDelay({ resolution: 10 }); eld.enable()
  let elu = performance.eventLoopUtilization(), cpu = process.cpuUsage(), cpuAt = performance.now(), throttled = null
  const cg = (f) => { try { return readFileSync('/sys/fs/cgroup/' + f, 'utf8').trim() } catch { return null } }
  const mb = (n) => Math.round(n / 1048576)
  const sample = safe(() => {
    const now = performance.now(), c = process.cpuUsage(cpu), u = performance.eventLoopUtilization(elu), m = process.memoryUsage()
    const memCur = Number(cg('memory.current')), memMaxRaw = cg('memory.max'), memMax = memMaxRaw && memMaxRaw !== 'max' ? Number(memMaxRaw) : null
    const thr = Number(/nr_throttled (\d+)/.exec(cg('cpu.stat') ?? '')?.[1] ?? NaN)
    let sessions = null
    try { sessions = ctx.get('sessions')?.list().length ?? null } catch { sessions = null }
    rec('proc', { t: Date.now(), cpu: +((c.user + c.system) / 1000 / (now - cpuAt)).toFixed(3), elu: +u.utilization.toFixed(3),
      eldP50: +(eld.percentile(50) / 1e6).toFixed(1), eldP99: +(eld.percentile(99) / 1e6).toFixed(1), eldMax: +(eld.max / 1e6).toFixed(1),
      heap: mb(m.heapUsed), rss: mb(m.rss), mem: memCur ? mb(memCur) : null, memMax: memMax ? mb(memMax) : null, memPct: memCur && memMax ? +(memCur / memMax * 100).toFixed(1) : null,
      throttled: Number.isFinite(thr) && throttled !== null ? thr - throttled : null,
      sessions, tracked: live.size, running: [...live.values()].filter((e) => e.tracker.running).length, uptimeSec: Math.round(process.uptime()), rows: counters.rows, dropped: counters.dropped })
    if (Number.isFinite(thr)) throttled = thr
    eld.reset(); elu = performance.eventLoopUtilization(); cpu = process.cpuUsage(); cpuAt = now
  })

  // ---------- 读流水（查询接口用）：按天读文件，已读过且大小没变的用缓存 ----------
  const cache = new Map()                   // 文件 -> { size, rows }
  async function readKind(kind, from, to) {
    await flush()
    const out = []
    for (let d = from; dayOf(d) <= dayOf(to); d += 86400_000) {
      const f = fileOf(kind, d)
      const st = await stat(f).catch(() => null)
      if (!st) continue
      let hit = cache.get(f)
      if (!hit || hit.size !== st.size) {
        const rows = []
        for (const line of (await readFile(f, 'utf8')).split('\n')) { if (!line) continue; try { rows.push(JSON.parse(line)) } catch { /* 写到一半的行：下次再读 */ } }
        hit = { size: st.size, rows }; cache.set(f, hit)
        if (cache.size > 200) cache.delete(cache.keys().next().value)
      }
      for (const r of hit.rows) if (r.t >= from && r.t < to) out.push(r)
    }
    return out
  }

  // ---------- 查询接口和页面 ----------
  const send = (res, status, body, type = 'application/json; charset=utf-8') => { const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)); res.writeHead(status, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'no-store' }); res.end(buf) }
  async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.slice(route.length).replace(/\/+$/, '') || '/', q = url.searchParams
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' })
      const now = Date.now(), to = Number(q.get('to')) || now, from = Number(q.get('from')) || to - 3600_000
      if (!(from < to) || to - from > 92 * 86400_000) return send(res, 400, { error: 'bad time range (max 92 days)' })
      if (path === '/') return send(res, 200, await readFile(PAGE, 'utf8'), 'text/html; charset=utf-8')
      if (path === '/api/summary') {
        const [call, tool, turn, proc, event, llm] = await Promise.all(KINDS.map((k) => readKind(k, from, to)))
        const span = to - from, bucketMs = Number(q.get('bucket')) || (span <= 2 * 3600_000 ? 60_000 : span <= 2 * 86400_000 ? 300_000 : span <= 14 * 86400_000 ? 3600_000 : 6 * 3600_000)
        return send(res, 200, { pod, now, ...summarize({ call, tool, turn, proc, event, llm }, { from, to, bucketMs, longInputTokens }) })
      }
      if (path === '/api/rows') {
        const kind = q.get('kind')
        if (!KINDS.includes(kind)) return send(res, 400, { error: 'kind must be one of ' + KINDS.join(', ') })
        const sid = q.get('sid'), user = q.get('user'), limit = Math.min(Number(q.get('limit')) || 2000, 20000)
        let rows = await readKind(kind, from, to)
        if (sid) rows = rows.filter((r) => r.sid === sid)
        if (user) rows = rows.filter((r) => r.user === user || r.account === user)
        return send(res, 200, { kind, from, to, count: rows.length, rows: rows.slice(-limit) })
      }
      if (path === '/api/event') {
        // 正文不在流水里：按（会话号, 序号）从会话日志现取。只取得到当前在内存里的会话；别的到工作台的运行轨迹里看。
        const sid = q.get('sid'), seq = Number(q.get('seq'))
        const session = sid ? ctx.get('sessions')?.get(sid) : undefined
        if (!session || !Number.isInteger(seq) || seq < 0) return send(res, 404, { error: 'session not loaded', sid })
        const [event] = await session.readEvents(seq, seq + 1)
        if (!event) return send(res, 404, { error: 'no such event', sid, seq })
        const text = JSON.stringify(event)
        return send(res, 200, text.length > 1_000_000 ? { sid, seq, truncated: true, head: text.slice(0, 1_000_000) } : { sid, seq, event })
      }
      return send(res, 404, { error: 'not found' })
    } catch (e) { warn('http', e); if (!res.headersSent) send(res, 500, { error: String(e?.message ?? e) }) }
  }
  ctx.inject(['webServer'], (wctx) => {
    // auth 不写：默认 required，要登录了才看得到
    wctx.effect(() => wctx.webServer.register({ kind: 'prefix', path: route, handler }), 'metrics: routes')
  })

  // ---------- 保留期清理（retentionDays = 0 不清） ----------
  const prune = safe(async () => {
    if (!(retentionDays > 0)) return
    const cutoff = dayOf(Date.now() - retentionDays * 86400_000)
    for (const f of await readdir(dir).catch(() => [])) {
      const m = /^metrics-[a-z]+-(\d{8})\.jsonl$/.exec(f)
      if (m && m[1] < cutoff) { await unlink(join(dir, f)).catch(() => {}); rec('event', { t: Date.now(), type: 'metrics/pruned', file: f }) }
    }
  })

  rec('event', { t: Date.now(), type: 'metrics/start', dsh: process.env.DSH_VERSION ?? null, node: process.version, pid: process.pid, cursors: cursors.size })
  ctx.effect(() => {
    const timers = [setInterval(() => { flush() }, flushMs), setInterval(sample, procIntervalMs), setInterval(prune, 86400_000), setTimeout(prune, 60_000)]
    for (const t of timers) t.unref?.()
    return () => {
      for (const t of timers) { clearInterval(t); clearTimeout(t) }
      rec('event', { t: Date.now(), type: 'metrics/stop', rows: counters.rows, dropped: counters.dropped, uptimeSec: Math.round(process.uptime()) })
      disposed = true
      eld.disable()
      flushSync()
    }
  }, 'metrics: timers and final flush')
}
