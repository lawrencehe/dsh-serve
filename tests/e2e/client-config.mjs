#!/usr/bin/env node
/**
 * 客户端接入配置页的目标域题目 N01～N09：在页面上改的配置不重启就对下一次提问生效，写进配置文件、重启后还在，
 * 不丢文件里原有的配置，不打断正在进行的回答；不是管理员的只能看；填错的、过期的保存被拒。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/client-config.mjs [--keep]
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEnv, until } from './harness.mjs'

const KEY = 'e2e-key', PROXY_KEY = 'client-config-e2e-proxy-key-0123456789-0123456789'
const as = (user) => ({ 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': encodeURIComponent(user) })
const ADMIN = as('管理员'), OTHER = as('other')
const env = await createEnv({
  name: 'client-config', plugins: ['client-api', 'proxy-auth', 'portal', '../tests/e2e/fixtures/emit-component'],
  env: { DSH_SERVE_CLIENT_API_KEY: KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  // 预设故意不配：就是「装好了业务插件、忘了配接入层」的样子
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'my-data') + "', cwd: '" + e.workspace + "', appName: 题目应用, contextKeys: [scene], configPage: {admins: [管理员]}}\n",
})
const { check, section } = env
const http = async (method, path, body, headers = ADMIN) => {
  const r = await fetch(env.base + path, { method, redirect: 'manual', headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) })
  const text = await r.text(); let json; try { json = JSON.parse(text) } catch { /* 网页 */ }
  return { status: r.status, body: json, text }
}
const auth = { authorization: 'Bearer ' + KEY }
const API = '/client-config/api/config'
const state = async (who) => (await http('GET', API, undefined, who)).body
const value = (s, key) => s.fields.find((f) => f.key === key).value
const save = async (patch, { who = ADMIN, revision, header = { 'x-client-config': '1' } } = {}) => http('POST', API, { patch, revision: revision ?? (await state(ADMIN)).revision }, { ...who, ...header })
const ask = async (query, id = '') => (await http('POST', '/v1/chat-messages', { query, user: 'u1', conversation_id: id, inputs: { scene: 'ASK', device_model: 'M-1' }, response_mode: 'blocking' }, auth)).body
// 起标题的请求也带着提问，但没有工具，跳过
const lastTools = () => (env.model.state.log.findLast((r) => r.body.tools?.length)?.body.tools ?? []).map((t) => t.function?.name).sort()
const ready = () => http('GET', '/v1/parameters', undefined, auth).then((r) => r.status === 200, () => false)
const boot = async () => { await env.start({}, { ready }); await until(async () => (await http('GET', API)).status === 200, 20000, '配置页就绪') }

let failed
try {
  await boot()
  const pid = env.child.pid

  section('N01 要登录；能看到当前值，看不到密钥')
  check('N01 没登录看不到页面和接口', ![200].includes((await http('GET', '/client-config/', undefined, {})).status) && ![200].includes((await http('GET', API, undefined, {})).status))
  check('N01 客户端的接口 key 打不开', (await http('GET', API, undefined, auth)).status !== 200)
  const page = await http('GET', '/client-config/')
  check('N01 登录后能打开页面', page.status === 200 && page.text.includes('客户端接入配置') && page.text.includes('返回工作台'))
  const s0 = await state()
  check('N01 当前值和配置文件一致', value(s0, 'agentPreset') === '' && value(s0, 'contextKeys').join() === 'scene' && value(s0, 'componentEventAliases').length === 0, JSON.stringify(s0.fields.map((f) => f.value)))
  check('N01 返回里没有密钥', !JSON.stringify(s0).includes(KEY) && !JSON.stringify(s0).includes(PROXY_KEY))
  check('N01 登记在「平台页面」里', (await http('GET', '/dsh-serve/pages')).text.includes('/client-config/'))

  section('N02 没选预设有告警；选了以后新会话换预设，不重启')
  check('N02 有告警', s0.warnings.some((w) => w.includes('没有选预设模式')), s0.warnings.join())
  await ask('第1问：你好')
  const bare = lastTools()
  const r2 = await save({ agentPreset: 'minimal' })
  check('N02 保存成功、告警消失', r2.status === 200 && value(r2.body, 'agentPreset') === 'minimal' && r2.body.warnings.length === 0, r2.text.slice(0, 300))
  const c2 = await ask('第1问：你好')
  const minimal = lastTools()
  check('N02 下一个新会话用上了新预设（模型拿到的工具变了）', minimal.length > 0 && minimal.join() !== bare.join(), bare.length + ' 个工具 → ' + minimal.length + ' 个')

  section('N03 上下文字段改完立即生效')
  const c3a = await ask('第1问：看上下文')
  await save({ contextKeys: ['scene', 'device_model'] })
  const c3b = await ask('第1问：看上下文')
  check('N03 改之前只有 scene，改之后多了 device_model', c3a.answer.includes('上下文字段[scene]') && c3b.answer.includes('上下文字段[scene,device_model]'), c3a.answer + ' / ' + c3b.answer)

  section('N04 组件事件名改完立即生效，已有的会话也算')
  check('N04 没配时业务插件自己事件名发的组件收不到', !JSON.stringify(c2.events).includes('card'), JSON.stringify(c2.events))
  await save({ componentEventAliases: ['my-app/component'] })
  const c4 = await ask('第2问：继续', c2.conversation_id)
  check('N04 配了以后收到，且只有一个', c4.events.filter((e) => e.event === 'card').length === 1, JSON.stringify(c4.events))

  section('N05 不打断正在进行的回答')
  const before = env.model.state.slowStarted
  const slow = ask('第1问：慢答')
  await until(() => env.model.state.slowStarted > before, 10000, '慢答开始')
  check('N05 回答中途保存成功', (await save({ contextKeys: ['scene', 'device_model', 'language'] })).status === 200)
  const done = await slow
  check('N05 那一轮完整答完', done.answer?.includes('慢199'), String(done.answer).slice(-30))
  check('N05 从头到尾没有重启', env.child.pid === pid && !env.child.done)

  section('N06 权限和防误操作')
  const seen = await state(OTHER)
  check('N06 不是管理员的能看、标明不能改', seen.editable === false && value(seen, 'agentPreset') === 'minimal')
  check('N06 不是管理员的保存被拒 403', (await save({ agentPreset: 'standard' }, { who: OTHER })).status === 403)
  check('N06 没带专门的请求头被拒 403', (await save({ agentPreset: 'standard' }, { header: {} })).status === 403)
  check('N06 没登录的保存被拒', (await save({ agentPreset: 'standard' }, { who: {} })).status !== 200)

  section('N07 填错的、过期的都不保存')
  const s7 = await state()
  const wrong = [[{ agentPreset: 'nope' }, '没有这个预设'], [{ apiKeyEnv: 'X' }, '不能在这里改'], [{ contextKeys: ['a b'] }, '格式不对'], [{ componentEventAliases: ['x'] }, '格式不对']]
  for (const [patch, message] of wrong) { const r = await save(patch); check('N07 ' + JSON.stringify(patch) + ' 被拒', r.status === 400 && r.body.error.includes(message), r.text) }
  check('N07 别人先改过，旧页面保存被拒 409', (await save({ contextKeys: ['scene'] }, { revision: s7.revision - 1 })).status === 409)
  const both = await Promise.all([save({ contextKeys: ['scene'] }, { revision: s7.revision }), save({ contextKeys: ['channel'] }, { revision: s7.revision })])
  check('N07 两个人同时保存，只成一个', both.map((r) => r.status).sort().join() === '200,409', both.map((r) => r.status).join())

  section('N08 写进配置文件，原有的配置还在，重启后还在')
  const final = await state(), text = readFileSync(env.patchFile, 'utf8')
  check('N08 配置文件里有新值，也保留了没改的几项', ['minimal', 'my-app/component', 'my-data', '题目应用', '管理员'].every((x) => text.includes(x)), text.slice(text.indexOf('dsh-serve-client-api') - 10, text.indexOf('dsh-serve-client-api') + 500))
  await env.stop(); await boot()
  const again = await state()
  check('N08 重启后值不变', JSON.stringify(again.fields.map((f) => f.value)) === JSON.stringify(final.fields.map((f) => f.value)))
  const c8 = await ask('第3问：继续', c2.conversation_id)
  check('N08 重启后旧会话接着问，组件照常', c8.answer?.includes('看到3个提问') && c8.events.some((e) => e.event === 'card'), JSON.stringify(c8).slice(0, 200))

  section('N09 改了什么查得到')
  const last = again.history.find((h) => h.changes.agentPreset)
  check('N09 谁、从什么改成什么', last?.by === '管理员' && last.changes.agentPreset.from === '' && last.changes.agentPreset.to === 'minimal', JSON.stringify(last))
  check('N09 被拒的不记', !JSON.stringify(again.history).includes('nope') && again.history.every((h) => h.by === '管理员'))
} catch (e) { failed = e }
process.exit(await env.finish(failed) ? 1 : 0)
