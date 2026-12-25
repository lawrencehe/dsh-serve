/** 页面和查询接口。登录由前面的登录代理负责，这里只认它的信任头。只有 GET。 */
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { UsageConfig } from './config.ts'
import { addDays, dayOf, dayStart, isDay } from './logic.ts'
import type { UsageStore } from './store.ts'

const PAGE = readFileSync(new URL('../page.html', import.meta.url))
const MAX_DAYS = 366

export function trusted(header: string | string[] | undefined, key: string): boolean {
  if (typeof header !== 'string' || key.length < 32) return false
  const a = Buffer.from(header), b = Buffer.from(key)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function createHttp(config: UsageConfig, store: Pick<UsageStore, 'summary'>, onError: (e: unknown) => void): Server {
  const send = (res: ServerResponse, status: number, body: Buffer | object, type = 'application/json; charset=utf-8'): void => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    res.writeHead(status, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(buf)
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/healthz') return send(res, 200, { ok: true })
    if (!trusted(req.headers['x-dsh-serve-proxy-auth'], config.proxyKey)) return send(res, 401, { error: 'login required' })
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' })
    if (url.pathname !== config.route && !url.pathname.startsWith(config.route + '/')) return send(res, 404, { error: 'not found' })
    const path = url.pathname.slice(config.route.length).replace(/\/+$/, '') || '/'
    if (path === '/') return send(res, 200, PAGE, 'text/html; charset=utf-8')
    if (path === '/api/summary') {
      const today = dayOf(Date.now()), to = url.searchParams.get('to') ?? today, from = url.searchParams.get('from') ?? (isDay(to) ? addDays(to, -29) : '')
      if (!isDay(from) || !isDay(to) || from > to || dayStart(to) - dayStart(from) >= MAX_DAYS * 86400_000) return send(res, 400, { error: 'from / to 应为 YYYY-MM-DD，最长 ' + MAX_DAYS + ' 天' })
      return send(res, 200, { today, now: Date.now(), pairWarnRatio: config.pairWarnRatio, intervalMinutes: config.intervalMinutes, ...(await store.summary(from, to)) })
    }
    return send(res, 404, { error: 'not found' })
  }
  return createServer((req, res) => {
    handle(req, res).catch((e) => { onError(e); if (!res.headersSent) send(res, 500, { error: '查询失败，见服务日志' }); else res.destroy() })
  })
}
