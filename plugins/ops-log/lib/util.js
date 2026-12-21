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

/** 把字符串里像口令的值打码。 */
export function redact(s) {
  if (typeof s !== 'string') return s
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
