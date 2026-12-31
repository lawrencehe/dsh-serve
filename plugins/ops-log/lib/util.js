// 与 dsh 无关的纯函数，单独放一个文件方便本地测试。
import { format } from 'node:util'

export const MAX = 10240

/** SGT 日期 YYYYMMDD（日志文件按新加坡时间切分）。 */
export function sgtDay(ms) {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
}

const KEYS = 'token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret|authorization|cookie|credential|private[_-]?key'
// 名字里含 token / secret 等，或以 key 结尾（DSH_SERVE_PROXY_KEY、apiKey），后面跟 : 或 = 的值打码；keyEnv 这种不算
const KV = new RegExp('((?:[A-Za-z0-9_-]*(?:' + KEYS + ')[A-Za-z0-9_-]*|[A-Za-z0-9_-]*key)["\']?\\s*[:=]\\s*["\']?)([^\\s"\',}&]{4,})', 'gi')
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi
const URLCRED = /(\/\/[^\/\s:@]+:)[^@\s\/]+@/g

// 上面三条正则要命中，文本里必有其中一个词：先粗筛，绝大多数文本不用跑它们
const MAYBE = /token|secret|passw|key|authorization|cookie|credential|bearer|basic|\/\//i

/** 把字符串里像口令的值打码。 */
export function redact(s) {
  if (typeof s !== 'string' || !MAYBE.test(s)) return s
  return s.replace(BEARER, '$1 ***').replace(KV, '$1***').replace(URLCRED, '$1***@')
}

export function clip(s, max = MAX) {
  if (typeof s !== 'string') return s
  return s.length > max ? s.slice(0, max) + '…(+' + (s.length - max) + ')' : s
}

function errText(e) {
  return (e && (e.stack || e.message)) || String(e)
}

/** 和 cordis Logger.format 同口径，把日志参数拼成一行文本。 */
export function formatArgs(args) {
  const a = (args ?? []).map(x => (x instanceof Error ? errText(x) : x))
  if (args?.[0] instanceof Error) {
    const rest = a.slice(1).map(x => (typeof x === 'string' ? x : format('%o', x)))
    return [a[0], ...rest].join(' ')
  }
  try { return format(...a) } catch { return a.map(String).join(' ') }
}

/** 任意值 → 打码、截断后的 JSON 文本（循环引用安全）。 */
export function safeJson(v, max = MAX) {
  const seen = new WeakSet()
  let s
  try {
    s = JSON.stringify(v, (k, x) => {
      if (x instanceof Error) return errText(x)
      if (typeof x === 'bigint') return String(x)
      if (typeof x === 'function') return '[function]'
      if (x && typeof x === 'object') { if (seen.has(x)) return '[circular]'; seen.add(x) }
      return x
    })
  } catch (e) { s = '[unserializable: ' + e.message + ']' }
  return clip(redact(s ?? 'undefined'), max)
}

/** 按行比较两版文件：返回删掉的行和新增的行（各自已打码）。 */
export function lineDiff(before, after) {
  const a = (before ?? '').split('\n'), b = (after ?? '').split('\n')
  const count = new Map()
  for (const l of a) count.set(l, (count.get(l) ?? 0) + 1)
  const added = []
  for (const l of b) { const n = count.get(l) ?? 0; if (n > 0) count.set(l, n - 1); else added.push(l) }
  const left = new Map()
  for (const l of b) left.set(l, (left.get(l) ?? 0) + 1)
  const removed = []
  for (const l of a) { const n = left.get(l) ?? 0; if (n > 0) left.set(l, n - 1); else removed.push(l) }
  return { removed: removed.map(redact), added: added.map(redact) }
}

/** 去掉 URL 查询串里的口令类参数。 */
export function cleanUrl(u) {
  try {
    const url = new URL(u, 'http://x')
    for (const k of [...url.searchParams.keys()]) if (new RegExp(KEYS, 'i').test(k)) url.searchParams.set(k, '***')
    return url.pathname + (url.search ? decodeURIComponent(url.search).replace(/\s/g, '+') : '')
  } catch { return clip(redact(String(u)), 2048) }
}

// ---------- 告警 ----------
/**
 * 内置的告警规则。一条规则 = 日志里出现某种内容就算出事了：
 *   id       规则名（唯一，配置里同名的覆盖内置的）
 *   logger   日志来源名，省略则不限
 *   pattern  对日志正文做的正则
 *   title    一句话说明出了什么事；hint 是影响和处理办法
 */
export const DEFAULT_ALERT_RULES = [{
  id: 'projection-cache-stale',
  logger: 'session-projection-cache',
  // 会话关闭瞬间的写入失败（flush on a closed handle）是偶发的，不算
  pattern: 'cache stays stale\\): (?!SessionHandleClosedError)',
  title: '会话投影缓存写入失败',
  hint: '这些会话的标题和列表信息没有落盘，dsh 重启后会从工作台的会话列表里消失（聊天内容不受影响）。'
    + '常见原因：某个插件注册的会话投影状态里有值为 undefined 的字段，dsh 会整份拒写。看日志原文定位是哪种报错，再查最近装了或更新了哪个注册投影的插件。',
}]

/** 把内置规则和配置里的规则合并、编译。写错的规则跳过并在 errors 里说明，不影响其余规则。 */
export function compileAlertRules(extra = [], defaults = DEFAULT_ALERT_RULES) {
  const byId = new Map(), errors = []
  for (const r of [...defaults, ...(Array.isArray(extra) ? extra : [])]) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id) { errors.push('规则缺 id：' + safeJson(r, 200)); continue }
    if (r.disabled === true) { byId.delete(r.id); continue }
    const merged = { ...byId.get(r.id)?.source, ...r }
    if (typeof merged.pattern !== 'string' || !merged.pattern) { errors.push('规则 ' + r.id + ' 缺 pattern'); continue }
    try {
      byId.set(r.id, { id: r.id, logger: merged.logger, re: new RegExp(merged.pattern), title: String(merged.title ?? r.id), hint: merged.hint ? String(merged.hint) : undefined, source: merged })
    } catch (e) { errors.push('规则 ' + r.id + ' 的 pattern 不是合法正则：' + e.message) }
  }
  return { rules: [...byId.values()], errors }
}

const SUBJECT = /"([^"\s]{8,80})"/   // 日志正文里第一个带引号的标识（一般是会话号），用来数「涉及几个」
const MAX_SUBJECTS = 2000

/**
 * 告警状态机（纯函数式：时间由调用方给）。同一条规则：
 *   第一次命中          立刻给出 raised
 *   之后继续命中        只计数；距上次给出满 repeatMs 时给出一条 ongoing（带这段时间的次数）
 *   tick(now)           没有新命中来触发时，由定时器把攒着的次数给出来
 * 返回的告警：{ event, rule, title, hint, count（本次汇报的次数）, total（启动以来）, subjects（涉及几个不同的标识）, since, sample（一条原文） }
 */
export function createAlertTracker(rules, { repeatMs = 3600_000 } = {}) {
  const state = new Map()
  const emit = (rule, s, event, now) => {
    const out = { event, rule: rule.id, title: rule.title, hint: rule.hint, count: s.pending, total: s.total, subjects: s.subjects.size, since: new Date(s.since).toISOString(), sample: s.sample }
    s.pending = 0; s.lastEmit = now
    return out
  }
  return {
    feed({ logger, message, ts = Date.now() }) {
      const out = []
      if (typeof message !== 'string') return out
      for (const rule of rules) {
        if (rule.logger && rule.logger !== logger) continue
        if (!rule.re.test(message)) continue
        let s = state.get(rule.id)
        const first = !s
        if (!s) state.set(rule.id, s = { total: 0, pending: 0, since: ts, lastEmit: 0, subjects: new Set(), sample: '' })
        s.total += 1; s.pending += 1; s.sample = clip(message, 600)
        const subject = SUBJECT.exec(message)?.[1]
        if (subject && s.subjects.size < MAX_SUBJECTS) s.subjects.add(subject)
        if (first) out.push(emit(rule, s, 'raised', ts))
        else if (ts - s.lastEmit >= repeatMs) out.push(emit(rule, s, 'ongoing', ts))
      }
      return out
    },
    tick(now = Date.now()) {
      const out = []
      for (const rule of rules) {
        const s = state.get(rule.id)
        if (s && s.pending > 0 && now - s.lastEmit >= repeatMs) out.push(emit(rule, s, 'ongoing', now))
      }
      return out
    },
    /** 启动以来各规则命中了多少次 */
    totals() { return Object.fromEntries([...state].map(([id, s]) => [id, { total: s.total, subjects: s.subjects.size, since: new Date(s.since).toISOString() }])) },
  }
}

/** 一条告警 → 发给人看的一段文字。 */
export function alertText(a, pod) {
  return '【dsh 告警' + (a.event === 'ongoing' ? '·仍在发生' : '') + '】' + a.title + '（' + a.rule + '）\n'
    + '实例 ' + pod + '，' + (a.event === 'ongoing' ? '上次通知以来 ' : '') + a.count + ' 次，启动以来共 ' + a.total + ' 次，涉及 ' + a.subjects + ' 个会话或对象，最早 ' + a.since + '\n'
    + (a.hint ? a.hint + '\n' : '') + '原文：' + a.sample
}
