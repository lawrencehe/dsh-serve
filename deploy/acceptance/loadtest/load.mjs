// 发压端：经 client-api 的 /v1/chat-messages 流式提问，每个虚拟用户一个独立 user（即一个工作区）。
// node load.mjs conc  <dsh地址> <key> <并发列表> <每档秒数>       并发档：每人一问接一问，始终 N 轮同时进行
// node load.mjs fill  <dsh地址> <key> <会话数列表> <每会话轮数> <并发> [用户数] [等待秒数] [快照]  驻留档：不断开新会话，看空闲会话占的内存
//   用户数 0（默认）= 每个会话换新用户；N = 固定 N 个用户轮流开新会话（N 须是并发的整数倍，同一用户不会同时开两个会话）
//   等待秒数：每档跑完等多久再量内存（配合 idleReleaseMs，让会话先释放），默认 5
//   快照 1：每档量完在被测 Pod 的 /data 写一份堆快照
// 问什么：环境变量 LOAD_QUERY（默认一句通用的话）；每问开头固定带「第N问：<用户>」，假模型靠它分轮。LOAD_INPUTS 是提问时带的 inputs（JSON）。
import http from 'node:http'
const QUERY = process.env.LOAD_QUERY || '请用三句话介绍一下你能做什么', INPUTS = JSON.parse(process.env.LOAD_INPUTS || '{}')
const [mode, base, key, list, a4, a5] = process.argv.slice(2)
const host = new URL(base), agent = new http.Agent({ keepAlive: false })
const tag = Date.now().toString(36)
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) }
const get = (url) => new Promise(ok => http.get(url, { timeout: 60000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { ok(JSON.parse(b)) } catch { ok(null) } }) }).on('error', () => ok(null)))
const probe = p => get('http://' + host.hostname + ':9099/' + p)
const mock = () => get(process.env.MOCK + '/stats')
function ask(user, conv, n) {
  return new Promise(ok => {
    const t0 = performance.now(); let first = 0, last = 0, gap = 0, cid = conv, end = false, err = '', buf = '', frames = 0
    const body = JSON.stringify({ query: '第' + n + '问：' + user + ' ' + QUERY, user, conversation_id: conv || '', response_mode: 'streaming', inputs: INPUTS })
    const fin = () => ok({ ok: end && !err && frames > 0, err: err || (end ? (frames ? '' : 'empty') : 'cut'), ttfb: first - t0, gap, total: performance.now() - t0, cid })
    const req = http.request({ host: host.hostname, port: host.port, path: '/v1/chat-messages', method: 'POST', agent, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' } }, res => {
      if (res.statusCode !== 200) err = 'http' + res.statusCode
      res.setEncoding('utf8')
      res.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const m = f.match(/^data: (.*)$/m); if (!m) continue
        let j; try { j = JSON.parse(m[1]) } catch { continue }
        cid = j.conversation_id || cid
        if (j.event === 'message') { const now = performance.now(); frames++; if (!first) first = now; else gap = Math.max(gap, now - last); last = now }
        if (j.event === 'message_end') end = true
        if (j.event === 'error') err = 'sse:' + String(j.message).slice(0, 80) } })
      res.on('end', fin); res.on('error', e => { err = e.code || 'reset'; fin() })
    })
    req.setTimeout(180000, () => { err = 'timeout'; req.destroy() })
    req.on('error', e => { err ||= e.code || 'neterr'; fin() }); req.end(body)
  })
}
const out = o => console.log(JSON.stringify(o))
const summary = r => ({ turns: r.length, errs: r.filter(x => !x.ok).length, errKinds: [...new Set(r.filter(x => !x.ok).map(x => x.err))].slice(0, 4), ttfbP50: pct(r.filter(x => x.ok).map(x => x.ttfb), .5), ttfbP95: pct(r.filter(x => x.ok).map(x => x.ttfb), .95), gapP95: pct(r.filter(x => x.ok).map(x => x.gap), .95), totalP50: pct(r.filter(x => x.ok).map(x => x.total), .5), totalP95: pct(r.filter(x => x.ok).map(x => x.total), .95) })
if (mode === 'conc') {
  for (const n of list.split(',').map(Number)) {
    const secs = +a4, r = []; let measuring = false, stop = false
    const users = Array.from({ length: n }, async (_, i) => {
      await new Promise(f => setTimeout(f, Math.random() * 12000))
      let cid = '', k = 0
      while (!stop) { const x = await ask(tag + 'c' + n + 'u' + i, cid, ++k); cid = x.ok ? x.cid : ''; if (measuring) r.push(x); if (!x.ok) await new Promise(f => setTimeout(f, 1000)); if (k % 5 === 0) cid = '' }
    })
    await new Promise(f => setTimeout(f, 20000)); await probe('reset'); await mock(); measuring = true
    await new Promise(f => setTimeout(f, secs * 1000)); measuring = false
    const p = await probe('x'), mk = await mock(); stop = true
    await Promise.all(users)
    out({ conc: n, ...summary(r), perMin: Math.round(r.length / secs * 60), dsh: p, mock: mk })
    if (!p || r.filter(x => !x.ok).length > r.length * .2) { out({ stop: 'dsh 不可用或错误过多' }); break }
  }
} else if (mode === 'resume') {
  const n = +list, all = f => Promise.all(Array.from({ length: n }, (_, i) => f(i)))
  out({ step: '开始', dsh: await probe('gc') })
  const one = await all(i => ask(tag + 'r' + i, '', 1)); out({ step: '第一问', ...summary(one), dsh: await probe('gc') })
  await new Promise(f => setTimeout(f, +a4 * 1000)); out({ step: '空闲后', dsh: await probe('gc') })
  const two = await all(i => ask(tag + 'r' + i, one[i].cid, 2)); out({ step: '续问', ...summary(two), sameConv: two.every((x, i) => x.cid === one[i].cid), dsh: await probe('gc') })
} else {
  const turns = +a4, par = +a5, users = +(process.argv[8] || 0), wait = +(process.argv[9] || 5), snap = process.argv[10] === '1'; let made = 0
  if (users && users % par) throw new Error('用户数须是并发的整数倍')
  const step = users / par, seen = Array(par).fill(0)
  out({ sessions: 0, users: users || 'new', dsh: await probe('gc'), snap: snap ? await probe('snap') : undefined })
  for (const target of list.split(',').map(Number)) {
    const r = []
    await Promise.all(Array.from({ length: par }, async (_, w) => { while (made < target) { made++; const u = users ? tag + 'p' + (w + par * (seen[w]++ % step)) : tag + 's' + made; let cid = ''; for (let k = 1; k <= turns; k++) { const x = await ask(u, cid, k); r.push(x); if (!x.ok) break; cid = x.cid } } }))
    await new Promise(f => setTimeout(f, wait * 1000))
    const p = await probe('gc')
    out({ sessions: target, ...summary(r), dsh: p, snap: snap ? await probe('snap') : undefined })
    if (!p || r.filter(x => !x.ok).length > r.length * .2) { out({ stop: 'dsh 不可用或错误过多' }); break }
  }
}
