/**
 * @dsh-serve/dsh-plugin-ops-log：把 dsh 容器的「运维日志」落到云盘（区别于会话日志，
 * 方案见仓库 docs/）。dsh 自己的日志只在进程内存里保留 1000 条、不输出到容器日志，这个插件补上：
 *   A log      ctx.logger 出口：dsh 和各插件 info 及以上的日志（启动前已产生的从内存缓冲里补记）
 *   B status   插件状态变化（启用 / 失败 / 停用 / 卸载），失败带错误原文
 *   C plugin   插件管理：安装 / 升级 / 卸载 / 启停，及 pnpm 输出
 *   D config   配置保存（网页设置等改动）
 *   E preset   预设状态巡检：可用 ↔ 不可用的变化及原因
 *   F file     profile 文件快照：cordis.patch.yml / package.json / cordis.yml 改了哪几行（含 kubectl exec 直接改的）
 *   G request  每个 HTTP 请求和 WebSocket 连接：账号（登录代理的 X-DSH-Serve-User，校验信任头）、IP、方法、路径、状态、耗时
 *   H boot     启动 / 停止记录：dsh 版本、各插件安装来源和版本、文件哈希、启动时各插件状态
 *   I alert    告警：日志里出现「已知会出事」的内容时记一条、写 stderr、可选地推到 webhook（规则见 lib/util.js 的 DEFAULT_ALERT_RULES）
 * 写 <dir>/ops-YYYYMMDD.jsonl（SGT 日期），每行一条 JSON；口令类内容打码，单条截断 10KB；超过 retentionDays 的文件每天清理。
 *   K issues   平台问题：error 日志、插件加载失败、预设不可用、告警合并成问题，接口 /dsh-serve/issues，界面在 lib/client.js
 *   J guard    会话投影守卫：插件把投影状态写坏时当场纠正并点名（lib/projection-guard.js）
 * 除了 J，只读观察，不改 dsh 的任何行为；自身出错只写 stderr，不影响 dsh。J 站在主流程上，规矩见 README「会话投影守卫」。
 */
import { appendFile, mkdir, readdir, unlink, readFile, writeFile } from 'node:fs/promises'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, watch } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { sgtDay, redact, clip, formatArgs, safeJson, lineDiff, cleanUrl, compileAlertRules, createAlertTracker, alertText } from './util.js'
import { installGuard } from './projection-guard.js'
import { createIssueBoard } from './issues.js'

export const name = 'dsh-serve-ops-log'
export const ISSUES_PATH = '/dsh-serve/issues'

const STATE = { 0: 'inactive', 1: 'loading', 2: 'active', 3: 'failed', 4: 'disposed' }
const WATCHED = ['cordis.patch.yml', 'package.json', 'cordis.yml', 'pnpm-lock.yaml']
const HASH_ONLY = new Set(['pnpm-lock.yaml'])

export function apply(ctx, config = {}) {
  const dir = config.dir || '/data/dsh/logs'
  const retentionDays = Number(config.retentionDays ?? 60)
  const presetIntervalMs = Number(config.presetIntervalMs ?? 60000)
  const home = process.env.DSH_HOME || '/data/dsh'
  const profileDir = config.profileDir || join(home, 'profiles', 'web')
  const proxyKey = Buffer.from(process.env[config.proxyKeyEnv || 'DSH_SERVE_PROXY_KEY'] ?? '')
  const pod = hostname()
  let disposed = false

  // ---------- 写盘：串行追加，出错只写 stderr ----------
  // ---------- K 平台问题：error 日志、插件加载失败、预设不可用、告警，合并成一条条问题给工作台的显示框（lib/issues.js、lib/client.js） ----------
  const bootTs = Date.now()
  const issueRetainMs = Number(config.issueRetainHours ?? 48) * 3600_000
  const board = createIssueBoard({ retainMs: issueRetainMs })
  let tail = mkdir(dir, { recursive: true }).catch(e => console.error('ops-log: mkdir', e.message))
  function rec(source, event, fields = {}, ts = Date.now()) {
    const record = { ts: new Date(ts).toISOString(), source, event, pod, ...fields }
    try { board.add(record, ts < bootTs) } catch (e) { console.error('ops-log: issue board', e?.message) }
    const line = JSON.stringify(record)
    const file = join(dir, 'ops-' + sgtDay(ts) + '.jsonl')
    tail = tail.then(() => appendFile(file, line + '\n', { mode: 0o640 })).catch(e => console.error('ops-log: write', e.message))
    return tail
  }
  const safe = (fn) => (...a) => { try { return fn(...a) } catch (e) { console.error('ops-log:', e?.message) } }

  // ---------- 小工具 ----------
  const entries = () => { try { return [...(ctx.loader?.entries?.() ?? [])] } catch { return [] } }
  const entryOf = (fiber) => entries().find(e => e.fiber === fiber)
  const errOf = (fiber) => { const e = fiber?._error; return e ? clip(redact(String(e.stack || e.message || e)), 4096) : undefined }
  const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
  // 启动记录里列出这些 scope 下已装的包和版本（服务化插件和业务插件各一个 scope）
  const packageScopes = Array.isArray(config.packageScopes) && config.packageScopes.length ? config.packageScopes : ['@dsh-serve']
  function installedPackages() {
    const out = {}
    for (const scope of packageScopes) {
      const base = join(profileDir, 'node_modules', scope)
      try {
        for (const d of readdirSync(base)) {
          try { out[scope + '/' + d] = JSON.parse(readFileSync(join(base, d, 'package.json'), 'utf8')).version } catch {}
        }
      } catch {}
    }
    return out
  }
  function profileDeps() {
    try { return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dependencies ?? {} } catch { return {} }
  }

  // ---------- H 启动记录 + A 补记启动前的内存日志 ----------
  const fileState = new Map()
  for (const f of WATCHED) { try { fileState.set(f, readFileSync(join(profileDir, f), 'utf8')) } catch { fileState.set(f, undefined) } }
  rec('boot', 'start', {
    dsh: process.env.DSH_VERSION, node: process.version, pid: process.pid, uptimeSec: Math.round(process.uptime()),
    profileDir, dependencies: profileDeps(), installed: installedPackages(),
    files: Object.fromEntries([...fileState].map(([f, s]) => [f, s === undefined ? null : sha(s)])),
  })
  // ---------- J 会话投影守卫：插件把投影状态写坏时当场纠正并点名（lib/projection-guard.js，站在主流程上） ----------
  if (config.projectionGuard !== false) {
    ctx.inject(['sessionData'], (gctx) => {
      const reported = new Map()   // 投影 + 字段 → 次数；同一处只报一次
      const report = (key, path, error) => {
        const id = String(key) + (path === null ? ' !' : ' ' + path)
        const n = (reported.get(id) ?? 0) + 1
        reported.set(id, n)
        if (n > 1) return
        if (path === null) gctx.logger.error('ops-log: 会话投影守卫处理 ' + JSON.stringify(key) + ' 时自己出错，这一次原样放过：' + String(error?.stack ?? error))
        else gctx.logger.error('ops-log: 会话投影 ' + JSON.stringify(key) + ' 的状态里有值为 undefined 的字段 ' + JSON.stringify(path) + '，已替它去掉。'
          + '不去掉的话 dsh 会拒写这个会话的整份投影缓存，重启后会话从工作台列表里消失。请让注册这个投影的插件改成 null 或不写这个键。')
      }
      gctx.effect(() => {
        try { return installGuard(gctx.sessionData, safe(report)) } catch (e) { gctx.logger.error('ops-log: 会话投影守卫没装上：' + String(e?.message ?? e)); return () => {} }
      }, 'ops-log: projection guard')
    })
  }

  // ---------- I 告警：没人会主动翻日志，所以「已知会出事」的日志要主动报出来 ----------
  const compiled = compileAlertRules(config.alertRules)
  for (const e of compiled.errors) { console.error('ops-log: alert rule', e); rec('alert', 'rule-error', { error: e }) }
  const alertRepeatMs = Number(config.alertRepeatMs ?? 3600_000)
  const tracker = createAlertTracker(compiled.rules, { repeatMs: alertRepeatMs })
  // webhook 地址里通常带口令：只从环境变量读，不写进配置文件，也不进任何日志
  const webhook = process.env[config.alertWebhookEnv || 'DSH_SERVE_ALERT_WEBHOOK_SECRET'] || ''
  function raise(alerts) {
    for (const a of alerts) {
      const text = alertText(a, pod)
      console.error('ops-log: ALERT ' + text.replaceAll('\n', ' | '))
      rec('alert', a.event, { rule: a.rule, title: a.title, hint: a.hint, count: a.count, total: a.total, subjects: a.subjects, since: a.since, sample: a.sample })
      if (!webhook) continue
      fetch(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ text, source: 'dsh-serve-ops-log', pod, ...a }) })
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status) })
        .catch((e) => { console.error('ops-log: alert webhook', e?.message); rec('alert', 'webhook-error', { rule: a.rule, error: String(e?.message ?? e) }) })
    }
  }
  const watchLog = safe((m, message) => raise(tracker.feed({ logger: m.name, message, ts: m.ts ?? Date.now() })))
  ctx.effect(() => {
    const t = setInterval(safe(() => raise(tracker.tick())), Math.max(1000, Math.min(alertRepeatMs, 60000)))
    t.unref?.()
    return () => clearInterval(t)
  }, 'ops-log: alert tick')

  const buffered = Array.isArray(ctx.logger?.buffer) ? [...ctx.logger.buffer] : []
  for (const m of buffered) {
    if ((m.level ?? 2) > 2) continue
    const message = clip(redact(formatArgs(m.args)))
    rec('log', m.type, { logger: m.name, replayed: true, message }, m.ts ?? Date.now())
    watchLog(m, message)
  }
  // 启动时各插件状态：只记顶层条目，失败的带原因
  setTimeout(safe(() => {
    if (disposed) return
    const rows = entries().map(e => ({ id: e.options?.id, name: e.options?.name, disabled: !!e.disabled,
      state: e.fiber ? (STATE[e.fiber.state] ?? e.fiber.state) : 'not-started', error: errOf(e.fiber) }))
    rec('boot', 'plugins', { count: rows.length, failed: rows.filter(r => r.state === 'failed').length, rows })
  }), 5000).unref?.()

  // ---------- A 日志出口 ----------
  ctx.logger.exporter({
    levels: { default: 2 },
    export: safe((m) => {
      const message = clip(redact(formatArgs(m.args)))
      rec('log', m.type, { logger: m.name, message }, m.ts ?? Date.now())
      watchLog(m, message)
    }),
  })

  // ---------- B 插件状态 ----------
  ctx.on('internal/status', safe((fiber, old) => {
    const entry = entryOf(fiber)
    if (fiber.state !== 3 && !entry) return          // 只记顶层条目和任何失败，避免每个会话的内部挂载刷屏
    rec('status', STATE[fiber.state] ?? String(fiber.state), {
      plugin: fiber.name, entry: entry?.options?.id, from: STATE[old] ?? String(old), error: errOf(fiber),
    })
  }))

  // ---------- C 插件管理 ----------
  ctx.on('plugin-manager/operation', safe((op) => { rec('plugin', 'operation', { detail: JSON.parse(safeJson(op, 4096)) }) }))
  ctx.on('plugin-manager/install-state', safe((s) => { rec('plugin', 'install-state', { detail: JSON.parse(safeJson(s, 2048)) }) }))
  ctx.on('plugin-manager/update-state', safe((s) => { rec('plugin', 'update-state', { detail: JSON.parse(safeJson(s, 2048)) }) }))
  ctx.on('plugin-manager/install-log', safe((l) => {
    rec('plugin', 'install-log', { requestId: l?.requestId, stream: l?.stream, exitCode: l?.exitCode,
      argv: l?.argv && safeJson(l.argv, 1024), text: clip(redact(String(l?.text ?? '')), 8192) })
  }))
  ctx.on('plugin-manager/changed', safe((c) => { rec('plugin', 'changed', { reason: c?.reason }) }))

  // ---------- C2 插件离线包（plugin-pack）：谁在什么时候上传、安装、退回了哪个包，成没成 ----------
  // plugin-pack 把它的每条操作记录作为事件发出来；装上、退回的结果是 event=result（带 ok、插件清单、原因）
  ctx.on('dsh-serve/plugin-pack', safe((r) => {
    if (!r || typeof r !== 'object') return
    const { ts: _ts, event, by, instance: _instance, ...detail } = r
    rec('plugin-pack', String(event ?? 'unknown'), { user: by ?? null, ...JSON.parse(safeJson(detail, 4096)) })
  }))

  // ---------- D 配置保存 ----------
  ctx.on('internal/commit', safe((fiber, cfg) => {
    rec('config', 'commit', { plugin: fiber?.name, entry: entryOf(fiber)?.options?.id, config: safeJson(cfg, 4096) })
  }))

  // ---------- E 预设巡检 ----------
  ctx.inject(['agentPresets'], (pctx) => {
    let last = new Map(), first = true, busy = false
    const poll = safe(async () => {
      if (busy || disposed) return
      busy = true
      try {
        const rows = await pctx.agentPresets.list()
        const now = new Map(rows.map(r => [r.id, r.broken ? clip(redact(String(r.broken)), 4096) : null]))
        if (first) rec('preset', 'snapshot', { presets: rows.map(r => ({ id: r.id, ok: !r.broken, broken: now.get(r.id) ?? undefined })) })
        else {
          for (const [id, b] of now) {
            if (!last.has(id)) rec('preset', 'added', { preset: id, ok: !b, broken: b ?? undefined })
            else if (last.get(id) !== b) rec('preset', b ? 'broken' : 'recovered', { preset: id, broken: b ?? undefined, before: last.get(id) ?? undefined })
          }
          for (const id of last.keys()) if (!now.has(id)) rec('preset', 'removed', { preset: id })
        }
        last = now; first = false
      } catch (e) { rec('preset', 'poll-error', { error: clip(redact(String(e?.stack || e)), 2048) }) }
      finally { busy = false }
    })
    pctx.effect(() => {
      const t0 = setTimeout(poll, 15000), t = setInterval(poll, presetIntervalMs)
      return () => { clearTimeout(t0); clearInterval(t) }
    }, 'ops-log: preset poll')
  })

  // ---------- F 文件快照 ----------
  const snapDir = join(dir, '.snapshots')
  const fileChanged = async (f, why) => {
    let now
    try { now = await readFile(join(profileDir, f), 'utf8') } catch { now = undefined }
    const before = fileState.get(f)
    if (now === before) return
    fileState.set(f, now)
    const d = HASH_ONLY.has(f) ? undefined : lineDiff(before, now)
    rec('file', now === undefined ? 'deleted' : before === undefined ? 'created' : 'changed', {
      file: f, why, before: before === undefined ? null : sha(before), after: now === undefined ? null : sha(now),
      removed: d?.removed.slice(0, 200), added: d?.added.slice(0, 200),
    })
    if (now !== undefined && !HASH_ONLY.has(f)) await writeFile(join(snapDir, f), now, { mode: 0o600 }).catch(() => {})
  }
  // 和上次保存的快照比：dsh 没在跑（或本插件没装）期间被改过的也能记下
  tail = tail.then(async () => {
    await mkdir(snapDir, { recursive: true, mode: 0o700 })
    for (const f of WATCHED) {
      if (HASH_ONLY.has(f)) continue
      const cur = fileState.get(f)
      let prev
      try { prev = await readFile(join(snapDir, f), 'utf8') } catch { prev = undefined }
      if (prev !== undefined && cur !== prev) {
        const d = lineDiff(prev, cur)
        rec('file', 'changed', { file: f, why: 'since-last-snapshot', before: sha(prev), after: cur === undefined ? null : sha(cur),
          removed: d.removed.slice(0, 200), added: d.added.slice(0, 200) })
      }
      if (cur !== undefined) await writeFile(join(snapDir, f), cur, { mode: 0o600 })
    }
  }).catch(e => console.error('ops-log: snapshot', e.message))
  ctx.effect(() => {
    const timers = new Map()
    let w
    try {
      w = watch(profileDir, (type, f) => {
        if (!f || !WATCHED.includes(String(f))) return
        clearTimeout(timers.get(f))
        timers.set(f, setTimeout(() => { fileChanged(String(f), 'watch').catch(() => {}) }, 500))
      })
      w.on('error', e => console.error('ops-log: watch', e.message))
    } catch (e) { rec('file', 'watch-error', { error: String(e?.message) }) }
    return () => { w?.close(); for (const t of timers.values()) clearTimeout(t) }
  }, 'ops-log: profile watch')

  // ---------- G 请求与连接 ----------
  const header = (req, k) => { const v = req.headers?.[k]; return Array.isArray(v) ? v[0] : v }
  function who(req) {
    const key = header(req, 'x-dsh-serve-proxy-auth')
    if (typeof key === 'string' && proxyKey.length >= 32) {
      const got = Buffer.from(key)
      if (got.length === proxyKey.length && timingSafeEqual(got, proxyKey)) {
        let user = header(req, 'x-dsh-serve-user')
        try { user = user ? decodeURIComponent(user) : undefined } catch {}
        return { user, auth: 'proxy' }
      }
      return { auth: 'proxy-key-mismatch' }
    }
    const a = header(req, 'authorization')
    if (typeof a === 'string' && /^bearer /i.test(a)) return { auth: 'bearer' }
    if (/(^|;\s*)dsh[^=]*=/.test(String(header(req, 'cookie') ?? ''))) return { auth: 'cookie' }
    return { auth: 'none' }
  }
  const ipOf = (req) => String(header(req, 'x-forwarded-for') ?? '').split(',')[0].trim() || req.socket?.remoteAddress
  ctx.on('webserver/request', (req, res, next) => {
    try {
      const t0 = Date.now(), id = who(req), path = cleanUrl(req.url ?? '/'), method = req.method
      let done = false
      const end = (how) => {
        if (done) return; done = true
        rec('request', 'http', { method, path, status: res.statusCode, ms: Date.now() - t0, ...id, ip: ipOf(req),
          ...(how === 'close' && !res.writableEnded ? { aborted: true } : {}), ua: clip(String(header(req, 'user-agent') ?? ''), 200) }, t0)
      }
      res.once('finish', () => end('finish'))
      res.once('close', () => end('close'))
    } catch (e) { console.error('ops-log: request', e?.message) }
    return next()
  })
  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => {
      const srv = wctx.webServer?.server
      if (!srv?.on) { rec('request', 'no-upgrade-hook', {}); return () => {} }
      const onUpgrade = safe((req, socket) => {
        const t0 = Date.now(), id = who(req), path = cleanUrl(req.url ?? '/'), ip = ipOf(req)
        rec('request', 'ws-open', { path, ...id, ip }, t0)
        socket.once('close', () => rec('request', 'ws-close', { path, ...id, ip, ms: Date.now() - t0 }))
      })
      srv.on('upgrade', onUpgrade)
      return () => srv.off('upgrade', onUpgrade)
    }, 'ops-log: upgrade hook')
  })

  // ---------- K 平台问题：重启后从运维日志重建，再提供清单接口 ----------
  // 只取本次启动之前、保留期之内的记录；启动之后的由 rec 实时送进来，两边不重复
  const WANTED = ['"source":"log","event":"error"', '"source":"status"', '"source":"preset"', '"source":"alert"']
  const rebuilt = (async () => {
    const days = new Set()
    for (let t = bootTs - issueRetainMs; t <= bootTs + 86400_000; t += 86400_000) days.add(sgtDay(Math.min(t, bootTs)))
    for (const day of [...days].sort()) {
      let text
      try { text = await readFile(join(dir, 'ops-' + day + '.jsonl'), 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        if (!WANTED.some((w) => line.includes(w))) continue
        let r
        try { r = JSON.parse(line) } catch { continue }
        const ts = Date.parse(r.ts)
        if (ts < bootTs && ts >= bootTs - issueRetainMs) board.add(r, true)
      }
    }
  })().catch((e) => console.error('ops-log: issue rebuild', e?.message))
  if (config.issuesPanel !== false) {
    ctx.inject(['webServer'], (wctx) => {
      // auth 不写：默认 required，登录了才看得到
      wctx.effect(() => wctx.webServer.register({ kind: 'exact', path: ISSUES_PATH, async handler(req, res) {
        const ok = req.method === 'GET' || req.method === 'HEAD'
        if (ok) await rebuilt
        const items = ok ? board.list() : []
        const body = Buffer.from(JSON.stringify(ok ? { now: new Date().toISOString(), pod, retainHours: issueRetainMs / 3600_000, total: items.length, active: items.filter((i) => i.active).length, items } : { error: 'method not allowed' }))
        res.writeHead(ok ? 200 : 405, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
        res.end(body)
      } }), 'ops-log: issues route')
    })
  }

  // ---------- 保留期清理 ----------
  const prune = safe(async () => {
    const cutoff = sgtDay(Date.now() - retentionDays * 86400_000)
    for (const f of await readdir(dir).catch(() => [])) {
      const m = /^ops-(\d{8})\.jsonl$/.exec(f)
      if (m && m[1] < cutoff) { await unlink(join(dir, f)).catch(() => {}); rec('boot', 'pruned', { file: f }) }
    }
  })
  ctx.effect(() => {
    const t0 = setTimeout(prune, 60000), t = setInterval(prune, 86400_000)
    return () => { clearTimeout(t0); clearInterval(t) }
  }, 'ops-log: prune')

  ctx.effect(() => () => {
    disposed = true
    // 停止记录同步写：进程马上要退出，排在异步队列里的写入来不及落盘就丢了
    const ts = Date.now()
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'ops-' + sgtDay(ts) + '.jsonl'), JSON.stringify({ ts: new Date(ts).toISOString(), source: 'boot', event: 'stop', pod, uptimeSec: Math.round(process.uptime()) }) + '\n', { mode: 0o640 })
    } catch (e) { console.error('ops-log: stop record', e?.message) }
  }, 'ops-log: stop record')
}
