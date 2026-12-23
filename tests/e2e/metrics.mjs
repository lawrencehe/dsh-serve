#!/usr/bin/env node
/**
 * metrics 的目标域题目：监控流水有没有把该记的记对——每次模型调用、工具调用、每轮回答各一行，token 分开记，
 * 报错归类，记到用户；流水里没有正文和密钥，但拿着（会话号, 序号）能回到会话日志里的那个事件；漏掉的能从会话日志补回来；
 * 查询接口和页面要登录。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/metrics.mjs [--keep]
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const API_KEY = 'LEAKCHECK-api-' + 'a1b2c3d4e5f6a7b8c9d0', PROXY_KEY = 'LEAKCHECK-proxy-' + '0123456789abcdef0123456789abcdef'
const env = await createEnv({
  name: 'metrics', plugins: ['client-api', 'proxy-auth', '../tests/e2e/fixtures/turn-user', '../tests/e2e/fixtures/llm-relay', 'metrics'], env: { DSH_SERVE_CLIENT_API_KEY: API_KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal}\n"
    + "- id: dsh-serve-metrics\n  config: {dir: '" + join(e.work, 'logs') + "', route: /ops-monitor, flushMs: 200, procIntervalMs: 500, retentionDays: 0, longInputTokens: 1000}\n",
})
const { check, section } = env
const dir = join(env.work, 'logs')
const raw = () => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(dir, f), 'utf8')).join('') : '')
const rows = (kind) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('metrics-' + kind + '-')).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) : [])
const wait = (kind, f, label, ms = 15000) => until(() => rows(kind).filter(f).at(-1), ms, label).catch(() => undefined)
const auth = { authorization: 'Bearer ' + API_KEY }
const login = { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': encodeURIComponent('运维甲') }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)
async function ask(user, query, id = '') {
  const r = await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query, user, conversation_id: id, inputs: {}, response_mode: 'blocking' }) })
  const body = await r.json().catch(() => ({}))
  return { status: r.status, answer: body.answer ?? '', id: body.conversation_id ?? id, body }
}
const api = async (path, headers = login) => { const r = await fetch(env.base + '/ops-monitor' + path, { headers }); const text = await r.text(); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status: r.status, text, json } }
const brief = (o) => JSON.stringify(o ?? {}).slice(0, 260)

let failed
try {
  await env.start({}, { ready })

  section('1 一次模型调用一行，token 分开记，记到用户')
  const a1 = await ask('alice', '第1问：报用量 SECRET-QUESTION-TEXT')
  const call1 = await wait('call', (r) => r.user === 'alice' && r.ok, '模型调用流水')
  check('提问成功，流水里出现这次模型调用', a1.status === 200 && !!call1, a1.status + ' ' + brief(call1))
  check('直接输入、缓存命中、输出、总量分开记，和假模型给的一致（200 / 1000 / 30 / 1230），核对差为 0', call1?.in === 200 && call1?.cache === 1000 && call1?.out === 30 && call1?.total === 1230 && call1?.diff === 0, brief({ in: call1?.in, cache: call1?.cache, out: call1?.out, total: call1?.total, diff: call1?.diff }))
  check('记下模型、耗时、首字耗时、结束原因', call1?.provider === 'mock' && call1?.model === 'mock' && typeof call1?.ms === 'number' && typeof call1?.firstMs === 'number' && !!call1?.stop, brief({ provider: call1?.provider, ms: call1?.ms, firstMs: call1?.firstMs, stop: call1?.stop }))
  const turn1 = await wait('turn', (r) => r.sid === call1?.sid, '回答流水')
  check('这一轮回答一行：用户、入口是接口、正常结束、token 合计分开', turn1?.user === 'alice' && turn1?.entry === 'api' && turn1?.reason === 'completed' && turn1?.calls === 1 && turn1?.cache === 1000 && turn1?.total === 1230 && turn1?.ms >= 0, brief(turn1))
  check('每行都带时间、实例名、会话号、事件序号、工作区', [call1, turn1].every((r) => r && r.ts && r.pod && r.sid && Number.isInteger(r.seq) && String(r.cwd).endsWith('/users/alice')))

  section('2 不抄正文，但能回到会话日志')
  check('流水里没有提问和回答的正文', !raw().includes('SECRET-QUESTION-TEXT') && !raw().includes('个提问'))
  const ev = await api('/api/event?sid=' + encodeURIComponent(call1.sid) + '&seq=' + call1.seq)
  check('拿（会话号, 序号）取到会话日志里的那个事件：是这次模型返回，用量和流水一致', ev.status === 200 && ev.json?.event?.type === 'assistant/message' && ev.json.event.seq === call1.seq && ev.json.event.data?.usage?.cacheReadTokens === 1000, ev.status + ' ' + String(ev.text).slice(0, 160))
  const q = await api('/api/event?sid=' + encodeURIComponent(turn1.sid) + '&seq=' + turn1.qSeq)
  check('回答行里记着提问的序号，取回来就是那条提问的正文', q.status === 200 && JSON.stringify(q.json?.event ?? {}).includes('SECRET-QUESTION-TEXT'), 'qSeq=' + turn1?.qSeq + ' ' + q.status)
  check('流水的时间用的是会话事件自带的时间', ev.json?.event?.time === call1.t, ev.json?.event?.time + ' / ' + call1?.t)

  section('3 工具调用')
  const a2 = await ask('bob', '第1问：查身份')
  const tool = await wait('tool', (r) => r.user === 'bob', '工具流水')
  check('一次工具调用一行：工具名、耗时、没出错、指回调用和返回两个事件', a2.status === 200 && tool?.name === 'whoami' && tool?.ms >= 400 && tool?.isError === false && Number.isInteger(tool?.callSeq) && tool?.seq > tool?.callSeq, brief(tool))
  const turn2 = await wait('turn', (r) => r.user === 'bob', '带工具的回答流水')
  check('这一轮：两次模型调用、一次工具', turn2?.calls === 2 && turn2?.tools === 1 && turn2?.steps === 2 && rows('call').filter((r) => r.sid === turn2?.sid).length === 2, brief(turn2))

  section('4 模型报错：归类，记原文开头')
  const before = rows('call').length
  const a3 = await ask('carol', '第1问：欠费')
  const bad = await wait('call', (r) => r.user === 'carol' && r.ok === false, '失败的模型调用流水')
  check('供应商返回欠费：失败的调用也记一行，分类是欠费，带状态码和原文开头', bad?.errClass === 'arrears' && bad?.status === 400 && /good standing/.test(bad?.err ?? ''), a3.status + ' ' + brief(bad))
  const turn3 = await wait('turn', (r) => r.user === 'carol', '失败的回答流水')
  check('这一轮回答记为报错，分类是欠费', turn3?.reason === 'error' && turn3?.errClass === 'arrears' && turn3?.calls === 0 && turn3?.failedCalls >= 1, brief(turn3))
  // 假模型收到的请求有两种：回答用的，和 dsh 给新会话起标题用的（提问原文也在里面，所以同样被判欠费）。两种都要有记录
  const title3 = await wait('event', (r) => r.user === 'carol' && r.type === 'title/llm-request', '起标题的调用记录')
  const failedCalls = rows('call').length - before, titles = rows('event').filter((r) => r.user === 'carol' && r.type === 'title/llm-request').length
  check('假模型收到的每个请求都有记录（不漏不多）：回答用的各一行失败调用，起标题用的记一条事件', !!title3 && failedCalls >= 1 && failedCalls + titles === env.model.state.arrears, failedCalls + ' + ' + titles + ' / ' + env.model.state.arrears)

  section('5 进程采样和插件自己的记录')
  const proc = await wait('proc', (r) => typeof r.cpu === 'number', '进程采样')
  check('定时记下 CPU、事件循环延迟、内存、会话数', !!proc && typeof proc.eldP99 === 'number' && proc.rss > 0 && typeof proc.heap === 'number' && 'sessions' in proc && 'running' in proc, brief(proc))
  check('记下了自己的启动和会话创建', rows('event').some((r) => r.type === 'metrics/start') && rows('event').some((r) => r.type === 'session/created'))

  section('6 查询接口和页面')
  const anon = await api('/api/summary', {}), forged = await api('/api/summary', { 'x-dsh-serve-proxy-auth': 'wrong-' + PROXY_KEY.slice(6), 'x-dsh-serve-user': 'mallory' })
  check('没登录、信任头不对都看不到', anon.status !== 200 && forged.status !== 200 && (await api('/', {})).status !== 200, anon.status + ' ' + forged.status)
  const page = await api('/')
  check('登录后能打开页面', page.status === 200 && page.text.includes('DSH 监控'))
  const sum = (await api('/api/summary')).json
  const alice = sum?.callers?.find((c) => c.user === 'alice')
  check('汇总里按人分开列 token', alice?.in === 200 && alice?.cache === 1000 && alice?.out === 30 && alice?.total === 1230 && alice?.turns === 1 && alice?.entry === 'api', brief(alice))
  check('单次输入超过阈值的会话被标成长会话', alice?.long?.includes(call1.sid) && !(sum.callers.find((c) => c.user === 'bob')?.long?.length), brief(alice?.long))
  check('汇总里有欠费这一类报错，失败列表里有那一轮', sum?.errors?.some((e) => e.errClass === 'arrears' && e.calls >= 1 && e.turns === 1) && sum.failures.some((f) => f.kind === 'turn' && f.user === 'carol'), brief(sum?.errors))
  check('汇总里有工具和模型的耗时、时间序列', sum?.tools?.some((t) => t.name === 'whoami' && t.msP50 >= 400) && sum.models?.[0]?.msP50 >= 0 && sum.series.length >= 1 && sum.total.calls === 3, brief(sum?.total))
  const byS = (await api('/api/rows?kind=call&sid=' + encodeURIComponent(turn2.sid))).json
  check('能按会话查流水', byS?.count === 2 && byS.rows.every((r) => r.sid === turn2.sid), brief({ count: byS?.count }))
  check('参数不对 400，别的路径 404，写请求 405', (await api('/api/rows?kind=nope')).status === 400 && (await api('/nope')).status === 404 && (await fetch(env.base + '/ops-monitor/api/summary', { method: 'POST', headers: login })).status === 405)

  section('6b 每一次模型请求都有一行（不只是会话日志里的那些）')
  const llmOk = await until(() => rows('llm').length === env.model.state.requests, 15000, '全部模型请求的流水').then(() => true, () => false)
  check('假模型收到几次请求，流水里就有几行：起标题、回答、失败的都在', llmOk && rows('llm').length >= 6, rows('llm').length + ' / ' + env.model.state.requests)
  const titleRows = rows('llm').filter((r) => r.purpose)
  check('每行带模型、耗时、会话号和用户；三个会话各有一次起标题的请求，带着用途', rows('llm').every((r) => r.provider === 'mock' && typeof r.ms === 'number' && r.sid && r.user) && titleRows.length === 3 && new Set(titleRows.map((r) => r.user)).size === 3, brief(titleRows.map((r) => [r.user, r.purpose, r.ok, r.errClass])))
  check('报用量的那次请求，这一层读到的四个数和会话日志那一层一致', rows('llm').some((r) => r.sid === call1.sid && r.in === 200 && r.cache === 1000 && r.out === 30 && r.total === 1230 && r.diff === 0))
  const sum2 = (await api('/api/summary')).json
  check('汇总分得清：全部请求、其中不在会话日志里的，并记到人头上', sum2?.requests?.n === env.model.state.requests && sum2.requests.outside === 3 && sum2.outside?.length === 1 && sum2.outside[0].calls === 3 && sum2.outside[0].failedCalls === 1 && sum2.callers.find((c) => c.user === 'alice')?.extraCalls === 1 && sum2.callers.find((c) => c.user === 'alice')?.total === 1230, brief(sum2?.requests) + ' ' + brief(sum2?.outside?.map((p) => [p.purpose, p.calls, p.failedCalls])))
  check('欠费的起标题请求也归进欠费这一类', sum2?.errors?.find((e) => e.errClass === 'arrears')?.calls >= 2, brief(sum2?.errors?.map((e) => [e.errClass, e.calls, e.turns])))

  section('6c 插件在处理模型请求时自己又发了一次：不重复算，也不漏算')
  const ad = await ask('dave', '第1问：转述 报用量')
  const dturn = await wait('turn', (r) => r.user === 'dave', '转述那一轮的流水')
  const ae = await ask('erin', '第1问：先问')
  const eturn = await wait('turn', (r) => r.user === 'erin', '先问再答那一轮的流水')
  const real = () => rows('llm').filter((r) => !r.relay)
  const nestOk = await until(() => real().length === env.model.state.requests, 15000, '嵌套请求的流水').then(() => true, () => false)
  const dl = rows('llm').filter((r) => r.sid === dturn?.sid && !r.purpose), el = rows('llm').filter((r) => r.sid === eturn?.sid && !r.purpose)
  check('外层只是把内层的结果转交出去：两行里外层标了转交，内层沿用外层的会话号，用量相同', dl.length === 2 && dl.filter((r) => r.relay && !r.nested).length === 1 && dl.filter((r) => r.nested && r.sidFromOuter && !r.relay && r.user === 'dave').length === 1 && dl.every((r) => r.total === 1230), brief(dl.map((r) => [r.relay, r.nested, r.sidFromOuter, r.total, r.user])))
  check('先问一次再放行原请求：两次都是真请求，都不标转交，内层记到同一个人头上', el.length === 2 && el.every((r) => !r.relay && r.user === 'erin') && el.filter((r) => r.nested).length === 1, brief(el.map((r) => [r.relay, r.nested, r.sidFromOuter, r.total, r.user])))
  check('去掉转交的那一行，流水行数和假模型收到的请求数一致', nestOk, real().length + ' / ' + env.model.state.requests + '（另有转交 ' + (rows('llm').length - real().length) + ' 行）')
  const sum3 = (await api('/api/summary')).json, dave = sum3?.callers?.find((c) => c.user === 'dave'), erin = sum3?.callers?.find((c) => c.user === 'erin')
  check('汇总里全部请求数等于假模型收到的；转述的那次只算会话里的一次，先问的那次另算一次会话之外', sum3?.requests?.n === env.model.state.requests && sum3.requests.relayed === 1 && dave?.calls === 1 && dave?.total === 1230 && dave?.extraCalls === 1 && erin?.calls === 1 && erin?.extraCalls === 2, brief({ n: sum3?.requests?.n, relayed: sum3?.requests?.relayed, dave: [dave?.calls, dave?.total, dave?.extraCalls], erin: [erin?.calls, erin?.extraCalls] }))

  section('6d 站在模型请求通道上，不能碰坏回答：内容原样、能中途停止、停止后能接着问')
  check('经过两层转交的回答内容原样到达用户', ad.status === 200 && ad.answer.includes('看到1个提问。') && ae.status === 200 && ae.answer.includes('看到1个提问。') && a1.answer.includes('看到1个提问。'), brief([ad.answer, ae.answer]))
  const slowRes = await fetch(env.base + '/v1/chat-messages', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query: '第1问：慢答', user: 'frank', conversation_id: '', inputs: {}, response_mode: 'streaming' }) })
  const reader = slowRes.body.getReader(), dec = new TextDecoder()
  let sse = '', taskId = '', convId = '', stoppedAt = 0
  const pump = (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; sse += dec.decode(value, { stream: true }); taskId ||= /"task_id":"([^"]+)"/.exec(sse)?.[1] ?? ''; convId ||= /"conversation_id":"([^"]+)"/.exec(sse)?.[1] ?? '' } })()
  const slowBefore = env.model.state.slowStarted
  await until(() => taskId && /慢\d/.test(sse), 20000, '慢答开始往外流').catch(() => undefined)
  const t0 = Date.now()
  const stopRes = await fetch(env.base + '/v1/chat-messages/' + taskId + '/stop', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ user: 'frank' }) })
  await Promise.race([pump, sleep(8000)]); stoppedAt = Date.now() - t0
  check('回答到一半叫停：马上停下（没装时也是这样），已经流出来的内容在', stopRes.status === 200 && stoppedAt < 5000 && /慢0 /.test(sse) && !/慢199 /.test(sse), stopRes.status + ' ' + stoppedAt + ' ms，流出 ' + (sse.match(/慢\d+ /g)?.length ?? 0) + ' 片，慢答 ' + slowBefore + ' → ' + env.model.state.slowStarted)
  const fturn = await wait('turn', (r) => r.user === 'frank', '被叫停那一轮的流水')
  const fllm = await wait('llm', (r) => r.sid === fturn?.sid && !r.purpose, '被叫停那次请求的流水')
  check('被叫停的那次请求也记了一行，标成没完成', fturn?.reason === 'aborted' && fllm && fllm.ok === false, brief([fturn?.reason, fllm?.ok, fllm?.stop, fllm?.errClass]))
  const again = await ask('frank', '第2问：报用量', convId)
  check('停止后同一会话接着问，照常回答', again.status === 200 && again.answer.includes('看到2个提问。'), again.status + ' ' + brief(again.answer))

  section('7 工作台里的提问：记到登录账号')
  const made = await env.rpc('session/create', login, { request: {} })
  const wsid = /"sessionId":"([^"]+)"/.exec(made.text)?.[1]
  const sent = wsid ? await env.rpc('session/prompt', login, { request: { requestId: randomUUID(), sessionId: wsid, mode: 'queue', content: [{ type: 'text', text: '第1问：报用量' }] } }) : { status: 0, text: '' }
  const wturn = await wait('turn', (r) => r.sid === wsid, '工作台那一轮的流水')
  check('经登录代理在工作台提问：入口记工作台，账号是登录代理报的那个人', made.status === 200 && sent.status === 200 && wturn?.entry === 'workbench' && wturn?.account === '运维甲' && wturn?.reason === 'completed', made.status + ' ' + sent.status + ' ' + brief(wturn))
  check('这一轮的模型调用行也带着账号，token 照样分开', rows('call').some((r) => r.sid === wsid && r.account === '运维甲' && r.entry === 'workbench' && r.cache === 1000 && r.in === 200), brief(rows('call').filter((r) => r.sid === wsid)[0]))
  check('接口进来的那几轮不带工作台账号', rows('turn').filter((r) => r.entry === 'api').every((r) => r.account === null))

  section('7b 流水里没有密钥')
  check('接口 key 和代理 key 的值都不在流水文件里', !raw().includes(API_KEY) && !raw().includes(PROXY_KEY) && !raw().includes('LEAKCHECK'))

  section('8 漏掉的从会话日志补回来')
  const a4 = await ask('alice', '第2问：报用量', a1.id)
  await until(() => rows('call').filter((r) => r.sid === call1.sid).length === 2, 10000, '第二轮的流水')
  const expected = rows('call').filter((r) => r.sid === call1.sid).map((r) => r.seq).sort((x, y) => x - y)
  await env.stop()
  check('正常停止时把还没写盘的写完，并留下停止记录', rows('event').some((r) => r.type === 'metrics/stop') && existsSync(join(dir, 'metrics-cursor.json')))
  // 模拟「流水丢了」：删掉调用、工具、回答的流水和处理进度
  for (const f of readdirSync(dir)) if (/^metrics-(call|tool|turn)-/.test(f)) rmSync(join(dir, f))
  writeFileSync(join(dir, 'metrics-cursor.json'), '{}')
  await env.start({}, { ready })
  const a5 = await ask('alice', '第3问：报用量', a1.id)
  await until(() => rows('call').filter((r) => r.sid === call1.sid).length >= 3, 15000, '补回来的流水').catch(() => {})
  const after = rows('call').filter((r) => r.sid === call1.sid)
  check('续聊这个会话时，之前两轮的调用从会话日志补了回来，序号和原来的一样，并标了补记', a4.status === 200 && a5.status === 200 && expected.length === 2 && expected.every((s) => after.some((r) => r.seq === s && r.backfill === true && r.cache === 1000)), brief({ expected, got: after.map((r) => [r.seq, !!r.backfill]) }))
  check('新的一轮照常实时记，不标补记；每个序号只有一行', after.filter((r) => !r.backfill).length === 1 && new Set(after.map((r) => r.seq)).size === after.length && after.length === 3, brief(after.map((r) => [r.seq, !!r.backfill])))
  check('补回来的回答行也在，补漏本身留了记录', rows('turn').filter((r) => r.sid === call1.sid && r.backfill).length === 2 && rows('event').some((r) => r.type === 'metrics/backfill' && r.sid === call1.sid && r.rows >= 4), brief(rows('event').filter((r) => r.type === 'metrics/backfill')))
  await sleep(300)
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)
