#!/usr/bin/env node
/**
 * 调试参数的目标域题目 D01～D11：研发在工作台上给自己的会话指定参数，效果和正式请求带同样的 inputs 一样；
 * 用户身份默认只能选白名单里的；用户会话设不了；没开时没有这个入口。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/debug-params.mjs [--keep]
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const KEY = 'e2e-key', PROXY_KEY = 'debug-params-e2e-proxy-key-0123456789-0123456789'
const DEV = { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'dev' }
const PATH = '/dsh-serve/debug-params'
let enabled = true, users = '[test-1, test-2]', open = false
const env = await createEnv({
  name: 'debug-params', plugins: ['client-api', 'component-debug', 'proxy-auth', '../tests/e2e/fixtures/turn-user'],
  env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal, "
    + 'contextKeys: [channel, user_id, operator_role, device_model, language]'
    + ', debugParams: {enabled: ' + enabled + ', users: ' + users + ', anyUser: ' + open + ', allowCustom: ' + open + ', fields: [{key: user_id, label: 用户}, {key: device_model, label: 机型}, '
    + '{key: operator_role, label: 熟练度, options: [{value: novice, label: 新手}, {value: skilled, label: 熟练工}]}, {key: channel, label: 渠道, options: [{value: app}, {value: pc}]}, '
    + '{key: language, label: 语种, options: [{value: zh, label: 中文}, {value: en, label: 英文}]}]}}\n',
})
const { check, section } = env
const http = async (method, path, body, headers = DEV) => {
  const r = await fetch(env.base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) })
  const text = await r.text(); let json; try { json = JSON.parse(text) } catch { /* 网页兜底 */ }
  return { status: r.status, body: json }
}
const rpc = async (endpoint, args) => { const r = await env.rpc(endpoint, DEV, args); try { const j = JSON.parse(r.text); return j.payload ?? j.result ?? j } catch { return { raw: r.status + r.text.slice(0, 200) } } }
const ready = () => http('GET', '/v1/parameters', undefined, { authorization: 'Bearer ' + KEY }).then((r) => r.status === 200, () => false)
const boot = async () => { await env.start({}, { ready }); await until(async () => (await rpc('session/list', { _request: {} })).ok, 20000, '工作台接口就绪') }
const create = async () => { const r = await rpc('session/create', { request: { cwd: env.cwd } }); const id = r.value?.sessionId ?? r.value?.session?.sessionId; if (!id) throw new Error('建会话失败 ' + JSON.stringify(r).slice(0, 400)); return id }
const events = async (id) => JSON.stringify((await rpc('session/events', { request: { address: { kind: 'session', sessionId: id }, limit: 200 } })).value ?? '')
const prompt = async (id, text) => {
  const before = (await events(id)).split('"turn/end"').length
  const r = await rpc('session/prompt', { request: { sessionId: id, requestId: randomUUID(), content: [{ type: 'text', text }], mode: 'queue' } })
  if (!r.ok) throw new Error('提问失败 ' + JSON.stringify(r).slice(0, 300))
  return until(async () => { const t = await events(id); return t.split('"turn/end"').length > before && t }, 20000, '这一轮结束')
}
const set = (id, inputs, headers) => http('POST', PATH, { sessionId: id, inputs }, headers)
const ask = async (query, inputs) => (await http('POST', '/v1/chat-messages', { query, user: 'u1', inputs, response_mode: 'blocking' }, { authorization: 'Bearer ' + KEY })).body
const PARAMS = { user_id: 'test-1', device_model: 'M-100', operator_role: 'skilled', channel: 'app', language: 'en' }
const EXPECT = '上下文取值[channel=app,user_id=test-1,operator_role=skilled,device_model=M-100,language=en]'

let failed
try {
  await boot()
  section('D01 参数进入首条消息，和正式请求一样')
  const s1 = await create()
  const saved = await set(s1, PARAMS)
  check('D01 保存成功', saved.status === 200, JSON.stringify(saved))
  const e1 = await prompt(s1, '第1问：看取值')
  check('D01 模型收到五个字段', e1.includes(EXPECT), e1.match(/上下文取值\[[^\]]*\]/)?.[0] ?? '没有')
  const formal = await ask('第1问：看取值', PARAMS)
  check('D01 正式请求带同样的 inputs，模型收到的一样', formal.answer?.includes(EXPECT), formal.answer)
  const e1b = await prompt(s1, '第2问：继续')
  const blocks = JSON.parse(e1b); const msgs = []
  JSON.stringify(blocks, (k, v) => { if (v?.type === 'user/message') msgs.push(JSON.stringify(v)); return v })
  check('D01 第二条消息不再重复拼', msgs.length >= 2 && msgs.filter((m) => m.includes('[请求上下文]')).length === 1 && msgs[0].includes('[请求上下文]'), msgs.length + ' 条，带上下文的 ' + msgs.filter((m) => m.includes('[请求上下文]')).length)

  section('D02 业务插件取到身份和参数')
  const e2 = await prompt(s1, '第3问：查身份')
  check('D02 身份是所选用户，机型能按字段取到', e2.includes('本轮用户[test-1]机型[M-100]'), e2.match(/本轮用户\[[^\]]*\](机型\[[^\]]*\])?/)?.[0])

  section('D03 两个会话互不影响；没设的没有身份')
  const [s2, s3] = [await create(), await create()]
  await set(s2, { user_id: 'test-2', device_model: 'M-200' })
  const [a, b, c] = await Promise.all([prompt(s1, '第4问：查身份'), prompt(s2, '第1问：查身份'), prompt(s3, '第1问：查身份')])
  check('D03 各取到自己的', a.lastIndexOf('本轮用户[test-1]') > 0 && !a.includes('test-2') && b.includes('本轮用户[test-2]机型[M-200]') && !b.includes('test-1'))
  check('D03 没设参数的会话没有身份、也没有上下文', c.includes('本轮用户[无]') && !c.includes('[请求上下文]'))

  section('D04 首条消息之后锁定')
  const late = await set(s1, { device_model: 'M-999' })
  check('D04 再改被拒 409', late.status === 409, JSON.stringify(late.body))

  section('D05 不合法的被拒')
  const s4 = await create()
  const bad = await Promise.all([set(s4, { user_id: 'someone' }), set(s4, { nope: 'x' }), set(s4, { language: 'fr' }), set(s4, { device_model: 'a\nuser_id: test-1' }), set('../x', {})])
  check('D05 白名单外的用户 403，其余 400', bad.map((r) => r.status).join() === '403,400,400,400,400', bad.map((r) => r.status).join())
  const anon = await fetch(env.base + PATH, { redirect: 'manual' })
  const keyed = await http('POST', PATH, { sessionId: s4, inputs: {} }, { authorization: 'Bearer ' + KEY })
  check('D05 没登录工作台的调不了（带接口 key 也不行）', anon.status === 401 && keyed.status === 401, anon.status + ' ' + keyed.status)

  section('D06 用户会话设不了')
  const own = await set(formal.conversation_id, { user_id: 'test-1' })
  check('D06 403，正式请求的身份不变', own.status === 403 && (await ask('第1问：查身份', { user_id: 'test-1' })).answer.includes('本轮用户[u1]'), JSON.stringify(own.body))

  section('D07 重启后还在')
  const s5 = await create()
  await prompt(s5, '第1问：占位'); // 让会话落盘
  await env.stop(); await boot(); await sleep(300)
  const again = await http('GET', PATH + '?sessionId=' + s1)
  check('D07 参数还能看到，仍是锁定的', again.body?.inputs?.device_model === 'M-100' && again.body.locked === true, JSON.stringify(again.body))
  const e7 = await prompt(s1, '第5问：查身份')
  check('D07 接着问，身份还在', (e7.match(/本轮用户\[test-1\]/g) ?? []).length >= 3)

  section('D08 从白名单里去掉后立即失效')
  users = '[test-2]'; env.writePatch()
  await env.stop(); await boot()
  const e8 = await prompt(s1, '第6问：查身份')
  check('D08 不再给身份', e8.includes('本轮用户[无]'))

  section('D10 放开之后：任意用户、自定义参数')
  open = true; env.writePatch()
  await env.stop(); await boot()
  const s6 = await create()
  const free = await set(s6, { user_id: 'someone-else', device_model: 'M-1', site: 'S-9' })
  const e10 = await prompt(s6, '第1问：查身份')
  check('D10 名单外的用户能用，业务插件取到', free.status === 200 && e10.includes('本轮用户[someone-else]机型[M-1]'), JSON.stringify(free.body))
  check('D10 自定义参数插件读得到；不在 contextKeys 里，不进消息', /字段\[[^\]]*\bsite\b/.test(e10) && !e10.includes('site: S-9'))
  const loose = await Promise.all([set(await create(), { '1x': 'a' }), set(await create(), { language: 'fr' }), set(formal.conversation_id, { user_id: 'x' })])
  check('D10 名字不对、下拉值不对、用户会话仍然被拒', loose.map((r) => r.status).join() === '400,400,403', loose.map((r) => r.status).join())

  section('D11 会话标题认得出来')
  const s7 = await create()
  await prompt(s7, '第1问：普通会话')
  const titles = JSON.stringify((await rpc('session/list', { _request: {} })).value)
  check('D11 调试会话叫「调试：问题」，没设参数的不受影响', titles.includes('"调试：第1问：查身份"') && !titles.includes('调试：第1问：普通会话'), titles.match(/"title":"[^"]*"/g)?.join())

  section('D09 没开时没有入口')
  enabled = false; env.writePatch()
  await env.stop(); await boot()
  const off = await http('GET', PATH)
  check('D09 接口不存在，设过的会话也没有身份', off.body?.enabled !== true && (await prompt(s2, '第2问：查身份')).includes('本轮用户[无]'), 'HTTP ' + off.status)
} catch (e) { failed = e }
process.exit(await env.finish(failed) ? 1 : 0)
