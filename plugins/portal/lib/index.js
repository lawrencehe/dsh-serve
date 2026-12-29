/**
 * @dsh-serve/dsh-plugin-portal：工作台左侧栏的「平台页面」。说明见本目录 README.md。
 *
 * 提供服务 dshServePages：别的插件注册了给人看的页面，就在旁边登记一条，插件停用时登记随之撤掉。
 * 不是 dsh 插件的页面（独立服务）写在配置 links 里。界面在 client.js，清单从 LIST_PATH 取。
 */
import { createPages } from './pages.js'

export const name = 'dsh-serve-portal'
export const LIST_PATH = '/dsh-serve/pages'

export function apply(ctx, config = {}) {
  const pages = createPages()
  for (const link of Array.isArray(config.links) ? config.links : []) {
    // 一条写错不能连累整个入口
    try { pages.register(link) } catch (e) { ctx.logger?.warn?.('portal: 配置 links 里有一条没生效：%s', e.message) }
  }
  ctx.provide('dshServePages', { register: pages.register })

  ctx.inject(['webServer'], (wctx) => {
    // auth 不写：默认 required，登录了才看得到
    wctx.effect(() => wctx.webServer.register({ kind: 'exact', path: LIST_PATH, handler(req, res) {
      const ok = req.method === 'GET' || req.method === 'HEAD'
      const body = Buffer.from(JSON.stringify(ok ? { groups: pages.groups() } : { error: 'method not allowed' }))
      res.writeHead(ok ? 200 : 405, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
    } }), 'portal: routes')
  })
}
