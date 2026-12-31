/**
 * 业务日志：给业务插件用的写日志接口（服务 dshServeLog）。说明见 README「业务日志」。
 * 这里只管把一次调用变成一行 JSON：级别过滤 → 限流 → 截断、打码 → 序列化；写盘在 writer.js。
 * 调用方站在回答流程上，所以任何调用都不抛错、不返回 Promise、不等写盘；对象再大也只看前面一小部分。
 */
import { redact } from './util.js'

export const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }
const LIMIT = { text: 1000, stack: 4096, depth: 4, items: 20, keys: 50, nodes: 500 }
const SECRET = /(token|secret|passw(or)?d|authorization|cookie|credential|private[_-]?key|key)s?$/i
const own = Object.prototype.hasOwnProperty

/** 先截再打码：正则只跑在截过的短文本上 */
export function text(s, max = LIMIT.text) {
  s = String(s)
  return redact(s.length > max ? s.slice(0, max) + '…(+' + (s.length - max) + ')' : s)
}

/** 任意值 → 可以放心序列化的小对象，结果总是合法 JSON。budget：left 总共看多少个值，items 数组最多几项 */
export function tidy(value, budget = { left: LIMIT.nodes, items: LIMIT.items }, depth = 0, seen = new Set()) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') return text(value)
  if (typeof value === 'bigint') return String(value)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value instanceof Error) return errorInfo(value)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[二进制 ' + value.byteLength + ' 字节]'
  if (value instanceof Map || value instanceof Set) return '[' + value.constructor.name + ' ' + value.size + ' 项]'
  if (seen.has(value)) return '[循环引用]'
  if (depth >= LIMIT.depth) return Array.isArray(value) ? '[数组 ' + value.length + ' 项]' : '[对象]'
  seen.add(value)
  let out
  if (Array.isArray(value)) {
    out = []
    for (let i = 0; i < value.length; i += 1) {
      if (i >= budget.items || budget.left <= 0) { out.push('…(+' + (value.length - i) + ')'); break }
      budget.left -= 1
      out.push(tidy(value[i], budget, depth + 1, seen) ?? null)
    }
  } else {
    out = {}
    let n = 0
    for (const k in value) {
      if (!own.call(value, k) || k === '__proto__') continue
      if (n >= LIMIT.keys || budget.left <= 0) { out['…'] = '其余字段略'; break }
      n += 1; budget.left -= 1
      let v
      try { v = value[k] } catch { v = '[读取失败]' }
      const name = k.length > 100 ? k.slice(0, 100) : k
      // tokens: 1200 这类用量是数字，不是口令
      if (SECRET.test(k) && v !== null && v !== undefined && typeof v !== 'boolean' && !(typeof v === 'number' && /tokens?$/i.test(k))) out[name] = '***'
      else { v = tidy(v, budget, depth + 1, seen); if (v !== undefined) out[name] = v }
    }
  }
  seen.delete(value)
  return out
}

/** Error 或任意值 → { name, message, code, stack, cause } */
export function errorInfo(e) {
  if (e === null || typeof e !== 'object') return { name: 'Error', message: text(e) }
  const out = { name: text(e.name ?? 'Error', 100), message: text(e.message ?? '') }
  if (e.code !== undefined) out.code = text(e.code, 100)
  if (!out.message && !(e instanceof Error)) { try { out.message = text(JSON.stringify(tidy(e))) } catch { out.message = '[无法读取]' } }
  if (typeof e.stack === 'string') out.stack = text(e.stack, LIMIT.stack)
  const c = e.cause
  if (c !== undefined && c !== null) out.cause = typeof c === 'object' ? text([c.code, c.message].filter(Boolean).join(' ') || c.name || '[对象]', 500) : text(c, 500)
  return out
}

/** 整条的硬上限：先去掉 data，再缩堆栈，最后只留关键字段 */
export function fitLine(record, max) {
  let line = JSON.stringify(record)
  const size = Buffer.byteLength(line)
  if (size <= max) return line
  const cut = { ...record, truncated: true, size }
  delete cut.data
  line = JSON.stringify(cut)
  if (Buffer.byteLength(line) <= max) return line
  if (cut.err) cut.err = { ...cut.err, stack: cut.err.stack?.slice(0, 500) }
  line = JSON.stringify(cut)
  if (Buffer.byteLength(line) <= max) return line
  if (cut.msg) cut.msg = cut.msg.slice(0, 200)
  if (cut.err) cut.err = { name: cut.err.name, code: cut.err.code, message: cut.err.message.slice(0, 200) }
  return JSON.stringify(cut)
}

/** 每个插件一个令牌桶；warn / error 和 info / debug 各用各的，刷屏的 info 挤不掉 error */
function createLimiter(perSecond, burst, now) {
  const buckets = new Map()
  return (key) => {
    const t = now()
    let b = buckets.get(key)
    if (!b) { if (buckets.size >= 500) buckets.clear(); buckets.set(key, b = { left: burst, t }) }
    b.left = Math.min(burst, b.left + (t - b.t) / 1000 * perSecond); b.t = t
    if (b.left < 1) return false
    b.left -= 1
    return true
  }
}

const label = (v, max) => text(v ?? '', max)
const short = (v, max = 200) => (v === undefined || v === null || v === '' ? null : text(v, max))

/**
 * emit(record, line)：交给写盘和「平台问题」。
 * lookup(sessionId)：{ turn, user }，查不到的给 null。
 */
export function createAppLog({ level = 'info', levels = {}, pod, emit, lookup = () => ({}), maxLineBytes = 10 * 1024, perSecond = 50, burst = 500, now = Date.now }) {
  const fallback = LEVELS[level] ?? LEVELS.info
  const threshold = new Map(Object.entries(levels ?? {}).filter(([, l]) => l in LEVELS).map(([p, l]) => [p, LEVELS[l]]))
  const allow = createLimiter(perSecond, burst, now)
  let limited = 0

  function record(name, plugin, module, base, event, fields) {
    if (!allow(plugin + (LEVELS[name] <= LEVELS.warn ? '!' : ''))) { limited += 1; return }
    // 容错：log.error('x', err)、log.info('x', '一句话')
    const given = fields instanceof Error ? { error: fields } : fields !== null && typeof fields === 'object' ? fields : fields === undefined || fields === null ? {} : { msg: fields }
    const { sessionId, msg, error, user, reqId, traceId, ...rest } = { ...base, ...given }
    const sid = short(sessionId)
    const found = sid ? lookup(sid) ?? {} : {}
    const t = now()
    const data = tidy(rest)
    const r = { ts: new Date(t).toISOString(), t, pod, level: name, plugin, module, event: label(event, 100), sid, turn: found.turn ?? null, user: short(user) ?? found.user ?? null }
    if (short(reqId)) r.reqId = short(reqId)
    if (short(traceId)) r.traceId = short(traceId)
    if (short(msg)) r.msg = text(msg)
    if (error !== undefined && error !== null) r.err = errorInfo(error)
    if (data && Object.keys(data).length) r.data = data
    emit(r, fitLine(r, maxLineBytes))
  }

  function make(plugin, module, base) {
    const limit = threshold.get(plugin) ?? fallback
    const method = (name) => (LEVELS[name] > limit ? () => {} : (event, fields) => {
      try { record(name, plugin, module, base, event, fields) } catch (e) { try { console.error('ops-log: app log', String(e?.message ?? e)) } catch {} }
    })
    return {
      debug: method('debug'), info: method('info'), warn: method('warn'), error: method('error'),
      with(fields) { try { return make(plugin, module, { ...base, ...fields }) } catch { return this } },
    }
  }

  return {
    service: { logger: (plugin, module = '') => { try { return make(label(plugin, 64) || 'unknown', label(module, 64), {}) } catch { return make('unknown', '', {}) } } },
    takeLimited() { const n = limited; limited = 0; return n },
  }
}
