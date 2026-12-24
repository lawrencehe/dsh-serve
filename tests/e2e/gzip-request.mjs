#!/usr/bin/env node
/**
 * client-api「模型请求正文 gzip」（gzipRequestUrls）的目标域题目：不开时原样；开了以后模型收到的都是带 Content-Encoding: gzip 的压缩正文、
 * 解压后一字不差，用户端和工作台的会话都生效，多轮、停止照常；只对配置的地址生效；地址写错不影响提问。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/gzip-request.mjs [--keep]      先在 plugins/client-api 里 npm run build
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const KEY = 'e2e-key', PROXY_KEY = 'e2e-proxy-0123456789abcdef0123456789abcdef'
let urls = []
const env = await createEnv({
  name: 'gzip-request', plugins: ['client-api', 'proxy-auth'], env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal, gzipRequestUrls: " + JSON.stringify(urls) + '}\n',
})
const { check, section, model } = env
const auth = { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)
const restart = async (value) => { await env.stop(); urls = value; env.writePatch(); await env.start({}, { ready }) }
const send = (query, id, mode) => fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: auth, body: JSON.stringify({ query, user: 'u1', conversation_id: id, response_mode: mode, inputs: {} }) })
const ask = async (query, id = '') => { const r = await send(query, id, 'blocking'), b = await r.json().catch(() => ({})); return { ok: r.status === 200, answer: b.answer ?? '', id: b.conversation_id, status: r.status } }
/** 请求头写了 gzip，网线上的字节也确实是 gzip（魔数 1f 8b） */
const isGzip = (r) => r.encoding === 'gzip' && r.raw[0] === 0x1f && r.raw[1] === 0x8b
const isPlain = (r) => r.encoding === undefined && r.raw[0] === 0x7b
/** 假模型收到过的、含这段文字的最后一次请求 */
const got = (text) => model.state.log.findLast((r) => JSON.stringify(r.body).includes(JSON.stringify(text).slice(1, -1)))
const TEXT = '：泵车😀“引号”é or# ' + String.fromCharCode(10) + '9=1，反斜杠' + String.fromCharCode(92)

let failed
try {
  section('1 默认不开')
  await env.start({}, { ready })
  const a = await ask('第1问' + TEXT)
  check('有回答，请求原样发出（没压缩）', a.ok && !!got('第1问' + TEXT) && isPlain(got('第1问' + TEXT)), a.answer)

  section('2 打开')
  await restart(['http://127.0.0.1:' + model.port + '/v1'])
  model.state.log.length = 0
  const b = await ask('第2问' + TEXT, a.id)
  check('重启前的会话续聊正常，历史完整', b.ok && b.answer.includes('看到2个提问'), b.answer)
  check('模型收到的是 gzip，解压后一字不差', !!got('第2问' + TEXT) && isGzip(got('第2问' + TEXT)))
  const c = await ask('第1问，新会话')
  check('新会话正常', c.ok && c.answer.includes('看到1个提问'), c.answer)
  await sleep(1000)
  check('期间的每一次模型请求（含起标题）都是 gzip', model.state.log.length >= 2 && model.state.log.every(isGzip), model.state.log.length + ' 次')

  section('3 工作台的会话也生效')
  const rpc = async (method, args) => { const r = await env.rpc(method, { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' }, args); return JSON.parse(r.text).result }
  const sid = (await rpc('session/create', { request: {} }))?.value?.sessionId
  await rpc('session/prompt', { request: { sessionId: sid, requestId: randomUUID(), content: [{ type: 'text', text: '第1问，工作台' + TEXT }], mode: 'queue' } })
  const w = await until(() => got('第1问，工作台' + TEXT), 20000, '工作台的模型请求').catch(() => undefined)
  check('工作台发起的模型请求是 gzip', !!w && isGzip(w))

  section('4 停止')
  const r = await send('第3问，慢答', a.id, 'streaming'), reader = r.body.getReader(), dec = new TextDecoder()
  let text = '', task
  while (!task) { const { value, done } = await reader.read(); if (done) break; text += dec.decode(value, { stream: true }); if (text.includes('"event":"message"')) task = /"task_id":"([^"]+)"/.exec(text)?.[1] }
  const slow = got('第3问，慢答')
  await fetch(env.base + '/v1/chat-messages/' + task + '/stop', { method: 'POST', headers: auth, body: JSON.stringify({ user: 'u1' }) })
  check('逐字下发，叫停后模型那头的请求也断开', !!task && await until(() => slow.closed, 5000, '断开').then(() => true, () => false))
  await reader.cancel().catch(() => {})
  const d = await until(async () => { const x = await ask('第4问', a.id); return x.ok && x }, 10000, '停止后续聊').catch(() => ({}))
  check('停止后能接着问', !!d.ok, d.answer)

  section('5 只对配置的地址生效；写错不影响提问')
  await restart(['http://127.0.0.1:' + model.port + '/v10', 'https://llm.example.com/'])
  const e = await ask('第1问，别的地址' + TEXT)
  check('地址不匹配时原样发出', e.ok && isPlain(got('第1问，别的地址' + TEXT)))
  await restart(['不是地址'])
  check('地址写错：照常回答', (await ask('第1问')).ok)
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)