// 题目用（tests/e2e/plugin-pack.mjs）：GET /pack-user-b 返回本插件 import 到的 @dsh-serve/e2e-pack-lib 的版本
export const name = 'e2e-pack-user-b'
export function apply(ctx) {
  async function handler(_req, res) {
    let body
    try { body = { version: (await import('@dsh-serve/e2e-pack-lib')).version } } catch (e) { body = { error: String(e?.message ?? e) } }
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': buf.length })
    res.end(buf)
  }
  ctx.inject(['webServer'], (wctx) => { wctx.effect(() => wctx.webServer.register({ kind: 'prefix', path: '/pack-user-b', handler }), 'e2e-pack-user-b') })
}
