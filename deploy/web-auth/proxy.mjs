// dsh 网页登录代理：公网域名 → 本代理（账号密码登录）→ dsh 容器。
// 用 dsh 镜像自带的 node 跑，无第三方依赖。代码经 ConfigMap 挂进来，见同目录 README.md。
//  - 账号：USERS_FILE（K8S Secret 挂载的 JSON：{"用户名": "scrypt$N$r$p$salt$hash"}），每 15 秒按内容重读，增删账号不用重启；
//    删掉的账号下次请求就失效。
//  - 会话：HMAC 签名的 Cookie（用户名 + 到期时间），签名密钥 SESSION_KEY；换 SESSION_KEY 即让所有人重新登录。
//  - 转给 dsh 时加 X-DSH-Serve-Proxy-Auth: PROXY_KEY（dsh 插件 proxy-auth 只认这个头）和 X-DSH-Serve-User；
//    客户端自带的 X-DSH-Serve-* 头一律删掉，防伪造。
//  - /v1/（client-api）在公网一律 403：业务网关走集群内 Service 直连 dsh，不经过这里。
// 环境变量都由 k8s.yaml.tpl 给，没有内置默认值：缺了直接退出，免得悄悄连到别处。
import http from 'node:http'
import net from 'node:net'
import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const env = (k) => { const v = process.env[k]; if (v === undefined || v === '') { console.error('缺环境变量 ' + k); process.exit(1) } return v }
const PORT = Number(env('PORT'))
const UP_HOST = env('UPSTREAM_HOST')
const UP_PORT = Number(env('UPSTREAM_PORT'))
const USERS_FILE = env('USERS_FILE')
const PROXY_KEY = env('PROXY_KEY')
const SESSION_KEY = env('SESSION_KEY')
const SESSION_DAYS = Number(env('SESSION_DAYS'))
const TITLE = env('LOGIN_TITLE')
const COOKIE = 'dsh_serve_auth'
// 公网不放行的路径前缀：client-api 的路由前缀（默认 /v1）。改了插件的 routePrefix 要同步改这里
const BLOCKED = env('BLOCKED_PREFIXES').split(',').filter(Boolean)
if (!(PORT > 0) || !(UP_PORT > 0) || !(SESSION_DAYS > 0)) { console.error('PORT / UPSTREAM_PORT / SESSION_DAYS 要是正数'); process.exit(1) }
if (PROXY_KEY.length < 32 || SESSION_KEY.length < 32) { console.error('PROXY_KEY / SESSION_KEY 至少 32 字符'); process.exit(1) }

// ---------- 账号 ----------
let users = {}; let usersRaw = ''
function loadUsers() {
  try {
    const raw = readFileSync(USERS_FILE, 'utf8')
    if (raw === usersRaw) return
    const parsed = JSON.parse(raw)
    users = parsed && typeof parsed === 'object' ? parsed : {}
    usersRaw = raw
    log('users loaded', { count: Object.keys(users).length })
  } catch (e) { log('users load failed', { error: String(e) }) }
}
loadUsers(); setInterval(loadUsers, 15000).unref()

function verifyPassword(user, password) {
  const rec = Object.hasOwn(users, user) ? users[user] : undefined
  // 不存在的用户也算一次 scrypt，避免按耗时猜用户名
  const parts = (typeof rec === 'string' ? rec : 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(86)).split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, N, r, p, salt, hash] = parts
  const want = Buffer.from(hash, 'base64url')
  const got = scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64url'), want.length, { N: +N, r: +r, p: +p, maxmem: 256 * 1024 * 1024 })
  return typeof rec === 'string' && timingSafeEqual(got, want)
}

// ---------- 会话 Cookie ----------
const sign = (s) => createHmac('sha256', SESSION_KEY).update(s).digest('base64url')
function issue(user) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400
  const body = Buffer.from(JSON.stringify({ u: user, e: exp })).toString('base64url')
  return body + '.' + sign(body)
}
function parseCookies(h) {
  const out = {}
  for (const part of String(h ?? '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}
function sessionUser(req) {
  const v = parseCookies(req.headers.cookie)[COOKIE]
  if (!v) return
  const [body, sig] = v.split('.')
  if (!body || !sig) return
  const a = Buffer.from(sig), b = Buffer.from(sign(body))
  if (a.length !== b.length || !timingSafeEqual(a, b)) return
  try {
    const { u, e } = JSON.parse(Buffer.from(body, 'base64url').toString())
    if (typeof u !== 'string' || !(e > Date.now() / 1000) || !Object.hasOwn(users, u)) return
    return u
  } catch { return }
}
const stripOwnCookie = (h) => String(h ?? '').split(';').map(s => s.trim()).filter(s => s && !s.startsWith(COOKIE + '=')).join('; ')

// ---------- 登录限速：每个 IP 15 分钟内最多失败 10 次 ----------
const fails = new Map()
const clientIp = (req) => String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || ''
function limited(ip) {
  const f = fails.get(ip); const now = Date.now()
  if (!f || now - f.t > 15 * 60000) return false
  return f.n >= 10
}
function failed(ip) {
  const f = fails.get(ip); const now = Date.now()
  if (!f || now - f.t > 15 * 60000) fails.set(ip, { n: 1, t: now }); else f.n++
}
setInterval(() => { const now = Date.now(); for (const [k, f] of fails) if (now - f.t > 15 * 60000) fails.delete(k) }, 60000).unref()

function log(msg, extra = {}) { console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })) }

// ---------- 页面 ----------
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') && !n.startsWith('/_auth/')) ? n : '/'
function loginPage(res, { next = '/', error = '', status = 200 } = {}) {
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>登录 · ' + esc(TITLE) + '</title><style>' +
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f5f7;color:#1f2328}' +
    'form{background:#fff;padding:32px 28px;border-radius:12px;box-shadow:0 2px 16px rgba(0,0,0,.08);width:min(340px,88vw)}' +
    'h1{font-size:20px;margin:0 0 4px}p.s{margin:0 0 20px;color:#656d76;font-size:13px}' +
    'label{display:block;font-size:13px;margin:12px 0 6px}input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d0d7de;border-radius:8px;font-size:15px}' +
    'button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:8px;background:#1f6feb;color:#fff;font-size:15px;cursor:pointer}' +
    '.e{margin-top:14px;color:#cf222e;font-size:13px}</style></head><body>' +
    '<form method="post" action="/_auth/login"><h1>' + esc(TITLE) + '</h1><p class="s">内部后台，请用分配的账号登录</p>' +
    '<input type="hidden" name="next" value="' + esc(next) + '">' +
    '<label for="u">账号</label><input id="u" name="username" autocomplete="username" required autofocus>' +
    '<label for="p">密码</label><input id="p" name="password" type="password" autocomplete="current-password" required>' +
    '<button type="submit">登录</button>' + (error ? '<div class="e">' + esc(error) + '</div>' : '') + '</form></body></html>'
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' })
  res.end(html)
}
const cookieAttrs = (maxAge) => '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    req.on('error', reject)
  })
}

// ---------- 转发 ----------
function upstreamHeaders(req, user) {
  const h = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.startsWith('x-dsh-serve-')) continue
    h[k] = v
  }
  const c = stripOwnCookie(req.headers.cookie)
  if (c) h.cookie = c; else delete h.cookie
  h['x-dsh-serve-proxy-auth'] = PROXY_KEY
  h['x-dsh-serve-user'] = encodeURIComponent(user)
  const xff = req.headers['x-forwarded-for']
  h['x-forwarded-for'] = (xff ? xff + ', ' : '') + (req.socket.remoteAddress ?? '')
  return h
}
const blocked = (url) => { const p = url.split('?')[0]; return BLOCKED.some(b => p === b || (b.endsWith('/') && p.startsWith(b))) }

const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/'
  const path = url.split('?')[0]
  if (path === '/_auth/healthz') { res.writeHead(200); res.end('ok'); return }
  if (blocked(url)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('forbidden'); return }

  if (path === '/_auth/login') {
    if (req.method === 'GET') {
      const next = new URL(url, 'http://x').searchParams.get('next')
      if (sessionUser(req)) { res.writeHead(303, { location: safeNext(next) }); res.end(); return }
      loginPage(res, { next: safeNext(next) }); return
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
    const ip = clientIp(req)
    let form
    try { form = new URLSearchParams(await readBody(req)) } catch { res.writeHead(413); res.end(); return }
    const user = (form.get('username') ?? '').trim(); const next = safeNext(form.get('next'))
    if (limited(ip)) { log('login rate-limited', { ip, user }); loginPage(res, { next, error: '失败次数太多，请 15 分钟后再试', status: 429 }); return }
    if (!user || !verifyPassword(user, form.get('password') ?? '')) {
      failed(ip); log('login failed', { ip, user })
      loginPage(res, { next, error: '账号或密码不对', status: 401 }); return
    }
    fails.delete(ip); log('login ok', { ip, user })
    res.writeHead(303, { location: next, 'set-cookie': COOKIE + '=' + issue(user) + cookieAttrs(SESSION_DAYS * 86400), 'cache-control': 'no-store' })
    res.end(); return
  }
  if (path === '/_auth/logout') {
    res.writeHead(303, { location: '/_auth/login', 'set-cookie': COOKIE + '=' + cookieAttrs(0) }); res.end(); return
  }

  const user = sessionUser(req)
  if (!user) {
    const wantsHtml = req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
    if (wantsHtml) { res.writeHead(302, { location: '/_auth/login?next=' + encodeURIComponent(safeNext(url)), 'cache-control': 'no-store' }); res.end(); return }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); res.end('login required'); return
  }
  const up = http.request({ host: UP_HOST, port: UP_PORT, method: req.method, path: url, headers: upstreamHeaders(req, user) }, (ur) => {
    res.writeHead(ur.statusCode ?? 502, ur.rawHeaders.length ? ur.rawHeaders : ur.headers)
    ur.pipe(res)
  })
  up.on('error', (e) => { log('upstream error', { error: String(e), path }); if (!res.headersSent) { res.writeHead(502); res.end('bad gateway') } else res.destroy() })
  res.on('close', () => { if (!res.writableFinished) up.destroy() })
  req.pipe(up)
})

server.on('upgrade', (req, socket, head) => {
  const url = req.url ?? '/'
  const user = sessionUser(req)
  if (blocked(url) || !user) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return }
  const h = upstreamHeaders(req, user)
  const upSock = net.connect(UP_PORT, UP_HOST, () => {
    let raw = req.method + ' ' + url + ' HTTP/1.1\r\n'
    for (const [k, v] of Object.entries(h)) for (const vv of [v].flat()) if (vv !== undefined) raw += k + ': ' + String(vv).replace(/[\r\n]/g, '') + '\r\n'
    upSock.write(raw + '\r\n')
    if (head?.length) upSock.write(head)
    upSock.pipe(socket); socket.pipe(upSock)
  })
  const end = () => { socket.destroy(); upSock.destroy() }
  upSock.on('error', end); socket.on('error', end); upSock.on('close', end); socket.on('close', end)
})

server.headersTimeout = 30000
server.requestTimeout = 0          // SSE / 长连接不限时
server.keepAliveTimeout = 65000
server.listen(PORT, () => log('listening', { port: PORT, upstream: UP_HOST + ':' + UP_PORT }))
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(); setTimeout(() => process.exit(0), 5000).unref() })
