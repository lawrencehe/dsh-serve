/**
 * metrics 插件的纯函数：从会话事件里提取流水、报错分类、汇总。不依赖 dsh，单元测试直接测这里。
 * 流水只放「能统计的小字段」和指回会话日志的键（会话号 + 事件序号），不放正文。
 */

/** 按 UTC+8 的日期切文件，和 ops-log 一致，不随容器时区变 */
export const dayOf = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
export const clip = (s, n = 300) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s }
const SECRET = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|(?:api[_-]?key|token|secret|password)["'=:\s]+[^\s"',}]{6,})/gi
export const redact = (s) => String(s ?? '').replace(SECRET, '***')

/** 工作目录里 /<marker>/ 后面那一段就是用户，例如 /workspace/users/alice → alice；不是这种目录返回 undefined */
export function userFromCwd(cwd, marker = 'users') {
  if (typeof cwd !== 'string' || !marker) return undefined
  const parts = cwd.split('/').filter(Boolean)
  const i = parts.lastIndexOf(marker)
  return i >= 0 && parts[i + 1] ? parts[i + 1] : undefined
}

const CLASSES = [
  ['arrears', /arrearage|overdue|in good standing|insufficient[_ ]?(balance|quota|funds)|欠费|余额不足|billing/i],
  ['rate_limit', /\b429\b|rate.?limit|too many requests|throttl|限流|quota exceeded/i],
  ['context', /context.?(length|window)|maximum context|too (long|large)|max.?tokens.*exceed|上下文.*(超|过长)/i],
  ['auth', /\b401\b|unauthori[sz]ed|invalid.?api.?key|incorrect api key|authentication/i],
  ['blocked', /\b403\b|forbidden|waf|拦截|content.?(filter|policy)|inspection|sensitive|risk/i],
  ['timeout', /time.?out|timed out|etimedout|超时|deadline/i],
  ['network', /econnreset|econnrefused|enotfound|eai_again|socket hang up|fetch failed|network|terminated|connection (closed|error)/i],
  ['server', /\b5\d\d\b|internal server error|bad gateway|service unavailable|overloaded/i],
]
/** 模型或回答报错的分类：欠费、限流、上下文超长、鉴权、被拦截、超时、网络、服务端、其他 */
export function classifyError(text, status) {
  const s = String(text ?? '')
  if (status === 429) return 'rate_limit'
  for (const [name, re] of CLASSES) if (re.test(s)) return name
  if (status === 401) return 'auth'
  if (status === 403) return 'blocked'
  if (typeof status === 'number' && status >= 500) return 'server'
  return 'other'
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
/**
 * 用量分开记：直接输入、缓存命中、缓存写入、输出、思考、总量、核对差。供应商没给的记 null，不记 0。
 * 核对差 = 总量 −（直接输入 + 缓存命中 + 缓存写入 + 输出），不为 0 说明这个供应商的口径和我们理解的不一样。
 */
export function usageOf(u) {
  if (!u || typeof u !== 'object') return { in: null, cache: null, cacheWrite: null, out: null, reasoning: null, total: null, diff: null }
  const r = { in: num(u.inputTokens), cache: num(u.cacheReadTokens), cacheWrite: num(u.cacheWriteTokens), out: num(u.outputTokens), reasoning: num(u.reasoningTokens), total: num(u.totalTokens) }
  r.diff = r.total === null || r.in === null || r.out === null ? null : r.total - (r.in + (r.cache ?? 0) + (r.cacheWrite ?? 0) + r.out)
  return r
}

/** 一次模型调用的分片记录里，第一片正文 / 思考 / 工具调用出现的时间；没有内容片返回 null */
export function firstContentTime(stream) {
  for (const f of Array.isArray(stream) ? stream : []) {
    if (f?.type === 'chunk') { const k = f.chunk?.type; if (k && k !== 'usage' && k !== 'finish') return num(f.time) }
    else if (typeof f?.time0 === 'number') return f.time0
    else if (f?.type && typeof f.time === 'number') return f.time
  }
  return null
}
/** 分片记录最后的结束帧：结束原因、报错、供应商的响应号 */
export function finishOf(stream) {
  const list = Array.isArray(stream) ? stream : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const c = list[i]?.chunk
    if (list[i]?.type === 'chunk' && c?.type === 'finish') {
      const resp = c.replayState?.response
      return { kind: c.reason?.kind ?? null, failure: c.reason?.failure ?? c.reason?.error ?? null, responseId: resp?.responseId ?? null, stopReason: resp?.stopReason ?? null }
    }
  }
  return { kind: null, failure: null, responseId: null, stopReason: null }
}
const bytes = (v) => { try { return Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v ?? '')) } catch { return null } }
const textOf = (content) => (Array.isArray(content) ? content.map((p) => p?.text ?? '').join('\n') : String(content ?? ''))

/**
 * 一次模型请求（llm/stream 包住的那一层）结束后出的行。会话日志只记 agent 循环里的调用，
 * 起标题、压缩、业务插件自己发的请求（分类、改写等）不在里面，要靠这一层才数得全。
 * info: { t0, provider, model, purpose, sid }；first: 第一片内容的时间；usage / finish: 流里见到的最后一帧；error: 流抛出的错。
 */
export function llmRow(info, { now, first, usage, finish, error }) {
  const u = usageOf(usage), failure = finish?.kind === 'error' ? finish.failure ?? finish.error ?? {} : null
  const text = error ? redact(error?.failure?.message ?? error?.message ?? String(error)) : failure ? redact(failure.message ?? JSON.stringify(failure)) : null
  const status = error?.failure?.status ?? error?.status ?? failure?.status ?? null
  const ok = !error && !!finish && finish.kind !== 'error'
  return { t: now, t0: info.t0, ms: Math.max(0, now - info.t0), firstMs: first === null || first === undefined ? null : Math.max(0, first - info.t0), sid: info.sid ?? null, provider: info.provider ?? null, model: info.model ?? null, purpose: info.purpose ?? null,
    ok, stop: finish?.kind ?? null, in: u.in, cache: u.cache, cacheWrite: u.cacheWrite, out: u.out, reasoning: u.reasoning, total: u.total, diff: u.diff,
    ...(ok ? {} : { errClass: text ? classifyError(text, status) : 'incomplete', err: text ? clip(text) : null, status }) }
}

/**
 * 一个会话的状态机：喂会话事件，吐流水行 [kind, row]。kind 是 call / tool / turn / event。
 * 行里的 seq 是产生这一行的那个会话事件的序号，t 是那个事件自带的时间（毫秒）。
 */
export class SessionTracker {
  constructor() { this.ctx = {}; this.turn = null; this.pendingQ = null; this.stepT = new Map(); this.callT0 = new Map(); this.attempts = new Map(); this.tools = new Map() }
  get running() { return this.turn !== null }
  feed(ev) {
    const out = [], d = ev?.data ?? {}, t = ev.time, seq = ev.seq
    switch (ev?.type) {
      case 'request/context': this.ctx = { provider: d.provider, model: d.model, contextWindow: d.contextWindow }; break
      case 'user/message': {
        if (d.source?.kind !== 'user') break
        const q = { seq, t, rpc: typeof d.source.rpcId === 'string' }
        if (this.turn && this.turn.qSeq === null) { this.turn.qSeq = q.seq; this.turn.entry = q.rpc ? 'workbench' : 'api' } else this.pendingQ = q
        out.push(['question', q])
        break
      }
      case 'turn/start': {
        const q = this.pendingQ; this.pendingQ = null
        this.turn = { n: d.turn, t0: t, seq0: seq, qSeq: q?.seq ?? null, entry: q ? (q.rpc ? 'workbench' : 'api') : null, steps: 0, calls: 0, failedCalls: 0, tools: 0, toolErrors: 0, in: 0, cache: 0, cacheWrite: 0, out: 0, total: 0, maxIn: 0, usageCalls: 0 }
        this.stepT.clear(); this.callT0.clear(); this.attempts.clear()
        break
      }
      case 'step/start': this.stepT.set(d.step, t); this.callT0.set(d.step, t); if (this.turn) this.turn.steps += 1; break
      case 'assistant/attempt': case 'assistant/message': {
        const ok = ev.type === 'assistant/message', fin = finishOf(d.stream), t0 = this.callT0.get(d.step) ?? null
        const first = firstContentTime(d.stream), u = usageOf(d.usage), src = d.message?.source ?? {}
        const attempt = (this.attempts.get(d.step) ?? 0) + 1
        const failText = fin.failure ? redact(fin.failure.message ?? JSON.stringify(fin.failure)) : null
        const row = { t, seq, turn: d.turn, step: d.step, ok, attempt, provider: src.provider ?? this.ctx.provider ?? null, model: src.model ?? this.ctx.model ?? null,
          responseId: fin.responseId ?? src.replayState?.response?.responseId ?? null, stop: fin.kind ?? fin.stopReason ?? null,
          in: u.in, cache: u.cache, cacheWrite: u.cacheWrite, out: u.out, reasoning: u.reasoning, total: u.total, diff: u.diff,
          t0, firstMs: t0 !== null && first !== null ? Math.max(0, first - t0) : null, ms: t0 !== null ? Math.max(0, t - t0) : null }
        if (!ok) Object.assign(row, { errClass: failText ? classifyError(failText, fin.failure?.status) : 'incomplete', err: failText ? clip(failText) : null, status: fin.failure?.status ?? null, code: fin.failure?.code ?? null, requestId: fin.failure?.requestId ?? null })
        this.attempts.set(d.step, attempt); this.callT0.set(d.step, t)
        if (this.turn) {
          const T = this.turn
          if (ok) { T.calls += 1; if (u.in !== null || u.total !== null) T.usageCalls += 1; T.in += u.in ?? 0; T.cache += u.cache ?? 0; T.cacheWrite += u.cacheWrite ?? 0; T.out += u.out ?? 0; T.total += u.total ?? 0; T.maxIn = Math.max(T.maxIn, (u.in ?? 0) + (u.cache ?? 0) + (u.cacheWrite ?? 0)) } else T.failedCalls += 1
        }
        out.push(['call', row])
        break
      }
      case 'tool/call': this.tools.set(d.callId, { t, seq, name: d.name, turn: d.turn, step: d.step, argBytes: bytes(d.arguments) }); break
      case 'tool/result': {
        const m = d.message ?? {}, id = m.toolCallId ?? m.source?.callId, c = this.tools.get(id)
        this.tools.delete(id)
        const text = m.isError ? redact(textOf(m.content)) : null
        out.push(['tool', { t, seq, callSeq: c?.seq ?? ev.sourceEventSeqs?.[0] ?? null, turn: d.turn, step: d.step, callId: id ?? null, name: c?.name ?? null, t0: c?.t ?? null, ms: c ? Math.max(0, t - c.t) : null,
          isError: !!m.isError, err: text ? clip(text) : null, argBytes: c?.argBytes ?? null, resBytes: bytes(m.content) }])
        if (this.turn) { this.turn.tools += 1; if (m.isError) this.turn.toolErrors += 1 }
        break
      }
      case 'turn/end': {
        for (const [id, c] of this.tools) out.push(['tool', { t, seq, callSeq: c.seq, turn: c.turn, step: c.step, callId: id, name: c.name, t0: c.t, ms: null, isError: true, lost: true, err: null, argBytes: c.argBytes, resBytes: null }])
        this.tools.clear()
        const T = this.turn ?? { n: d.turn, t0: null, seq0: null, qSeq: null, entry: null, steps: 0, calls: 0, failedCalls: 0, tools: 0, toolErrors: 0, in: 0, cache: 0, cacheWrite: 0, out: 0, total: 0, maxIn: 0, usageCalls: 0 }
        const r = d.reason ?? {}, msg = r.kind === 'error' ? redact(r.error?.message ?? JSON.stringify(r.error ?? '')) : null
        out.push(['turn', { t, seq, turn: d.turn, seq0: T.seq0, qSeq: T.qSeq, entry: T.entry, t0: T.t0, ms: T.t0 !== null ? Math.max(0, t - T.t0) : null, steps: T.steps, calls: T.calls, failedCalls: T.failedCalls, tools: T.tools, toolErrors: T.toolErrors,
          ...(T.usageCalls ? { in: T.in, cache: T.cache, cacheWrite: T.cacheWrite, out: T.out, total: T.total, maxIn: T.maxIn } : { in: null, cache: null, cacheWrite: null, out: null, total: null, maxIn: null }), reason: r.kind ?? null, abortBy: r.kind === 'aborted' ? r.reason?.kind ?? null : null,
          errClass: msg ? classifyError(msg, r.error?.status) : null, err: msg ? clip(msg) : null }])
        this.turn = null
        break
      }
      // 起标题也是一次模型调用，但 dsh 不记它的用量：只能记下「发生过一次、用的哪个模型」
      case 'session/title-llm-request':
        out.push(['event', { t, seq, type: 'title/llm-request', provider: d.route?.provider ?? null, model: d.route?.model ?? null }]); break
      case 'compaction/start': case 'compaction/end': case 'model/selection': case 'agent-preset/selected':
        out.push(['event', { t, seq, type: ev.type, turn: d.turn ?? null, detail: clip(JSON.stringify(d), 200) }]); break
      default: break
    }
    return out
  }
}

export function percentile(values, p) {
  const a = values.filter((v) => typeof v === 'number').sort((x, y) => x - y)
  if (!a.length) return null
  return a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))]
}
const sum = (o, k, v) => { o[k] = (o[k] ?? 0) + (v ?? 0) }
const dedup = (rows) => { const seen = new Set(); return rows.filter((r) => { const k = r.sid + '#' + r.seq + '#' + (r.callId ?? ''); if (seen.has(k)) return false; seen.add(k); return true }) }

/**
 * 把一段时间的流水汇总成页面要的数据。rows = { call, tool, turn, proc, event, llm }，各是行数组。
 * llm 是全部模型请求，call 是其中记进了会话日志的那部分：两边一一配对——同一会话、结束时间相差 2 秒内、
 * 成败相同、总量相同（有一边没有总量时不比），而且 llm 行没标用途（agent 循环发的请求不标用途）。
 * 配不上的 llm 行就是会话日志之外的请求（起标题、压缩、业务插件自己发的）。
 * 同一个（会话号, 序号）出现两次（补漏和实时都记了）只算一次。
 */
export function summarize(rows, { from, to, bucketMs = 300_000, longInputTokens = 50_000, top = 200 } = {}) {
  const within = (r) => r.t >= from && r.t < to
  const calls = dedup((rows.call ?? []).filter(within)), tools = dedup((rows.tool ?? []).filter(within)), turns = dedup((rows.turn ?? []).filter(within)), procs = (rows.proc ?? []).filter(within)
  const tok = () => ({ in: 0, cache: 0, cacheWrite: 0, out: 0, total: 0 })
  const addTok = (o, r) => { for (const k of ['in', 'cache', 'cacheWrite', 'out', 'total']) o[k] += r[k] ?? 0 }
  const total = { turns: turns.length, calls: 0, failedCalls: 0, failedTurns: 0, tools: tools.length, toolErrors: 0, ...tok(), diffCalls: 0,
    titleCalls: dedup((rows.event ?? []).filter((r) => within(r) && r.type === 'title/llm-request')).length }
  const callers = new Map(), models = new Map(), errors = new Map(), toolStats = new Map(), buckets = new Map()
  const callerOf = (r) => { const k = [r.user ?? '', r.entry ?? '', r.account ?? '', r.cwd ?? ''].join('|'); if (!callers.has(k)) callers.set(k, { user: r.user ?? null, entry: r.entry ?? null, account: r.account ?? null, cwd: r.cwd ?? null, turns: 0, failedTurns: 0, calls: 0, failedCalls: 0, ms: 0, maxIn: 0, long: [], ...tok() }); return callers.get(k) }
  const bucketOf = (t) => { const b = Math.floor(t / bucketMs) * bucketMs; if (!buckets.has(b)) buckets.set(b, { t: b, turns: 0, failedTurns: 0, calls: 0, failedCalls: 0, ...tok(), _first: [], _ms: [], _turnMs: [], _proc: [] }); return buckets.get(b) }
  const err = (cls, r, what) => { if (!errors.has(cls)) errors.set(cls, { errClass: cls, calls: 0, turns: 0, last: null }); const e = errors.get(cls); e[what] += 1; if (!e.last || r.t >= e.last.t) e.last = { t: r.t, sid: r.sid, seq: r.seq, err: r.err ?? null, user: r.user ?? null } }
  const turnEntry = new Map(turns.map((r) => [r.sid + '#' + r.turn, r]))
  for (const r of calls) {
    const T = turnEntry.get(r.sid + '#' + r.turn), c = callerOf({ ...r, entry: r.entry ?? T?.entry, account: r.account ?? T?.account }), b = bucketOf(r.t)
    const mk = (r.provider ?? '') + '/' + (r.model ?? '')
    if (!models.has(mk)) models.set(mk, { provider: r.provider ?? null, model: r.model ?? null, calls: 0, failedCalls: 0, ...tok(), _first: [], _ms: [] })
    const m = models.get(mk)
    if (r.ok) { total.calls += 1; c.calls += 1; b.calls += 1; m.calls += 1; for (const o of [total, c, b, m]) addTok(o, r); if (r.diff) total.diffCalls += 1; m._first.push(r.firstMs); m._ms.push(r.ms); b._first.push(r.firstMs); b._ms.push(r.ms) }
    else { total.failedCalls += 1; c.failedCalls += 1; b.failedCalls += 1; m.failedCalls += 1; err(r.errClass ?? 'other', r, 'calls') }
  }
  for (const r of turns) {
    const c = callerOf(r), b = bucketOf(r.t)
    c.turns += 1; c.ms += r.ms ?? 0; b.turns += 1; b._turnMs.push(r.ms)
    if (r.maxIn > c.maxIn) c.maxIn = r.maxIn
    if (r.maxIn >= longInputTokens && !c.long.includes(r.sid)) c.long.push(r.sid)
    if (r.reason && r.reason !== 'completed') { total.failedTurns += 1; c.failedTurns += 1; b.failedTurns += 1; if (r.reason === 'error') err(r.errClass ?? 'other', r, 'turns') }
  }
  for (const r of tools) {
    const k = r.name ?? '(unknown)'
    if (!toolStats.has(k)) toolStats.set(k, { name: k, n: 0, errors: 0, _ms: [], lastErr: null })
    const s = toolStats.get(k); s.n += 1; s._ms.push(r.ms)
    if (r.isError) { s.errors += 1; total.toolErrors += 1; if (!s.lastErr || r.t >= s.lastErr.t) s.lastErr = { t: r.t, sid: r.sid, seq: r.seq, err: r.err ?? null } }
  }
  for (const r of procs) bucketOf(r.t)._proc.push(r)
  const stat = (o) => { const { _first, _ms, _turnMs, _proc, ...rest } = o; const x = { ...rest }
    if (_first) { x.firstP50 = percentile(_first, 50); x.firstP90 = percentile(_first, 90) }
    if (_ms) { x.msP50 = percentile(_ms, 50); x.msP90 = percentile(_ms, 90); x.msMax = percentile(_ms, 100) }
    if (_turnMs) { x.turnP50 = percentile(_turnMs, 50); x.turnP90 = percentile(_turnMs, 90) }
    if (_proc) { const mx = (k) => (_proc.length ? Math.max(..._proc.map((p) => p[k] ?? 0)) : null), av = (k) => (_proc.length ? +(_proc.reduce((s, p) => s + (p[k] ?? 0), 0) / _proc.length).toFixed(3) : null)
      Object.assign(x, { cpu: av('cpu'), cpuMax: mx('cpu'), eldP99: mx('eldP99'), rss: mx('rss'), heap: mx('heap'), memPct: mx('memPct'), running: mx('running'), sessions: mx('sessions') }) }
    return x }
  // 全部模型请求，和其中不在会话日志里的
  // relay：外层只是转交了内层请求的用量，自己没有发请求，不算一次
  const llmAll = (rows.llm ?? []).filter(within), llms = llmAll.filter((r) => !r.relay), bySid = new Map()
  for (const r of calls) { if (!bySid.has(r.sid)) bySid.set(r.sid, []); bySid.get(r.sid).push({ t: r.t, ok: !!r.ok, total: r.total ?? null, used: false }) }
  const pairs = (r, c) => !c.used && c.ok === !!r.ok && Math.abs(c.t - r.t) <= 2000 && (c.total === null || (r.total ?? null) === null || c.total === r.total)
  const requests = { n: llms.length, relayed: llmAll.length - llms.length, failed: 0, ...tok(), outside: 0, outsideFailed: 0, outsideTokens: tok() }, purposes = new Map()
  for (const r of llms) {
    if (!r.ok) requests.failed += 1
    addTok(requests, r)
    let best = null
    if (!r.purpose) for (const c of bySid.get(r.sid) ?? []) if (pairs(r, c) && (!best || Math.abs(c.t - r.t) < Math.abs(best.t - r.t))) best = c
    if (best) { best.used = true; continue }
    requests.outside += 1; if (!r.ok) requests.outsideFailed += 1; addTok(requests.outsideTokens, r)
    const pk = [r.purpose ?? '', r.provider ?? '', r.model ?? ''].join('|')
    if (!purposes.has(pk)) purposes.set(pk, { purpose: r.purpose ?? null, provider: r.provider ?? null, model: r.model ?? null, calls: 0, failedCalls: 0, noSession: 0, ...tok(), _ms: [] })
    const p = purposes.get(pk); p.calls += 1; if (!r.ok) p.failedCalls += 1; if (!r.sid) p.noSession += 1; addTok(p, r); p._ms.push(r.ms)
    if (!r.ok) err(r.errClass ?? 'other', r, 'calls')
    // 记到这个会话所属的人头上（同一用户 + 工作区的第一行）
    const owner = [...callers.values()].find((c) => c.cwd === (r.cwd ?? null) && c.user === (r.user ?? null)) ?? (r.sid ? callerOf(r) : null)
    if (owner) { owner.extraCalls = (owner.extraCalls ?? 0) + 1; owner.extraTotal = (owner.extraTotal ?? 0) + (r.total ?? 0) }
  }
  const failures = [...turns.filter((r) => r.reason && r.reason !== 'completed'), ...calls.filter((r) => !r.ok)].sort((a, b) => b.t - a.t).slice(0, top)
    .map((r) => ({ kind: 'ok' in r ? 'call' : 'turn', t: r.t, sid: r.sid, seq: r.seq, turn: r.turn, user: r.user ?? null, account: r.account ?? null, entry: r.entry ?? null, cwd: r.cwd ?? null, reason: r.reason ?? r.stop ?? null, errClass: r.errClass ?? null, err: r.err ?? null, qSeq: r.qSeq ?? null, model: r.model ?? null }))
  return {
    from, to, bucketMs, total, requests,
    outside: [...purposes.values()].map(stat).sort((a, b) => b.total - a.total || b.calls - a.calls),
    callers: [...callers.values()].sort((a, b) => b.total - a.total || b.turns - a.turns),
    models: [...models.values()].map(stat).sort((a, b) => b.total - a.total),
    errors: [...errors.values()].sort((a, b) => b.calls + b.turns - (a.calls + a.turns)),
    tools: [...toolStats.values()].map(stat).sort((a, b) => b.n - a.n),
    series: [...buckets.values()].sort((a, b) => a.t - b.t).map(stat),
    failures, latestProc: procs.at(-1) ?? null,
  }
}
