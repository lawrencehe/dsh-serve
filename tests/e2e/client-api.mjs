#!/usr/bin/env node
/**
 * client-api 的目标域题目：接入层有没有把它该做的事做对——鉴权、流式和阻塞、多轮、请求上下文、按用户隔离、
 * 会话管理、组件事件、停止和并发、空闲释放、每用户工作区、附件上传和引用、重启后还在、业务插件取本轮用户。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/client-api.mjs [--keep]      先在 plugins/client-api 里 npm run build
 * 会话和附件用 dsh 自带的本地存储，不需要 PG 和对象存储。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const KEY = 'e2e-key'
const env = await createEnv({
  name: 'client-api', plugins: ['client-api', '../tests/e2e/fixtures/turn-user'], env: { DSH_SERVE_CLIENT_API_KEY: KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal, appName: 题目应用, contextKeys: [scene, user_id], idleReleaseMs: 1500, maxConcurrentTurns: 2}\n",
})
const { check, section } = env
const auth = { authorization: 'Bearer ' + KEY }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)
const get = async (path, headers = auth) => { const r = await fetch(env.base + path, { headers }); return { status: r.status, body: await r.json().catch(() => ({})) } }
const post = async (path, body, headers = auth) => { const r = await fetch(env.base + path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) } }
const del = async (id, user) => (await fetch(env.base + '/v1/conversations/' + id, { method: 'DELETE', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ user }) })).status
const chatBody = (user, query, id, more = {}) => ({ query, user, conversation_id: id, inputs: { scene: 'ASK', user_id: user, secret_field: 'x' }, ...more })
async function ask(user, query, id = '', more = {}) { const r = await post('/v1/chat-messages', chatBody(user, query, id, { response_mode: 'blocking', ...more })); return { status: r.status, answer: r.body.answer ?? '', id: r.body.conversation_id ?? id, body: r.body } }
async function stream(user, query, id = '', onFrame) {
  const r = await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(chatBody(user, query, id, { response_mode: 'streaming' })) })
  const frames = []; let buf = ''
  for await (const chunk of r.body) {
    buf += Buffer.from(chunk).toString()
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2)
      const event = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1]
      if (!data) continue
      const f = { line: event, ...JSON.parse(data) }; frames.push(f); await onFrame?.(f)
    }
  }
  return { status: r.status, type: r.headers.get('content-type') ?? '', frames, kinds: frames.filter((f) => f.event !== 'ping').map((f) => f.event), answer: frames.filter((f) => f.event === 'message').map((f) => f.answer).join('') }
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
async function upload(user, headers = { ...auth, 'x-user-id': user }) { const f = new FormData(); f.append('file', new Blob([PNG], { type: 'image/png' }), 'p.png'); f.append('user', 'someone-else'); const r = await fetch(env.base + '/v1/files/upload', { method: 'POST', headers, body: f }); return { status: r.status, body: await r.json().catch(() => ({})) } }
const image = (id) => ({ files: [{ type: 'image', transfer_method: 'local_file', upload_file_id: id }] })

let failed
try {
  await env.start({}, { ready })

  section('1 鉴权')
  check('不带 key 401', (await get('/v1/parameters', {})).status === 401)
  check('key 不对 401', (await get('/v1/parameters', { authorization: 'Bearer wrong' })).status === 401)
  const info = await get('/v1/info'); check('带 key 200，应用名取配置', info.status === 200 && info.body.name === '题目应用', JSON.stringify(info.body).slice(0, 80))

  section('2 对话：流式、阻塞、多轮')
  const s1 = await stream('ua', '第1问：你好')
  check('流式是 SSE，每帧有 event 行且与 data 里的一致', s1.status === 200 && s1.type.startsWith('text/event-stream') && s1.frames.every((f) => f.line === f.event))
  check('流式以 message 开始、message_end 结束', s1.kinds[0] === 'message' && s1.kinds.at(-1) === 'message_end', s1.kinds.join(','))
  const cid = s1.frames[0].conversation_id
  check('同一轮各帧的会话号、消息号、任务号一致', new Set(s1.frames.filter((f) => f.event !== 'ping').map((f) => f.conversation_id + '|' + f.message_id + '|' + f.task_id)).size === 1 && !!cid)
  const b2 = await ask('ua', '第2问：继续', cid)
  check('阻塞式续聊，模型看得到上一问', b2.status === 200 && b2.answer.includes('看到2个提问') && b2.id === cid, b2.answer)
  check('空提问 400、不存在的会话 404', (await ask('ua', '')).status === 400 && (await ask('ua', '第1问', '00000000-0000-4000-8000-000000000000')).status === 404)

  section('3 请求上下文')
  const c1 = await ask('uc', '第1问：看上下文')
  check('只把配置里列的字段给模型', /上下文字段\[[^\]]*scene[^\]]*\]/.test(c1.answer) && c1.answer.includes('user_id') && !c1.answer.includes('secret_field'), c1.answer)

  // 用户在组件上的操作：每一轮都要完整到模型，历史里仍是用户的原话
  const sentToModel = (mark) => JSON.stringify(env.model.state.log.findLast((x) => JSON.stringify(x.body).includes(mark))?.body.messages ?? [])
  const act = [{ target: { componentId: 'card-7', stepId: 's1' }, action: 'submit', payload: { answerText: '100方' }, source: 'user' }]
  const c2 = await ask('uc', '第2问：提交组件', c1.id, { interaction: act })
  check('续聊带的组件操作完整交给模型', c2.status === 200 && sentToModel('第2问：提交组件').includes(JSON.stringify('interaction: ' + JSON.stringify(act)).slice(1, -1)), sentToModel('第2问：提交组件').slice(-400))
  const c3 = await ask('uc', '第3问：普通提问', c1.id, { interaction: null })
  check('interaction 为 null 时不加', c3.status === 200 && !sentToModel('第3问：普通提问').includes('interaction: null'))
  check('历史消息里仍是用户的原话', ((await get('/v1/messages?user=uc&limit=20&conversation_id=' + c1.id)).body.data ?? [])[1]?.query === '第2问：提交组件')

  section('4 按用户隔离')
  const mine = (await get('/v1/conversations?user=ua&limit=20')).body.data ?? [], others = (await get('/v1/conversations?user=ub&limit=20')).body.data ?? []
  check('自己的列表里有，别人的列表里没有', mine.some((c) => c.id === cid) && !others.some((c) => c.id === cid))
  check('别人看不了消息', (await get('/v1/messages?user=ub&conversation_id=' + cid)).status === 404)
  check('别人续不了', (await ask('ub', '第3问：冒充', cid)).status === 404)
  check('别人改不了名、删不了', (await post('/v1/conversations/' + cid + '/name', { user: 'ub', name: 'x' })).status === 404 && await del(cid, 'ub') === 404)
  const listAs = async (header, user) => (await get('/v1/conversations?limit=20&user=' + user, { ...auth, 'x-user-id': header })).status
  check('X-User-Id 和 user 不是同一个人 400，相同 200', await listAs('ub', 'ua') === 400 && await listAs('ua', 'ua') === 200)
  check('每个用户有自己的工作目录', existsSync(join(env.workspace, 'users/ua')) && existsSync(join(env.workspace, 'users/uc')))

  section('5 会话管理')
  const hist = (await get('/v1/messages?user=ua&limit=20&conversation_id=' + cid)).body.data ?? []
  check('历史消息正序、问答齐全', hist.length === 2 && hist[0].query.includes('第1问') && hist.every((m) => m.answer), hist.length + ' 条')
  check('改名', (await post('/v1/conversations/' + cid + '/name', { user: 'ua', name: '新名字' })).status === 200 && ((await get('/v1/conversations?user=ua&limit=20')).body.data ?? []).find((c) => c.id === cid)?.name === '新名字')
  check('反馈', (await post('/v1/messages/' + hist[0].id + '/feedbacks', { user: 'ua', rating: 'like' })).status === 200 && ((await get('/v1/messages?user=ua&limit=20&conversation_id=' + cid)).body.data ?? [])[0]?.feedback?.rating === 'like')

  section('6 组件事件')
  const g = await stream('ug', '第1问：发组件')
  const card = g.frames.find((f) => f.event === 'card')
  check('流式：组件是独立事件，正文里没有标签', !!card && card.scene === 'ask' && card.data?.a === 1 && !g.answer.includes('COMPONENT') && g.answer.includes('前文') && g.answer.includes('后文'), g.kinds.join(','))
  const gb = await ask('ug', '第2问：发组件', g.frames[0].conversation_id)
  check('阻塞：answer 只有正文，events 按顺序带组件', !gb.answer.includes('COMPONENT') && (gb.body.events ?? []).map((e) => e.event).join(',') === 'message,card,message', JSON.stringify((gb.body.events ?? []).map((e) => e.event)))
  const gh = (await get('/v1/messages?user=ug&limit=20&conversation_id=' + g.frames[0].conversation_id)).body.data ?? []
  check('历史：同样是正文加 events', gh.length === 2 && gh.every((m) => !m.answer.includes('COMPONENT') && (m.events ?? []).some((e) => e.event === 'card')))

  section('7 停止、同一会话并发、并发上限')
  let taskId
  const slow = stream('us', '第1问：慢答', '', async (f) => { if (!taskId && f.task_id) taskId = f.task_id })
  await until(() => taskId && env.model.state.slowStarted, 20000, '慢答开始')
  const sid = (await until(async () => ((await get('/v1/conversations?user=us&limit=5')).body.data ?? [])[0]?.id, 10000, '会话出现'))
  check('上一轮没结束时再发：400 conversation_busy', (await ask('us', '第2问：抢话', sid)).body.code === 'conversation_busy')
  const slow2 = stream('us2', '第1问：慢答')
  await until(() => env.model.state.slowStarted >= 2, 20000, '第二个慢答开始')
  check('超过并发上限：429', (await ask('us3', '第1问：第三个')).status === 429)
  const t0 = Date.now()
  check('停止接口返回成功', (await post('/v1/chat-messages/' + taskId + '/stop', { user: 'us' })).status === 200)
  const stopped = await slow
  check('停止后很快以 message_end 结束', stopped.kinds.at(-1) === 'message_end' && Date.now() - t0 < 5000, (Date.now() - t0) + ' ms')
  const after = await ask('us', '第2问：停止后续聊', sid)
  check('停止后能续聊', after.status === 200 && after.answer.includes('看到2个提问'), after.answer)
  await slow2   // 第二个慢答让它自己答完（约 10 秒），不留在后面占并发名额

  section('8 空闲释放后续聊')
  await sleep(4000)
  const r3 = await ask('ua', '第3问：隔了一会儿', cid)
  check('会话空闲被释放后再问，历史还在', r3.status === 200 && r3.answer.includes('看到3个提问'), r3.answer)

  section('9 附件上传和引用')
  const up = await upload('uf')
  check('上传成功', up.status === 201 && !!up.body.id, up.status + ' ' + JSON.stringify(up.body).slice(0, 100))
  check('上传没带 X-User-Id 被拒（表单里的 user 不算）', (await upload('uf', auth)).status >= 400)
  const f1 = await ask('uf', '第1问：看附件', '', image(up.body.id))
  check('自己上传的能引用，图片交给了模型', f1.status === 200 && f1.answer.includes('图片1个'), f1.status + ' ' + (f1.answer || JSON.stringify(f1.body).slice(0, 120)))
  check('别人不能引用', (await ask('ux', '第1问：看附件', '', image(up.body.id))).status === 400)
  check('外部地址不下载，直接拒绝', (await ask('uf', '第2问：看附件', f1.id, { files: [{ type: 'image', transfer_method: 'remote_url', url: 'http://169.254.169.254/latest/meta-data' }] })).status === 400)

  section('10 业务插件取本轮用户')
  const who = (user, n, id = '', inputUser = user) => ask(user, '第' + n + '问：查身份', id, { inputs: { scene: 'ASK', user_id: inputUser } })
  const [w1, w2] = await Promise.all([who('app-1', 1), who('app-2', 1)])
  check('两个用户同时调工具，各取到自己', w1.answer.includes('本轮用户[app-1]') && w2.answer.includes('本轮用户[app-2]'), w1.answer + ' / ' + w2.answer)
  check('别人续不了，本人再问仍是自己', (await who('app-2', 2, w1.id)).status === 404 && (await who('app-1', 2, w1.id)).answer.includes('本轮用户[app-1]'))
  check('inputs.user_id 换成别人，身份不变', (await who('app-1', 3, w1.id, 'app-2')).answer.includes('本轮用户[app-1]'))

  section('11 重启后还在')
  await env.stop(); await env.start({}, { ready })
  const list2 = (await get('/v1/conversations?user=ua&limit=20')).body.data ?? []
  check('重启后列表和名字还在', list2.find((c) => c.id === cid)?.name === '新名字')
  const r4 = await ask('ua', '第4问：重启后', cid)
  check('重启后续聊，历史还在', r4.status === 200 && r4.answer.includes('看到4个提问'), r4.answer)
  check('删除后自己也看不到', await del(cid, 'ua') < 300 && (await get('/v1/messages?user=ua&conversation_id=' + cid)).status === 404)
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)
