// 假模型：OpenAI 兼容流式接口，节奏按真实会话的量级回放（首字约 1 秒、约 49 片/秒、每片约 7 字符）。不联网、不花钱。
// 每轮怎么走由同目录的 mock-plans.json 定（run.sh 把它一起放进 ConfigMap）：
//   plans          每轮的工具调用计划，按提问内容的哈希选一个；每个计划是若干步 [工具名, 参数]，走完再给最终回答。
//                  默认没有工具步（直接回答）。要测带工具的回合，填业务插件里**不联网**的真实工具，步数分布尽量对齐真实会话。
//   noToolReplies  不带工具的请求（分类器、起标题等）怎么答：[[系统提示词里的关键字, 回答], …]，都不命中时回一个标题。
import http from 'node:http'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { readFileSync } from 'node:fs'
const CONF = JSON.parse(readFileSync(new URL('./mock-plans.json', import.meta.url), 'utf8'))
const TICK = 5, GAP = 20
const eld = monitorEventLoopDelay({ resolution: 5 }); eld.enable()
const PLANS = CONF.plans?.length ? CONF.plans : [[]], NO_TOOL = CONF.noToolReplies ?? []
const FILL = '这是一段用来占位的回答文字，只为了让流式输出的节奏和长度接近真实回答。'
const textChunks = n => Array.from({ length: n }, (_, i) => FILL.slice((i * 7) % 28, (i * 7) % 28 + 7))
const buckets = Array.from({ length: GAP / TICK }, () => new Set())
let bi = 0, next = 0, served = 0, active = 0
setInterval(() => { const b = buckets[bi = (bi + 1) % buckets.length]; for (const s of b) { const c = s.q[s.i++]; if (c === undefined || s.res.destroyed) { b.delete(s); active--; if (!s.res.destroyed) s.res.end('data: [DONE]\n\n') } else s.res.write(c) } }, TICK)
const frame = (delta, finish = null, usage) => 'data: ' + JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) }) + '\n\n'
const hash = s => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h }
function script(body) {
  const msgs = body.messages, q = []
  const usage = { prompt_tokens: Math.round(JSON.stringify(msgs).length / 3), completion_tokens: 300, total_tokens: 0 }; usage.total_tokens = usage.prompt_tokens + 300
  const done = reason => { q.push(frame({}, reason), frame(null, null, usage)); return q }
  if (!body.tools?.length) {
    const sys = JSON.stringify(msgs[0]?.content ?? '')
    const t = (NO_TOOL.find(([k]) => sys.includes(k)) ?? [, '压测会话标题'])[1]
    for (let i = 0; i < t.length; i += 7) q.push(frame({ content: t.slice(i, i + 7) }))
    return done('stop')
  }
  // 找真正的提问（load.mjs 的「第N问：」）；插件中途追加的 user 消息不算新一轮，否则会重复走计划、步数虚高
  const isAsk = m => m.role === 'user' && /第\d+问：/.test(JSON.stringify(m.content))
  let u = msgs.length - 1; while (u > 0 && !isAsk(msgs[u])) u--
  const used = msgs.slice(u).filter(m => m.role === 'tool').length
  const turnKey = msgs.slice(0, u + 1).filter(isAsk).map(m => JSON.stringify(m.content).match(/第\d+问：\S+/)[0]).join('|')
  const plan = PLANS[hash(turnKey) % PLANS.length]
  const have = new Set(body.tools.map(t => t.function.name))
  const step = plan[used]
  for (const t of textChunks(step ? 50 : 90)) q.push(frame({ reasoning_content: t }))
  if (step && have.has(step[0])) {
    const args = JSON.stringify(step[1]), id = 'call_' + (++next).toString(36) + Date.now().toString(36)
    q.push(frame({ tool_calls: [{ index: 0, id, type: 'function', function: { name: step[0], arguments: '' } }] }))
    for (let i = 0; i < args.length; i += 7) q.push(frame({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 7) } }] }))
    return done('tool_calls')
  }
  for (const t of textChunks(130)) q.push(frame({ content: t }))
  return done('stop')
}
http.createServer((req, res) => {
  if (req.url === '/stats') { const o = { served, active, eldP99: eld.percentile(99) / 1e6, eldMax: eld.max / 1e6 }; eld.reset(); return res.end(JSON.stringify(o)) }
  const cs = []; req.on('data', c => cs.push(c)); req.on('end', () => {
    let body; try { body = JSON.parse(Buffer.concat(cs)) } catch { res.statusCode = 400; return res.end() }
    served++; active++
    const q = script(body), ttft = 800 + Math.random() * 500
    setTimeout(() => { res.writeHead(200, { 'content-type': 'text/event-stream' }); buckets[Math.floor(Math.random() * buckets.length)].add({ res, q, i: 0 }) }, ttft)
  })
}).listen(8000, '0.0.0.0', () => console.log('mock ready'))
