/**
 * 路由组件的配置：全部来自环境变量，不读文件。前缀 DSH_SERVE_ROUTER_；库和 Bearer key 沿用 dsh 容器那一组变量名（同一个库、同一个 key）。
 */

export interface PgConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
}

export interface RouterConfig {
  host: string
  port: number
  /** 和 client-api 同一个 Bearer key */
  apiKey: string
  pg: PgConfig
  /** 实例地址模板，{instance} 换成实例名，如 http://{instance}.dsh-headless.ns.svc.cluster.local:3080 */
  instanceUrl: string
  /** 个别实例的固定地址，优先于模板（单实例阶段 dsh 还是 Deployment + 普通 Service 时用） */
  instanceUrls: Record<string, string>
  /** 路由在内存里缓存多久；迁移用户时管理脚本至少要等这么久 */
  cacheSeconds: number
  /** 所有 open 实例的剩余名额合计低于总容量的这个比例就告警 */
  alertRatio: number
  /** 占用数只算最近多少天有请求的用户 */
  activeDays: number
  /** 不活跃（超过 activeDays 没来）的用户回来时，是否重新分配到人数最少的实例；默认否，留在原实例 */
  reassignInactive: boolean
  /** last_seen_at 每个用户最多多久写一次 */
  seenSeconds: number
  /** 定时核对容量、刷新实例列表的间隔 */
  checkSeconds: number
  /** 后台探库的间隔；/readyz 只读探测结果 */
  probeSeconds: number
  /** 一次探库最多等多久，超过算不通 */
  probeTimeoutMs: number
  /** 迁移中返回 503 时的 Retry-After */
  retryAfterSeconds: number
  /** 连实例的建连超时（只管建连，不管回答多长） */
  connectTimeoutMs: number
  /** Node http 服务端超时，见 docs/DSH-Serve.md「用户路由」 */
  requestTimeoutMs: number
  headersTimeoutMs: number
  keepAliveTimeoutMs: number
  /** 收到 SIGTERM 后最多等在途请求多久 */
  shutdownSeconds: number
  /** 新登记实例的默认容量 */
  defaultCapacity: number
}

type Env = Record<string, string | undefined>

function num(env: Env, name: string, fallback: number, { min = 0, max = Number.MAX_SAFE_INTEGER }: { min?: number; max?: number } = {}): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`环境变量 ${name} 不合法：${raw}（应在 ${min}～${max} 之间）`)
  return value
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  if (['1', 'true', 'yes'].includes(raw)) return true
  if (['0', 'false', 'no'].includes(raw)) return false
  throw new Error(`环境变量 ${name} 不合法：${raw}（应为 0 或 1）`)
}

export function parseInstanceUrls(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {}
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 不是合法的 JSON：' + raw) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 应为 {"实例名": "http://…"}')
  const out: Record<string, string> = {}
  for (const [name, url] of Object.entries(parsed)) {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 里 ' + name + ' 的地址不合法：' + String(url))
    out[name] = url.replace(/\/+$/, '')
  }
  return out
}

/** 只读管理脚本（route.sh）用得到的部分时，不要求 Bearer key 和实例地址 */
export function loadConfig(env: Env, { forAdmin = false }: { forAdmin?: boolean } = {}): RouterConfig {
  const missing: string[] = []
  const need = (name: string): string => { const v = env[name]?.trim() ?? ''; if (!v) missing.push(name); return v }
  const apiKey = forAdmin ? (env.DSH_SERVE_CLIENT_API_KEY?.trim() ?? '') : need('DSH_SERVE_CLIENT_API_KEY')
  if (/[\r\n]/.test(apiKey)) throw new Error('DSH_SERVE_CLIENT_API_KEY 中间带换行')
  const pg: PgConfig = {
    host: need('DSH_SERVE_SESSION_PG_HOST'),
    port: num(env, 'DSH_SERVE_SESSION_PG_PORT', 5432, { min: 1, max: 65535 }),
    database: env.DSH_SERVE_SESSION_PG_DATABASE?.trim() || 'dsh_serve',
    user: need('DSH_SERVE_SESSION_PG_USER'),
    password: need('DSH_SERVE_SESSION_PG_PASSWORD'),
  }
  const instanceUrl = env.DSH_SERVE_ROUTER_INSTANCE_URL?.trim() ?? ''
  const instanceUrls = parseInstanceUrls(env.DSH_SERVE_ROUTER_INSTANCE_URLS)
  if (instanceUrl && !instanceUrl.includes('{instance}')) throw new Error('DSH_SERVE_ROUTER_INSTANCE_URL 里要有 {instance} 占位：' + instanceUrl)
  if (!forAdmin && !instanceUrl && Object.keys(instanceUrls).length === 0) missing.push('DSH_SERVE_ROUTER_INSTANCE_URL 或 DSH_SERVE_ROUTER_INSTANCE_URLS')
  if (missing.length) throw new Error('缺少环境变量：' + missing.join('、'))
  return {
    host: env.DSH_SERVE_ROUTER_HOST?.trim() || '0.0.0.0',
    port: num(env, 'DSH_SERVE_ROUTER_PORT', 8080, { min: 0, max: 65535 }),
    apiKey,
    pg,
    instanceUrl: instanceUrl.replace(/\/+$/, ''),
    instanceUrls,
    cacheSeconds: num(env, 'DSH_SERVE_ROUTER_CACHE_SECONDS', 10, { min: 0, max: 3600 }),
    alertRatio: num(env, 'DSH_SERVE_ROUTER_ALERT_RATIO', 0.2, { min: 0, max: 1 }),
    activeDays: num(env, 'DSH_SERVE_ROUTER_ACTIVE_DAYS', 30, { min: 1, max: 3650 }),
    reassignInactive: bool(env, 'DSH_SERVE_ROUTER_REASSIGN_INACTIVE', false),
    seenSeconds: num(env, 'DSH_SERVE_ROUTER_SEEN_SECONDS', 3600, { min: 0 }),
    checkSeconds: num(env, 'DSH_SERVE_ROUTER_CHECK_SECONDS', 300, { min: 1 }),
    probeSeconds: num(env, 'DSH_SERVE_ROUTER_PROBE_SECONDS', 5, { min: 1, max: 3600 }),
    probeTimeoutMs: num(env, 'DSH_SERVE_ROUTER_PROBE_TIMEOUT_MS', 2000, { min: 100, max: 60000 }),
    retryAfterSeconds: num(env, 'DSH_SERVE_ROUTER_RETRY_AFTER', 5, { min: 1 }),
    connectTimeoutMs: num(env, 'DSH_SERVE_ROUTER_CONNECT_TIMEOUT_MS', 5000, { min: 100 }),
    requestTimeoutMs: num(env, 'DSH_SERVE_ROUTER_REQUEST_TIMEOUT_MS', 0),
    headersTimeoutMs: num(env, 'DSH_SERVE_ROUTER_HEADERS_TIMEOUT_MS', 60000, { min: 1000 }),
    keepAliveTimeoutMs: num(env, 'DSH_SERVE_ROUTER_KEEPALIVE_TIMEOUT_MS', 75000),
    shutdownSeconds: num(env, 'DSH_SERVE_ROUTER_SHUTDOWN_SECONDS', 300, { min: 0 }),
    defaultCapacity: num(env, 'DSH_SERVE_ROUTER_DEFAULT_CAPACITY', 200, { min: 1 }),
  }
}
