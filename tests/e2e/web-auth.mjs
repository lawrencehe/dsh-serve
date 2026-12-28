#!/usr/bin/env node
/**
 * 登录代理的目标域题目：不登录什么都看不到；登录后默认去 0 号实例；/_instances 只能到清单里的实例的监控页，
 * 借它打不开别的实例的工作台；/usage 转给统计服务；没配这两项时和以前一样。不需要 dsh。
 *   node tests/e2e/web-auth.mjs           测 deploy/web-auth/proxy.mjs
 *   PROXY_FILE=<路径> node tests/e2e/web-auth.mjs   测某个项目自己的副本
 */
import { spawn } from 'node:child_process'
import { scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PROXY = process.env.PROXY_FILE || new URL('../../deploy/web-auth/proxy.mjs', import.meta.url).pathname
const KEY = 'p'.repeat(40), work = mkdtempSync(join(tmpdir(), 'web-auth-'))
let pass = 0, fail = 0
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : '  ' + detail)) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const listen = (server, host, port = 0) => new Promise((ok, no) => { server.once('error', no); server.listen(port, host, () => ok(server.address().port)) })
const upstream = (name) => http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ name, url: req.url, headers: req.headers })) })
  .on('upgrade', (req, socket) => { socket.end('HTTP/1.1 101 Switching Protocols\r\nx-from: ' + name + '\r\n\r\n') })

// 实例名 2、3、4 对应 127.0.0.2～4，同一个端口；4 号不启动
const i2 = upstream('i2'), i3 = upstream('i3'), stats = upstream('usage')
const port = await listen(i2, '127.0.0.2'); await listen(i3, '127.0.0.3', port)
const statsPort = await listen(stats, '127.0.0.1')
const salt = Buffer.from('0123456789abcdef')
writeFileSync(join(work, 'users.json'), JSON.stringify({ ops: ['scrypt', 1024, 8, 1, salt.toString('base64url'), scryptSync('pw', salt, 64, { N: 1024, r: 8, p: 1 }).toString('base64url')].join('$') }))
const children = []
async function proxy(extra, tries = 3) {
  const probe = net.createServer(), p = await listen(probe, '127.0.0.1'); await new Promise((r) => probe.close(r))
  const child = spawn(process.execPath, [PROXY], { stdio: ['ignore', 'ignore', 'inherit'], env: { PATH: process.env.PATH, PORT: String(p), UPSTREAM_HOST: '127.0.0.2', UPSTREAM_PORT: String(port), USERS_FILE: join(work, 'users.json'), PROXY_KEY: KEY, SESSION_KEY: 's'.repeat(40), SESSION_DAYS: '1', LOGIN_TITLE: 'T', BLOCKED_PREFIXES: '/v1/,/v1', ...extra } })
  children.push(child)
  // 用 http.request：fetch 会先把路径里的 .. 化简掉，测不到。每次新连接：连接池会把升级成 WebSocket 的旧连接再拿来用，偶发 socket hang up
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port: p, path, method, headers, agent: false }, (res) => { let t = ''; res.on('data', (d) => { t += d }); res.on('end', () => { let json; try { json = JSON.parse(t) } catch { json = undefined } ok({ status: res.statusCode, headers: res.headers, json, text: t }) }) })
    r.on('upgrade', (res, s) => { s.destroy(); ok({ status: res.statusCode, headers: res.headers }) }); r.on('error', no); r.end(body)
  })
  for (let i = 0; i < 100 && child.exitCode === null; i++) { if (await call('/_auth/healthz').then((r) => r.status === 200, () => false)) break; await sleep(50) }
  // 端口是先探测再启动的，偶尔会被别的程序抢走：换一个再来
  if (child.exitCode !== null && tries > 1) return proxy(extra, tries - 1)
  const login = await call('/_auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=ops&password=pw' })
  const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0]
  return { call, login, cookie, get: (path, o = {}) => call(path, { ...o, headers: { cookie, ...o.headers } }) }
}
const ws = { connection: 'Upgrade', upgrade: 'websocket' }
try {
  const a = await proxy({ INSTANCES: '2,3,4', INSTANCE_HOST: '127.0.0.{instance}', USAGE_UPSTREAM: '127.0.0.1:' + statsPort })
  console.log('W1 登录')
  check('账号密码对，拿到 Cookie', a.login.status === 303 && a.cookie.length > 20, String(a.login.status))
  for (const p of ['/', '/_instances', '/_instances/3/ops-monitor/', '/usage/', '/usage/api/summary']) check('没登录打不开 ' + p, (await a.call(p)).status === 401)
  const page = await a.call('/usage/?x=1', { headers: { accept: 'text/html' } })
  check('浏览器没登录：跳登录页，登录后回到原地址', page.status === 302 && page.headers.location === '/_auth/login?next=' + encodeURIComponent('/usage/?x=1'), page.headers.location)

  console.log('W2 默认去 0 号实例')
  const root = await a.get('/ops-monitor/?a=1')
  check('原地址不变，路径和参数原样', root.json?.name === 'i2' && root.json.url === '/ops-monitor/?a=1', root.text)
  check('/v1 仍然不放行', (await a.get('/v1/parameters')).status === 403)

  console.log('W3 选实例')
  const list = await a.get('/_instances')
  check('清单：标出默认的和不通的', JSON.stringify(list.json) === JSON.stringify({ default: '2', instances: [{ name: '2', ok: true }, { name: '3', ok: true }, { name: '4', ok: false }] }), list.text)
  const m3 = await a.get('/_instances/3/ops-monitor/api/summary?from=1&to=2', { headers: { 'x-dsh-serve-user': 'forged', 'x-dsh-serve-proxy-auth': 'forged', 'x-dsh-serve-anything': '1', 'x-plugin-pack': '1' } })
  check('转到选中的实例，去掉前缀，参数原样', m3.json?.name === 'i3' && m3.json.url === '/ops-monitor/api/summary?from=1&to=2', m3.text)
  check('带上信任头和账号，客户端伪造的被换掉', m3.json?.headers['x-dsh-serve-proxy-auth'] === KEY && m3.json.headers['x-dsh-serve-user'] === 'ops')
  check('客户端带的其他 x-dsh-serve- 头一律删掉；plugin-pack 页面写操作用的头（x-plugin-pack）原样转过去', m3.json?.headers['x-dsh-serve-anything'] === undefined && m3.json.headers['x-plugin-pack'] === '1', JSON.stringify(m3.json?.headers))
  check('不通的实例返回 502，不会落到别的实例', (await a.get('/_instances/4/ops-monitor/')).status === 502)
  for (const p of ['/_instances/', '/_instances/3', '/_instances/3/', '/_instances/3/api/session', '/_instances/3/ops-monitorx', '/_instances/9/ops-monitor/', '/_instances/3/ops-monitor/../api/session', '/_instances/3/ops-monitor/%2e%2e/api', '/_instances/3/ops-monitor%2f..%2fapi', '/_instances/3//ops-monitor/', '/_instances/3/ops-monitor/..\\api', '/_instances/../usage/', '/_instances/3/v1/parameters']) {
    const r = await a.get(p); check('不放行 ' + p, r.status === 404, r.status + ' ' + r.text)
  }
  check('只能看不能改：POST 返回 405', (await a.get('/_instances/3/ops-monitor/', { method: 'POST' })).status === 405)

  console.log('W4 统计页')
  const u = await a.get('/usage/api/summary?from=1')
  check('转给统计服务，路径原样，带信任头', u.json?.name === 'usage' && u.json.url === '/usage/api/summary?from=1' && u.json.headers['x-dsh-serve-proxy-auth'] === KEY, u.text)
  check('登录 Cookie 不往后传', !String(u.json?.headers.cookie ?? '').includes(a.cookie))
  check('前缀只按整段匹配：/usagex 仍去 0 号实例', (await a.get('/usagex')).json?.name === 'i2')

  console.log('W5 WebSocket')
  const w = await a.get('/api/remote.mux', { headers: ws })
  check('工作台的照常转到 0 号实例', w.status === 101 && w.headers['x-from'] === 'i2', String(w.status))
  check('没登录、监控页和统计页的路径都不接', (await a.call('/api/remote.mux', { headers: ws })).status === 401 && (await a.get('/_instances/3/ops-monitor/', { headers: ws })).status === 401 && (await a.get('/usage/', { headers: ws })).status === 401)

  console.log('W6 两项都不配')
  const b = await proxy({})
  check('/usage 照旧去 dsh，没有实例清单，其余不变', (await b.get('/usage/')).json?.name === 'i2' && (await b.get('/_instances')).status === 404 && (await b.get('/x')).json?.name === 'i2')

  console.log('W7 登录 Cookie 的 Secure 属性')
  const sec = (x) => /;\s*Secure/i.test(String(x.login.headers['set-cookie']?.[0] ?? ''))
  check('默认带 Secure（只在 HTTPS 下发送）', sec(a) && sec(b))
  const c = await proxy({ COOKIE_SECURE: '0' })
  check('COOKIE_SECURE=0：不带 Secure，登录仍然成功，Cookie 可用', c.login.status === 303 && !sec(c) && (await c.get('/x')).json?.name === 'i2')
  check('COOKIE_SECURE=0：仍是 HttpOnly、SameSite=Lax', /HttpOnly/.test(String(c.login.headers['set-cookie'])) && /SameSite=Lax/.test(String(c.login.headers['set-cookie'])))
} catch (e) { fail++; console.error(e) } finally {
  for (const c of children) c.kill('SIGKILL')
  for (const s of [i2, i3, stats]) { s.close(); s.closeAllConnections() }
  rmSync(work, { recursive: true, force: true })
}
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败')
process.exit(fail ? 1 : 0)
