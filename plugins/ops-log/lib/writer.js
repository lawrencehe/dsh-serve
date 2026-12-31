/**
 * 写盘模块：日志先进内存队列，攒一批再异步追加到 <dir>/<prefix>-YYYYMMDD.jsonl（UTC+8 日期）。
 *   什么时候写   满 flushMs、攒够 flushBytes、或来了 urgent 的一条；同一时间只有一批在写
 *   内存上限     maxQueueBytes（含正在写的那一批）。满了先丢 low 的（请求、info、debug），再丢其余的；从不让调用方等
 *   磁盘上限     每天 softDayBytes 之后只收非 low 的，hardDayBytes 之后全部不收；prune 按天数和总量删旧文件
 * 任何方法都不抛错：写不进去就丢掉那一批并计数，原因写 stderr。
 */
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sgtDay } from './util.js'

const errText = (e) => String(e?.message ?? e)

export function createWriter({
  dir, prefix, flushMs = 1000, flushBytes = 256 * 1024, maxQueueBytes = 8 * 1024 * 1024,
  softDayBytes = Infinity, hardDayBytes = Infinity, retentionDays = 60, maxTotalBytes = Infinity,
  notice = () => {}, append = appendFile, now = Date.now,
}) {
  let queue = [], queued = 0, lows = 0, inflight = 0, writing = null, timer = null, urgentNext = false, closed = false, ready = false
  const dropped = { queue: 0, disk: 0, day: 0 }
  const dayBytes = new Map()      // 文件名 -> 已写和待写的字节
  const noticed = new Set()
  const warn = (what, e) => console.error('ops-log: ' + prefix + ' ' + what, errText(e))
  const nameOf = (ts) => prefix + '-' + sgtDay(ts) + '.jsonl'
  const tell = (event, fields) => { try { notice(event, { file: prefix, ...fields }) } catch (e) { warn('notice', e) } }

  function overDay(name, bytes, low) {
    if (softDayBytes === Infinity && hardDayBytes === Infinity) return false
    let used = dayBytes.get(name)
    if (used === undefined) {
      try { used = statSync(join(dir, name)).size } catch { used = 0 }
      if (dayBytes.size > 10) dayBytes.delete(dayBytes.keys().next().value)
    }
    const over = used + bytes > hardDayBytes ? 'stopped' : low && used + bytes > softDayBytes ? 'errors-only' : ''
    dayBytes.set(name, over ? used : used + bytes)
    if (over && !noticed.has(name + over)) { noticed.add(name + over); tell('day-limit', { day: name, state: over, usedMB: Math.round(used / 1048576) }) }
    return !!over
  }

  /** 队列满了：从最早的开始丢 low 的，腾到能放下 need 并留一成余量，免得每来一条都要扫一遍 */
  function evict(need) {
    const target = maxQueueBytes * 0.9 - inflight - need
    const kept = []
    for (const item of queue) {
      if (item.low && queued > target) { queued -= item.bytes; lows -= 1; dropped.queue += 1 } else kept.push(item)
    }
    queue = kept
  }

  function schedule() {
    if (closed || writing) return
    if (urgentNext || queued >= flushBytes) { flush(); return }
    if (!timer && queue.length) { timer = setTimeout(() => { timer = null; flush() }, flushMs); timer.unref?.() }
  }

  function flush() {
    if (writing || closed) return writing ?? Promise.resolve()
    clearTimeout(timer); timer = null; urgentNext = false
    if (!queue.length) return Promise.resolve()
    const batch = queue
    inflight = queued; queue = []; queued = lows = 0
    writing = (async () => {
      if (!ready) { await mkdir(dir, { recursive: true }); ready = true }
      for (const [name, items] of group(batch)) {
        try { await append(join(dir, name), items.map((i) => i.line).join(''), { mode: 0o640 }) } catch (e) { dropped.disk += items.length; ready = false; warn('write', e) }
      }
    })().catch((e) => { dropped.disk += batch.length; warn('mkdir', e) }).finally(() => { writing = null; inflight = 0; schedule() })
    return writing
  }

  const group = (items) => { const m = new Map(); for (const i of items) { if (!m.has(i.name)) m.set(i.name, []); m.get(i.name).push(i) } return m }
  const appendNow = (items) => {
    try { mkdirSync(dir, { recursive: true }); for (const [name, list] of group(items)) appendFileSync(join(dir, name), list.map((i) => i.line).join(''), { mode: 0o640 }) } catch (e) { warn('final write', e) }
  }

  return {
    /** line 不带换行。low：先被丢的；urgent：触发一次立即写（仍是异步） */
    write(line, { ts = now(), low = false, urgent = false } = {}) {
      const text = line + '\n', bytes = Buffer.byteLength(text), name = nameOf(ts)
      const item = { name, line: text, bytes, low }
      if (closed) { appendNow([item]); return true }    // 已经停了还有人写：量很少，直接写掉
      if (queued + inflight + bytes > maxQueueBytes) {
        if (!low && lows > 0) evict(bytes)      // 没有可丢的就不扫：磁盘卡住时每条都会走到这里
        if (queued + inflight + bytes > maxQueueBytes) { dropped.queue += 1; return false }
      }
      if (overDay(name, bytes, low)) { dropped.day += 1; return false }
      queue.push(item); queued += bytes
      if (low) lows += 1
      if (urgent) urgentNext = true
      schedule()
      return true
    },
    flush,
    /** 停止：排队的同步写完，再等正在写的那一批（最多 waitMs，磁盘卡住时不能拖住进程退出） */
    async close(waitMs = 2000) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      const rest = queue; queue = []; queued = lows = 0
      if (rest.length) appendNow(rest)
      if (writing) await Promise.race([writing, new Promise((r) => { setTimeout(r, waitMs).unref?.() })])
    },
    /** 取走丢弃计数（清零） */
    takeDropped() { const d = { ...dropped }; dropped.queue = dropped.disk = dropped.day = 0; return d },
    size: () => ({ queued, inflight, items: queue.length }),
    /** 删过期的和超出总量的，最早的先删；当天的不删 */
    async prune() {
      const re = new RegExp('^' + prefix + '-(\\d{8})\\.jsonl$'), today = sgtDay(now()), cutoff = sgtDay(now() - retentionDays * 86400_000)
      const files = []
      for (const f of await readdir(dir).catch(() => [])) {
        const m = re.exec(f)
        if (m) files.push({ f, day: m[1], size: (await stat(join(dir, f)).catch(() => ({ size: 0 }))).size })
      }
      files.sort((a, b) => (a.day < b.day ? -1 : 1))
      let total = files.reduce((n, x) => n + x.size, 0)
      for (const { f, day, size } of files) {
        const why = day < cutoff ? 'expired' : total > maxTotalBytes && day < today ? 'total-limit' : ''
        if (!why) continue
        try { await unlink(join(dir, f)) } catch (e) { warn('prune', e); continue }
        total -= size
        tell('pruned', { file: f, why })
      }
    },
  }
}
