/**
 * @dsh-serve/dsh-plugin-proxy-auth：让 dsh 信任前面的登录代理（deploy/web-auth/proxy.mjs），取代逐人发启动 token 链接。
 *
 * 带 X-DSH-Serve-Proxy-Auth: <DSH_SERVE_PROXY_KEY> 的请求认证为 owner（和 token 登录的浏览器同一权限）。
 * 这个 key 只在代理和 dsh 容器里有，集群里其他 Pod 连 dsh Service 也伪造不了。
 * 没配环境变量或太短时本插件不注册，dsh 照旧只认自己的 token Cookie。不改 dsh 源码，只用 connection.authentication 扩展点。
 */
import { timingSafeEqual } from 'node:crypto'

export const name = 'dsh-serve-proxy-auth'
export const inject = ['connection', 'connection.authentication']

export function apply(ctx, config = {}) {
  const envName = config.keyEnv || 'DSH_SERVE_PROXY_KEY'
  const header = String(config.header || 'x-dsh-serve-proxy-auth').toLowerCase()
  const key = process.env[envName] ?? ''
  if (key.length < 32) {
    ctx.logger?.warn?.(envName + ' 未设置或短于 32 字符，dsh-serve-proxy-auth 不生效')
    return
  }
  const expected = Buffer.from(key)
  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  const read = (headers) => {
    if (!headers) return undefined
    if (typeof headers.get === 'function') return headers.get(header) ?? undefined
    const v = headers[header]
    return Array.isArray(v) ? v[0] : v
  }
  ctx.connection.authentication.register({
    authenticate(request) {
      const v = read(request.headers)
      if (typeof v !== 'string') return undefined
      const got = Buffer.from(v)
      return got.length === expected.length && timingSafeEqual(got, expected) ? peer : undefined
    },
  })
  ctx.logger?.info?.('dsh-serve-proxy-auth: 已信任登录代理')
}
