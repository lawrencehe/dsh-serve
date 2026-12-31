// 「平台问题」清单：把运维日志里算得上「出事了」的记录合并成一条条问题，给工作台的显示框用。纯函数，时间由调用方给。
import { createHash } from 'node:crypto'
import { clip } from './util.js'

/** 去掉会变的部分（会话号、数字、地址），让同一种问题落到同一条上。 */
export function fingerprint(text) {
  return String(text ?? '').split('\n')[0]
    .replace(/(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d{2,}/g, 'N')
    .slice(0, 300)
}

export const KINDS = { error: '报错日志', app: '业务报错', plugin: '插件加载失败', preset: '入口预设不可用', alert: '告警' }

/**
 * 运维日志或业务日志的一条记录 → 问题（不算问题的返回 undefined）。收四种：
 *   error 级别的日志（业务日志的 error 按「插件 + 模块 + 事件」合并）；插件加载失败；入口预设不可用；告警（规则提级的日志）。
 * 另外两种记录用来把「还在出事」的状态收掉：插件恢复启用、预设恢复可用，返回 { resolve: 键 }。
 */
export function issueOf(r) {
  if (!r || typeof r !== 'object') return undefined
  const ts = Date.parse(r.ts)
  if (!Number.isFinite(ts)) return undefined
  if (r.source === 'log' && r.event === 'error') {
    const message = String(r.message ?? '')
    return { kind: 'error', origin: String(r.logger ?? ''), title: clip(message.split('\n')[0], 300), sample: clip(message, 1500), ts, count: 1 }
  }
  if (r.source === undefined && r.plugin && r.level === 'error') {
    const origin = r.plugin + (r.module ? '/' + r.module : ''), what = r.msg || r.err?.message
    return { kind: 'app', origin, title: clip(r.event + (what ? '：' + String(what).split('\n')[0] : ''), 300), ts, count: 1, fixedKey: 'app:' + origin + ':' + r.event,
      sample: clip([r.sid && '会话 ' + r.sid, r.reqId && '请求 ' + r.reqId, r.err?.stack ?? r.err?.message, r.data && JSON.stringify(r.data)].filter(Boolean).join('\n'), 1500) }
  }
  if (r.source === 'status' && r.event === 'failed') {
    const who = String(r.entry ?? r.plugin ?? '')
    return { kind: 'plugin', origin: who, title: '插件 ' + who + ' 加载失败：' + clip(String(r.error ?? '').split('\n')[0], 240), sample: clip(String(r.error ?? ''), 1500), ts, count: 1, sticky: 'plugin:' + who,
      hint: '这个插件没有在运行，它提供的功能现在用不了。看原文里的报错；刚装过或更新过插件的，先确认依赖装齐、重启过。' }
  }
  if (r.source === 'status' && r.event === 'active') return { resolve: 'plugin:' + String(r.entry ?? r.plugin ?? ''), ts }
  if (r.source === 'preset' && (r.event === 'broken' || (r.event === 'added' && r.ok === false))) {
    return { kind: 'preset', origin: String(r.preset ?? ''), title: '入口预设 ' + r.preset + ' 不可用：' + clip(String(r.broken ?? '').split('\n')[0], 240), sample: clip(String(r.broken ?? ''), 1500), ts, count: 1, sticky: 'preset:' + r.preset,
      hint: '用这个预设的新会话会建不起来。常见原因：它引用的插件没装上、加载失败或缺配置。' }
  }
  if (r.source === 'preset' && r.event === 'recovered') return { resolve: 'preset:' + r.preset, ts }
  if (r.source === 'preset' && r.event === 'snapshot') {
    // 启动后的第一次巡检：把当时不可用的预设各记一条
    return { many: (r.presets ?? []).filter((p) => p && p.ok === false).map((p) => issueOf({ ts: r.ts, source: 'preset', event: 'broken', preset: p.id, broken: p.broken })) }
  }
  if (r.source === 'alert' && (r.event === 'raised' || r.event === 'ongoing')) {
    return { kind: 'alert', origin: String(r.rule ?? ''), title: String(r.title ?? r.rule ?? ''), hint: r.hint ? String(r.hint) : undefined, sample: clip(String(r.sample ?? ''), 1500), ts, count: Math.max(1, Number(r.count) || 1), fixedKey: 'alert:' + r.rule }
  }
  return undefined
}

/**
 * 问题板。add(记录) 累加；list(now) 给出还在保留期内的问题，最近出现的在前。
 *   同一种问题（类别 + 来源 + 去掉变量后的正文）合并成一条，只累加次数、更新最近时间和原文。
 *   插件加载失败、预设不可用是「状态」：恢复之前一直算正在发生，不会因为过了保留期而消失。
 *   其余的：最后一次出现之后过了 retainMs 就不再列出（记录仍在运维日志里）。
 */
export function createIssueBoard({ retainMs = 48 * 3600_000, max = 200 } = {}) {
  const items = new Map()
  const active = new Map()   // 状态键 → 问题 id
  function put(i) {
    const key = i.fixedKey ?? i.kind + '|' + i.origin + '|' + fingerprint(i.title)
    const id = createHash('sha256').update(key).digest('hex').slice(0, 12)
    const had = items.get(id)
    if (had) {
      had.count += i.count
      if (i.ts >= had.last) { had.last = i.ts; had.sample = i.sample; had.title = i.title; if (i.hint) had.hint = i.hint }
      if (i.ts < had.first) had.first = i.ts
    } else {
      items.set(id, { id, kind: i.kind, origin: i.origin, title: i.title, hint: i.hint, first: i.ts, last: i.ts, count: i.count, sample: i.sample })
      if (items.size > max) {   // 太多时丢掉最久没出现的
        let oldest
        for (const it of items.values()) if (![...active.values()].includes(it.id) && (!oldest || it.last < oldest.last)) oldest = it
        if (oldest) items.delete(oldest.id)
      }
    }
    if (i.sticky) active.set(i.sticky, id)
  }
  return {
    /** history：这条是上一次进程留下的旧记录。只计数，不算「正在发生」（新进程会自己重新报），也不拿它收掉现在的状态。 */
    add(record, history = false) {
      const i = issueOf(record)
      if (!i) return
      if (i.resolve) { if (!history) active.delete(i.resolve); return }
      for (const one of i.many ?? [i]) if (one) put(history ? { ...one, sticky: undefined } : one)
    },
    list(now = Date.now()) {
      const live = new Set(active.values())
      const out = []
      for (const it of items.values()) {
        const ongoing = live.has(it.id)
        if (!ongoing && now - it.last > retainMs) { items.delete(it.id); continue }
        out.push({ ...it, kindLabel: KINDS[it.kind] ?? it.kind, active: ongoing, first: new Date(it.first).toISOString(), last: new Date(it.last).toISOString() })
      }
      return out.sort((a, b) => (Number(b.active) - Number(a.active)) || (a.last < b.last ? 1 : a.last > b.last ? -1 : 0))
    },
  }
}
