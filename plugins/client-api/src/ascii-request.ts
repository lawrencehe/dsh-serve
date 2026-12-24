/**
 * 发往指定地址的模型请求，把 JSON 正文里的非 ASCII 字符写成 \uXXXX 转义（配置 asciiRequestUrls，默认不开）。
 *
 * 模型接口前面有 Web 应用防火墙时，中文提示词和思考内容里的「#」「or」「换行加等号」凑在一起，会被误判成 SQL 注入而返回 403。
 * 转义是标准 JSON 写法，对端解析出来的内容一字不差，对端不用改。
 *
 * 做法：包住全局 fetch。模型 SDK 每次请求都现取全局 fetch，所以客户端、工作台、业务插件发起的模型请求都覆盖得到。
 * 这段代码站在所有模型请求的主流程上：只换请求体，不碰响应和中断信号；任何拿不准的情况一律原样放行。
 */
import type { Context } from '@deepseek-ai/cordis'

export const toAsciiJson = (text: string): string =>
  text.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))

/** 配置里的地址必须是完整的 http(s) 地址；路径按整段比，/v1 不会匹配到 /v10 */
export function urlMatcher(urls: readonly string[]): (url: string) => boolean {
  const rules = urls.map((raw) => {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol)) throw new Error('asciiRequestUrls 只支持 http(s) 地址：' + raw)
    return { origin: u.origin, path: u.pathname.replace(/\/+$/, '') }
  })
  return (url) => {
    if (!URL.canParse(url)) return false
    const u = new URL(url)
    return rules.some((r) => u.origin === r.origin && (u.pathname === r.path || u.pathname.startsWith(r.path + '/')))
  }
}

export function asciiFetch(next: typeof fetch, matches: (url: string) => boolean): typeof fetch {
  return (input, init) => {
    if (typeof init?.body !== 'string' || input instanceof Request || !matches(String(input))) return next(input, init)
    const headers = new Headers(init.headers)
    if (!/\bjson\b/i.test(headers.get('content-type') ?? '')) return next(input, init)
    headers.delete('content-length')   // 长度变了，由 fetch 重新算
    return next(input, { ...init, headers, body: toAsciiJson(init.body) })
  }
}

export function installAsciiRequest(ctx: Context, urls: readonly string[]): void {
  if (!urls.length) return
  const matches = urlMatcher(urls)
  ctx.effect(() => {
    const original = globalThis.fetch
    let active = true
    const wrapped = asciiFetch(original, (url) => active && matches(url))
    globalThis.fetch = wrapped
    return () => {
      active = false   // 别人在外面又包了一层时撤不下来，至少不再改请求
      if (globalThis.fetch === wrapped) globalThis.fetch = original
    }
  }, 'client-api.ascii-request')
}
