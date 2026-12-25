/** 统计服务的配置：全部来自环境变量。前缀 DSH_SERVE_USAGE_；库地址和信任头沿用 dsh 容器那一组变量名。 */

export interface PgConfig { host: string; port: number; database: string; user: string; password: string }
export interface BizRule { name: string; prefixes: string[] }

export interface UsageConfig {
  host: string
  port: number
  /** 页面和接口的路径前缀，和登录代理里配的一致 */
  route: string
  /** 登录代理的信任头，和 dsh 容器同一个值 */
  proxyKey: string
  pg: PgConfig
  /** 统计表放在哪个 schema */
  schema: string
  /** 下面每个子目录是一个实例的日志目录，子目录名就是实例名 */
  logRoot: string
  /** 用户标识以这些开头的不统计 */
  excludePrefixes: string[]
  /** 按工具名前缀归业务 */
  bizRules: BizRule[]
  intervalMinutes: number
  /** 每次重算最近几天（含今天） */
  recalcDays: number
  /** 提问时间和流水开始时间最多差多少秒算同一次 */
  pairSeconds: number
  /** 某天配对率低于它，页面提示耗时和 token 不完整 */
  pairWarnRatio: number
}

type Env = Record<string, string | undefined>

function num(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  const v = Number(raw)
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`环境变量 ${name} 不合法：${raw}（应在 ${min}～${max} 之间）`)
  return v
}

export function parseBizRules(raw: string | undefined): BizRule[] {
  if (!raw?.trim()) return []
  let v: unknown
  try { v = JSON.parse(raw) } catch { throw new Error('DSH_SERVE_USAGE_BIZ_RULES 不是合法的 JSON') }
  const ok = Array.isArray(v) && v.every((r) => r && typeof r.name === 'string' && r.name && Array.isArray(r.prefixes) && r.prefixes.length && r.prefixes.every((p: unknown) => typeof p === 'string' && p))
  if (!ok) throw new Error('DSH_SERVE_USAGE_BIZ_RULES 应为 [{"name": "业务名", "prefixes": ["工具名前缀"]}]')
  return (v as BizRule[]).map(({ name, prefixes }) => ({ name, prefixes }))
}

export function loadConfig(env: Env, { forJob = false }: { forJob?: boolean } = {}): UsageConfig {
  const missing: string[] = []
  const need = (name: string): string => { const v = env[name]?.trim() ?? ''; if (!v) missing.push(name); return v }
  const pg: PgConfig = {
    host: need('DSH_SERVE_SESSION_PG_HOST'),
    port: num(env, 'DSH_SERVE_SESSION_PG_PORT', 5432, 1, 65535),
    database: env.DSH_SERVE_SESSION_PG_DATABASE?.trim() || 'dsh_serve',
    user: need('DSH_SERVE_USAGE_PG_USER'),
    password: need('DSH_SERVE_USAGE_PG_PASSWORD'),
  }
  const proxyKey = forJob ? '' : need('DSH_SERVE_PROXY_KEY')
  const logRoot = need('DSH_SERVE_USAGE_LOG_ROOT')
  if (missing.length) throw new Error('缺少环境变量：' + missing.join('、'))
  if (!forJob && proxyKey.length < 32) throw new Error('DSH_SERVE_PROXY_KEY 至少 32 字符')
  const schema = env.DSH_SERVE_USAGE_SCHEMA?.trim() || 'dsh_usage'
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('DSH_SERVE_USAGE_SCHEMA 只能用小写字母、数字、下划线：' + schema)
  const route = '/' + (env.DSH_SERVE_USAGE_ROUTE?.trim() || '/usage').replace(/^\/+|\/+$/g, '')
  if (route === '/') throw new Error('DSH_SERVE_USAGE_ROUTE 不能是根路径')
  return {
    host: env.DSH_SERVE_USAGE_HOST?.trim() || '0.0.0.0',
    port: num(env, 'DSH_SERVE_USAGE_PORT', 8080, 0, 65535),
    route, proxyKey, pg, schema, logRoot,
    excludePrefixes: (env.DSH_SERVE_USAGE_EXCLUDE_PREFIXES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    bizRules: parseBizRules(env.DSH_SERVE_USAGE_BIZ_RULES),
    intervalMinutes: num(env, 'DSH_SERVE_USAGE_INTERVAL_MINUTES', 60, 1, 1440),
    recalcDays: num(env, 'DSH_SERVE_USAGE_RECALC_DAYS', 3, 1, 366),
    pairSeconds: num(env, 'DSH_SERVE_USAGE_PAIR_SECONDS', 10, 1, 600),
    pairWarnRatio: num(env, 'DSH_SERVE_USAGE_PAIR_WARN_RATIO', 0.9, 0, 1),
  }
}
