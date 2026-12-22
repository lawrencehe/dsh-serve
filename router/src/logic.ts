/** 路由组件里不碰网络和库的部分，单元测试覆盖这里。 */
import { timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

/** 和 client-api 一致的错误体 */
export const errorBody = (status: number, code: string, message: string): { code: string; message: string; status: number } => ({ code, message, status })

/** Authorization: Bearer <key>，按常量时间比较 */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!expected) return false
  const m = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? '')
  if (!m) return false
  const a = Buffer.from(m[1]!.trim()), b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const MAX_USER_ID = 256

/** 取 X-User-Id：没有返回空串；多个同名头、过长、带控制字符的都当作不合法 */
export function userIdOf(headers: IncomingHttpHeaders): { user: string } | { invalid: string } {
  const raw = headers['x-user-id']
  if (raw === undefined) return { user: '' }
  if (Array.isArray(raw)) return { invalid: 'X-User-Id 出现了多次' }
  const user = raw.trim()
  if (user.length > MAX_USER_ID) return { invalid: 'X-User-Id 超过 ' + MAX_USER_ID + ' 个字符' }
  if (/[\x00-\x1f\x7f]/.test(user)) return { invalid: 'X-User-Id 含控制字符' }
  return { user }
}

/** 不带用户也能转的两个静态接口 */
export function isStaticPath(method: string | undefined, url: string | undefined): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  const path = (url ?? '').split('?')[0]!.replace(/\/+$/, '')
  return path === '/v1/parameters' || path === '/v1/info'
}

export const isClientApiPath = (url: string | undefined): boolean => {
  const path = (url ?? '').split('?')[0]!
  return path === '/v1' || path.startsWith('/v1/')
}

/** 实例名 → 地址：固定地址表优先，其次模板 */
export function instanceBase(instance: string, template: string, fixed: Record<string, string>): string | undefined {
  if (fixed[instance]) return fixed[instance]
  if (!template) return undefined
  return template.replaceAll('{instance}', instance)
}

/** 合法的实例名：K8S Pod 名的子集（小写字母、数字、-，字母数字开头结尾，≤63） */
export const INSTANCE_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

export type InstanceState = 'open' | 'closed' | 'draining'
export const INSTANCE_STATES: readonly InstanceState[] = ['open', 'closed', 'draining']

export interface InstanceLoad {
  instance: string
  state: InstanceState
  capacity: number
  /** 最近 activeDays 天有请求的用户数 */
  active: number
  /** 登记在这个实例上的全部用户数 */
  total: number
}

export interface CapacityStatus {
  /** 所有 open 实例的容量合计 */
  capacity: number
  /** 所有 open 实例的活跃用户合计 */
  active: number
  /** 剩余名额（每个实例单独算，超出的不抵别的实例的空位） */
  remaining: number
  level: 'ok' | 'low' | 'full' | 'none'
}

/** 容量判断：剩余 < 总容量 × 比例为 low，剩余为 0 为 full，没有 open 实例为 none */
export function capacityStatus(loads: readonly InstanceLoad[], alertRatio: number): CapacityStatus {
  const open = loads.filter((l) => l.state === 'open')
  const capacity = open.reduce((s, l) => s + l.capacity, 0)
  const active = open.reduce((s, l) => s + l.active, 0)
  const remaining = open.reduce((s, l) => s + Math.max(0, l.capacity - l.active), 0)
  if (open.length === 0) return { capacity, active, remaining, level: 'none' }
  const level = remaining <= 0 ? 'full' : remaining < capacity * alertRatio ? 'low' : 'ok'
  return { capacity, active, remaining, level }
}

export interface CachedRoute {
  instance: string
  /** 缓存到什么时候算新鲜（毫秒时间戳） */
  freshUntil: number
  /** 库里 last_seen_at 最近一次是什么时候（毫秒时间戳），决定要不要再写 */
  seenAt: number
}

/**
 * 路由缓存：只放 active 的路由。过期的条目不删，库连不上时还拿来用（库恢复后照常以库为准）；
 * 所以库通着的时候要拿库里的改动来核对（reconcile），不然留下的可能是用户迁走之前的实例。
 * 条目数有上限，超出时丢最久没用的。
 */
export class RouteCache {
  private readonly map = new Map<string, CachedRoute>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  constructor(ttlMs: number, maxEntries = 200_000) { this.ttlMs = ttlMs; this.maxEntries = maxEntries }

  get(user: string, now: number): { route: CachedRoute; fresh: boolean } | undefined {
    const route = this.map.get(user)
    if (!route) return undefined
    // 挪到末尾：Map 按插入顺序遍历，最前面的就是最久没用的
    this.map.delete(user); this.map.set(user, route)
    return { route, fresh: now < route.freshUntil }
  }

  set(user: string, instance: string, seenAt: number, now: number): CachedRoute {
    const route: CachedRoute = { instance, freshUntil: now + this.ttlMs, seenAt }
    this.map.delete(user)
    this.map.set(user, route)
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value!)
    return route
  }

  /** 库里改过的路由：正在迁移的删掉，换了实例的换成新的；没缓存过的不管 */
  reconcile(routes: readonly { user: string; instance: string; state: 'active' | 'moving' }[], now: number): void {
    for (const r of routes) {
      const cached = this.map.get(r.user)
      if (!cached) continue
      if (r.state === 'moving') this.map.delete(r.user)
      else if (cached.instance !== r.instance) this.set(r.user, r.instance, cached.seenAt, now)
    }
  }

  delete(user: string): void { this.map.delete(user) }
  get size(): number { return this.map.size }
}

/** last_seen_at 要不要写：距库里的值超过 seenSeconds 才写 */
export const seenDue = (seenAt: number, now: number, seenSeconds: number): boolean => now - seenAt >= seenSeconds * 1000

/** 不活跃：最近一次请求早于 activeDays 天前 */
export const isInactive = (seenAt: number, now: number, activeDays: number): boolean => now - seenAt > activeDays * 86_400_000

/** 逐跳头：转发时不带过去（RFC 9110 §7.6.1），Connection 里点名的也去掉 */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

/** rawHeaders 形式（[名, 值, 名, 值…]）去掉逐跳头；给了 upstreamHost 就把 Host 换成它，其余全部保留（含重复的头） */
export function forwardHeaders(raw: readonly string[], upstreamHost?: string): string[] {
  const named = new Set<string>()
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]!.toLowerCase() === 'connection') for (const t of raw[i + 1]!.split(',')) named.add(t.trim().toLowerCase())
  }
  const out: string[] = []
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase()
    if (HOP_BY_HOP.has(name) || named.has(name)) continue
    if (upstreamHost !== undefined && name === 'host') continue
    out.push(raw[i]!, raw[i + 1]!)
  }
  if (upstreamHost !== undefined) out.push('Host', upstreamHost)
  return out
}

/** 日志里的路径：去掉查询串（里面有 user 等参数，日志里已经单独记了用户） */
export const logPath = (url: string | undefined): string => (url ?? '').split('?')[0]!.slice(0, 200)
