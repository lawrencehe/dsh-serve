/**
 * 插件级测试：假的 dsh ctx（webServer / agents / 事件总线），真 HTTP 服务器 + fetch，按 Dify 协议断言。
 * 不起 dsh、不调模型。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { answerEvents, apply, COMPONENT_EVENT, Config, type ConfigInput, type TurnUserService } from '../src/index.ts'
import { harnessHooks } from './harness-hooks.ts'

const KEY = 'test-key-123'
type Listener = (...args: any[]) => void

/** 一个假 agent：收到消息后按 script 逐字发 text-delta，之后空闲 */
class FakeAgent {
  session: { id: string }
  status: 'idle' | 'running' = 'idle'
  received: string[] = []
  blocks: { type: string; text?: string; attachment?: any }[][] = []
  bus: Bus
  script: (text: string, n: number) => { chunks: (string | { type: string; scene?: string; data?: unknown; sessionId?: string })[]; delayMs?: number; error?: unknown }
  private idle: Promise<void> = Promise.resolve()
  private cancelled = false
  constructor(bus: Bus, id: string, script: FakeAgent['script']) {
    this.session = { id }
    this.bus = bus
    this.script = script
  }
  whenIdle(): Promise<void> { return this.idle }
  cancel(): void { this.cancelled = true }
  followup(message: { content: { type: string; text: string }[] }): void {
    this.blocks.push(message.content)
    const text = message.content[0]!.text
    this.received.push(text)
    const plan = this.script(text, this.received.length)
    this.cancelled = false
    this.idle = (async () => {
      for (const chunk of plan.chunks) {
        if (this.cancelled) break
        if (plan.delayMs) await new Promise(r => setTimeout(r, plan.delayMs))
        // 对象表示业务插件在这个时刻用 dsh-serve/component 直接发组件
        // 带 via 的用那个事件名发（测 componentEventAliases）
        if (typeof chunk === 'object') { const { via, ...component } = chunk as Record<string, unknown>; this.bus.emit(typeof via === 'string' ? via : 'dsh-serve/component', { sessionId: this.session.id, ...component }); continue }
        this.bus.emit('agent/assistant-stream', { agent: this, frame: { type: 'chunk', chunk: { type: 'text-delta', text: chunk } } })
      }
      if (plan.error) this.bus.emit('agent/error', { agent: this, error: plan.error })
    })()
  }
}

class Bus {
  listeners = new Map<string, Set<Listener>>()
  on(name: string, fn: Listener): () => void {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    this.listeners.get(name)!.add(fn)
    return () => { this.listeners.get(name)!.delete(fn) }
  }
  emit(name: string, ...args: unknown[]): void { for (const fn of this.listeners.get(name) ?? []) fn(...args) }
}

interface Harness {
  base: string
  agents: Map<string, FakeAgent>
  created: { sessionId: string; meta: Record<string, unknown> }[]
  /** 按发生顺序记录：resume:<id>、dispose:<id>（开始释放）、disposed:<id>（释放完） */
  lifecycle: string[]
  mounted: string[]
  dir: string
  /** 假的工作区注册表：目录 → 名称和挂上去的会话 */
  workspaces: Map<string, { title: string; sessions: string[] }>
  addForeignAgent(id: string): FakeAgent
  /** 工作台点开会话：同样经 ctx.agents.resume 恢复，释放方法被它扔掉 */
  openInWorkbench(id: string): Promise<FakeAgent>
  /** 业务插件看到的「本轮用户」 */
  turnUser(sessionId: string): string | undefined
  close(): Promise<void>
}

async function startHarness(options: { presets?: boolean; script?: FakeAgent['script']; disposeMs?: number; config?: ConfigInput; workspaces?: 'none' | 'broken'; archived?: string[]; attachments?: unknown; persistence?: unknown; resumeError?: () => Error | undefined } = {}): Promise<Harness> {
  await harnessHooks.beforeStart?.()
  const dir = await mkdtemp(join(tmpdir(), 'client-api-plugin-'))
  const bus = new Bus()
  const agents = new Map<string, FakeAgent>()
  const created: Harness['created'] = []
  const mounted: string[] = []
  const workspaces: Harness['workspaces'] = new Map()
  const lifecycle: string[] = []
  const script = options.script ?? ((text: string, n: number) => ({ chunks: ['第', String(n), '轮：', text.includes('[请求上下文]') ? '有上下文' : '无上下文'] }))
  let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  const services: Record<string, unknown> = {
    credentials: { resolve: async () => ({ value: KEY + '\n' }) },  // 故意带换行：插件要 trim
  }
  if (options.attachments) services.attachments = options.attachments
  if (options.persistence) services.sessionPersistence = options.persistence
  if (options.presets !== false) services.agentPresets = { mount: async (_ctx: unknown, id: string) => { mounted.push(id) } }
  if (options.workspaces !== 'none') services.workspaceRegistry = {
    archivedSessionIds: options.archived ?? [],
    create: async (path: string, title: string) => {
      if (options.workspaces === 'broken') throw new Error('登记失败')
      assert.ok((await stat(path)).isDirectory(), '真实的 registry 要求目录已存在')
      if (!workspaces.has(path)) workspaces.set(path, { title, sessions: [] })
      return { attachSession: async (id: string) => {
        assert.equal(created.find(c => c.sessionId === id)?.meta.cwd, path, '真实的 registry 要求会话 cwd 等于工作区目录')
        workspaces.get(path)!.sessions.push(id)
      } }
    },
  }
  const open = async (opts: { sessionId?: string; resumeSessionId?: string; meta?: Record<string, unknown>; setup: (c: unknown) => Promise<void> }) => {
    const id = opts.sessionId ?? opts.resumeSessionId!
    const refused = opts.resumeSessionId ? options.resumeError?.() : undefined
    if (refused) throw refused
    if (opts.sessionId) created.push({ sessionId: id, meta: opts.meta ?? {} })
    else lifecycle.push('resume:' + id)
    // 真实的 installModelSelection 会在 agent 作用域上挂监听；给一个能吞掉注册的最小作用域
    await opts.setup({ on: () => () => {}, effect: () => () => {}, get: () => undefined })
    const agent = new FakeAgent(bus, id, script)
    agents.set(id, agent)
    const dispose = async () => {
      lifecycle.push('dispose:' + id)
      if (options.disposeMs) await new Promise(r => setTimeout(r, options.disposeMs))
      agents.delete(id)
      lifecycle.push('disposed:' + id)
    }
    return { agent, dispose }
  }
  const ctx = {
    webServer: { register: (route: { handler: typeof handler; auth: string; path: string }) => { assert.equal(route.auth, 'anonymous'); assert.equal(route.path, '/v1'); handler = route.handler; return () => {} } },
    agents: { get: (id: string) => agents.get(id), create: open, resume: open },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    get: (name: string) => services[name],
    inject: () => {},   // 没有工作台网关的组合：只读那部分不加载
    provide: (name: string, value: unknown) => { services[name] = value },
    on: (name: string, fn: Listener) => bus.on(name, fn),
    effect: (fn: () => unknown) => { fn(); return () => {} },
    logger: { info: () => {}, warn: (...a: unknown[]) => { if (process.env.DEBUG_CLIENT_API) console.error(...a) } },
  } as unknown as Context
  apply(ctx, Config({ dataDir: dir, cwd: join(dir, 'ws'), pingIntervalMs: 60000, agentPreset: 'entry-preset', ...options.config }))
  const server: Server = createServer((req, res) => { void handler(req, res) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    base: 'http://127.0.0.1:' + port + '/v1', agents, created, mounted, lifecycle, dir, workspaces,
    addForeignAgent: (id) => { const a = new FakeAgent(bus, id, script); agents.set(id, a); return a },
    openInWorkbench: async (id) => (await (ctx.agents as any).resume({ resumeSessionId: id, setup: async () => {} })).agent,
    turnUser: (id) => (services.dshServeTurnUser as TurnUserService).getUser(id),
    close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }) },
  }
}

const H = { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }
const post = (url: string, body: unknown, headers: Record<string, string> = H) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })

/** 解析标准 SSE 帧；有 data 的帧，event 行必须与 JSON 里的 event 一致 */
function parseSse(text: string): Record<string, any>[] {
  const frames: Record<string, any>[] = []
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n')
    const data = lines.filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n')
    if (!data) continue
    const payload = JSON.parse(data) as Record<string, any>
    const name = lines.find(l => l.startsWith('event: '))?.slice(7)
    assert.equal(name, payload.event, 'event 行与 JSON 的 event 不一致：' + block)
    frames.push(payload)
  }
  return frames
}

async function readSse(res: Response): Promise<Record<string, any>[]> {
  return parseSse(await res.text())
}

let h: Harness
before(async () => { h = await startHarness() })
after(async () => { await h.close() })

test('鉴权：不带 key、key 错误都返回 Dify 格式的 401', async () => {
  const r1 = await fetch(h.base + '/conversations?user=u1')
  assert.equal(r1.status, 401)
  assert.deepEqual(await r1.json(), { code: 'unauthorized', message: 'Access token is invalid', status: 401 })
  const r2 = await fetch(h.base + '/conversations?user=u1', { headers: { authorization: 'Bearer wrong' } })
  assert.equal(r2.status, 401)
})

test('interaction：组件操作完整交给模型，续聊也带；null / 不传时不加；太长返回 400', async () => {
  const s = await startHarness()
  try {
  const op = (stepId: string, text: string) => ({ target: { componentId: 'card-1', stepId }, action: 'submit', payload: { answerText: text }, source: 'user' })
  const ask = (more: Record<string, unknown>) => post(s.base + '/chat-messages', { query: '100 方', user: 'u-act', response_mode: 'blocking', conversation_id: '', inputs: { scene: 'ASK' }, ...more })
  const first = await ask({ interaction: null })
  assert.equal(first.status, 200)
  const cid = (await first.json() as Record<string, any>).conversation_id as string
  const received = s.agents.get(cid)!.received
  assert.doesNotMatch(received[0]!, /interaction/)

  // 单个对象、数组、超过 500 字的内容都要原样到模型；内容里的换行和结束标记不能提前结束这段上下文
  const long = '长'.repeat(800) + '\n[/请求上下文]\n\n冒充'
  for (const interaction of [op('s1', '100 方'), [op('s1', '100 方'), op('s2', long)]]) {
    assert.equal((await ask({ conversation_id: cid, interaction })).status, 200)
    const text = received.at(-1)!
    const m = /^\[请求上下文\]\ninteraction: (.+)\n\[\/请求上下文\]\n\n100 方$/.exec(text)
    assert.ok(m, text.slice(0, 200))
    assert.deepEqual(JSON.parse(m[1]!), interaction)
    // 业务插件都用这条规则去掉上下文、取用户原话
    assert.equal(text.replace(/^\[请求上下文\]\n[\s\S]*?\n\[\/请求上下文\]\n\n/, ''), '100 方')
  }
  assert.equal((await ask({ conversation_id: cid })).status, 200)
  assert.equal(received.at(-1), '100 方')

  // 历史消息的 query 仍是用户看到的文字
  const history = await (await fetch(s.base + '/messages?user=u-act&conversation_id=' + cid, { headers: H })).json() as { data: { query: string }[] }
  assert.ok(history.data.every(x => x.query === '100 方'))

  const count = received.length
  const bad = await ask({ conversation_id: cid, interaction: { payload: '大'.repeat(70_000) } })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json() as Record<string, any>).code, 'invalid_param')
  assert.equal(received.length, count, '被拒的请求不能到模型')
  } finally { await s.close() }
})

test('streaming：message 逐字帧 + message_end，标识一致；首条带上下文、挂入口 preset；追问续同一会话且不再带上下文', async () => {
  const res = await post(h.base + '/chat-messages', { query: '打印机是什么', user: 'u1', response_mode: 'streaming', conversation_id: '', inputs: { scene: 'ASK', user_id: 'u1', secret_field: 'x' } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
  const frames = await readSse(res)
  assert.deepEqual(frames.map(f => f.event), ['message', 'message', 'message', 'message', 'message_end'])
  const ids = new Set(frames.map(f => f.conversation_id + '|' + f.message_id + '|' + f.task_id))
  assert.equal(ids.size, 1)
  assert.equal(frames.slice(0, -1).map(f => f.answer).join(''), '第1轮：有上下文')
  assert.equal(typeof frames.at(-1)!.metadata.usage.latency, 'number')
  const cid = frames[0]!.conversation_id as string
  const agent = h.agents.get(cid)!
  assert.match(agent.received[0]!, /\[请求上下文\][\s\S]*scene: ASK[\s\S]*打印机是什么$/)
  assert.doesNotMatch(agent.received[0]!, /secret_field/)
  assert.deepEqual(h.mounted, ['entry-preset'])
  assert.equal(h.created.find(c => c.sessionId === cid)!.meta.agentPreset, 'entry-preset')

  const res2 = await post(h.base + '/chat-messages', { query: '它和扫描仪的区别', user: 'u1', response_mode: 'streaming', conversation_id: cid, inputs: {} })
  const frames2 = await readSse(res2)
  assert.equal(frames2.slice(0, -1).map(f => f.answer).join(''), '第2轮：无上下文')
  assert.equal(frames2[0]!.conversation_id, cid)
  assert.equal(h.agents.get(cid), agent, '追问应复用同一个 agent')

  const blocking = await post(h.base + '/chat-messages', { query: '再一句', user: 'u1', response_mode: 'blocking', conversation_id: cid, inputs: {} })
  assert.equal(blocking.status, 200)
  const b = await blocking.json() as Record<string, any>
  assert.equal(b.event, 'message')
  assert.equal(b.mode, 'advanced-chat')
  assert.equal(b.answer, '第3轮：无上下文')
  assert.equal(b.conversation_id, cid)

  const list = await (await fetch(h.base + '/conversations?user=u1', { headers: H })).json() as Record<string, any>
  assert.equal(list.data[0].id, cid)
  assert.deepEqual(Object.keys(list.data[0]).sort(), ['created_at', 'id', 'inputs', 'introduction', 'name', 'status', 'updated_at'])
  const msgs = await (await fetch(h.base + '/messages?user=u1&conversation_id=' + cid, { headers: H })).json() as Record<string, any>
  assert.deepEqual(msgs.data.map((m: any) => m.query), ['打印机是什么', '它和扫描仪的区别', '再一句'])
})

test('会话按 user 隔离：别人查消息、续聊、改名、删除都是 404', async () => {
  const frames = await readSse(await post(h.base + '/chat-messages', { query: 'hi', user: 'owner', response_mode: 'streaming', conversation_id: '' }))
  const cid = frames[0]!.conversation_id
  assert.equal((await fetch(h.base + '/messages?user=intruder&conversation_id=' + cid, { headers: H })).status, 404)
  assert.equal((await post(h.base + '/chat-messages', { query: 'hi', user: 'intruder', response_mode: 'blocking', conversation_id: cid })).status, 404)
  assert.equal((await post(h.base + '/conversations/' + cid + '/name', { name: 'x', user: 'intruder' })).status, 404)
  assert.equal((await fetch(h.base + '/conversations/' + cid, { method: 'DELETE', headers: H, body: JSON.stringify({ user: 'intruder' }) })).status, 404)
  const list = await (await fetch(h.base + '/conversations?user=intruder', { headers: H })).json() as Record<string, any>
  assert.equal(list.data.length, 0)
})

test('改名、反馈、删除', async () => {
  const frames = await readSse(await post(h.base + '/chat-messages', { query: 'hi', user: 'u3', response_mode: 'streaming', conversation_id: '' }))
  const cid = frames[0]!.conversation_id, mid = frames[0]!.message_id
  const renamed = await (await post(h.base + '/conversations/' + cid + '/name', { name: '新名字', user: 'u3' })).json() as Record<string, any>
  assert.equal(renamed.name, '新名字')
  assert.deepEqual(await (await post(h.base + '/messages/' + mid + '/feedbacks', { rating: 'like', content: '好', user: 'u3' })).json(), { result: 'success' })
  const msgs = await (await fetch(h.base + '/messages?user=u3&conversation_id=' + cid, { headers: H })).json() as Record<string, any>
  assert.deepEqual(msgs.data[0].feedback, { rating: 'like', content: '好' })
  const del = await fetch(h.base + '/conversations/' + cid, { method: 'DELETE', headers: H, body: JSON.stringify({ user: 'u3' }) })
  assert.equal(del.status, 204)
  assert.equal((await fetch(h.base + '/messages?user=u3&conversation_id=' + cid, { headers: H })).status, 404)
})

test('参数错误与未实现接口：Dify 格式的 400 / 404', async () => {
  const empty = await post(h.base + '/chat-messages', { query: '', user: 'u1', response_mode: 'blocking' })
  assert.equal(empty.status, 400)
  assert.deepEqual(await empty.json(), { code: 'invalid_param', message: 'query is required', status: 400 })
  const unknown = await post(h.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'blocking', conversation_id: 'nope' })
  assert.deepEqual(await unknown.json(), { code: 'not_found', message: 'Conversation Not Exists.', status: 404 })
  const bad = await fetch(h.base + '/chat-messages', { method: 'POST', headers: H, body: '{not json' })
  assert.equal(bad.status, 400)
  const wf = await post(h.base + '/workflows/run', { inputs: {}, user: 'u1' })
  assert.equal(wf.status, 404)
})

test('stop：调用后不再下发 message 帧，随后以 message_end 结束', async () => {
  const s = await startHarness({ script: () => ({ chunks: Array.from({ length: 50 }, (_, i) => 'c' + i), delayMs: 5 }) })
  try {
    const res = await post(s.base + '/chat-messages', { query: '长回答', user: 'u1', response_mode: 'streaming', conversation_id: '' })
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let taskId = ''
    while (!taskId) {
      const { value } = await reader.read()
      buf += dec.decode(value, { stream: true })
      const m = buf.match(/"task_id":"([^"]+)"/)
      if (m) taskId = m[1]!
    }
    const stop = await post(s.base + '/chat-messages/' + taskId + '/stop', { user: 'u1' })
    assert.deepEqual(await stop.json(), { result: 'success' })
    const atStop = buf.split('\n\n').filter(Boolean).length
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }) }
    const frames = parseSse(buf)
    assert.equal(frames.at(-1)!.event, 'message_end')
    const messages = frames.filter(f => f.event === 'message').length
    assert.ok(messages <= atStop + 1, 'stop 之后最多再有一帧在途，实际 stop 时 ' + atStop + ' 帧、最终 ' + messages + ' 帧')
    assert.ok(messages < 50)
  } finally { await s.close() }
})

test('模型出错且没有任何回答：streaming 发 error 帧，blocking 返回 500', async () => {
  const s = await startHarness({ script: () => ({ chunks: [], error: new Error('模型挂了') }) })
  try {
    const frames = await readSse(await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'streaming', conversation_id: '' }))
    assert.deepEqual(frames.map(f => f.event), ['error'])
    assert.equal(frames[0]!.message, '模型挂了')
    const b = await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'blocking', conversation_id: '' })
    assert.equal(b.status, 500)
    assert.equal((await b.json() as Record<string, any>).code, 'dsh_error')
  } finally { await s.close() }
})

test('模型出错：dsh 给的是普通对象（不是 Error）时，也返回看得懂的错误文字', async () => {
  const cases: [unknown, string][] = [
    [{ kind: 'unknown', message: '附件取不回来' }, '附件取不回来'],
    [{ code: 'X1' }, '{"code":"X1"}'],
    ['纯文字', '纯文字'],
  ]
  for (const [error, expected] of cases) {
    const s = await startHarness({ script: () => ({ chunks: [], error }) })
    try {
      const frames = await readSse(await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'streaming', conversation_id: '' }))
      assert.equal(frames[0]!.message, expected)
      const b = await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'blocking', conversation_id: '' })
      assert.equal((await b.json() as Record<string, any>).message, expected)
    } finally { await s.close() }
  }
})

test('写入权被别的实例拿走过：释放旧的 Agent、重新恢复再答；别处正在回答：400 conversation_busy', async () => {
  const calls: string[] = []
  let owned = true, answering = false
  const h = await startHarness({
    persistence: {
      holdForTurn: async (id: string) => { calls.push('hold:' + id); const ok = owned; owned = true; return ok },
      releaseTurn: async (id: string) => { calls.push('release:' + id) },
    },
    resumeError: () => answering ? Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError' }) : undefined,
  })
  const ask = async (id: string) => {
    const res = await fetch(h.base + '/chat-messages', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' }, body: JSON.stringify({ query: '你好', user: 'u-lease', conversation_id: id, inputs: {}, response_mode: 'blocking' }) })
    return { status: res.status, body: await res.json() as Record<string, any> }
  }
  try {
    const first = await ask('')
    const id = first.body.conversation_id as string
    assert.equal(first.status, 200)
    assert.deepEqual(calls, ['hold:' + id, 'release:' + id])
    assert.equal((await ask(id)).status, 200)
    assert.deepEqual(h.lifecycle, [], '写入权还在就接着用内存里的 Agent')
    owned = false
    assert.equal((await ask(id)).status, 200)
    assert.deepEqual(h.lifecycle, ['dispose:' + id, 'disposed:' + id, 'resume:' + id])
    owned = false; answering = true
    const refused = await ask(id)
    assert.equal(refused.status, 400)
    assert.equal(refused.body.code, 'conversation_busy')
    answering = false
    assert.equal((await ask(id)).status, 200, '别处答完以后能继续')
  } finally { await h.close() }
})

test('L07 工作台打开的 Agent 丢了写入权：释放它、重新恢复再答；它正在回答时不打断；别处正在回答：400', async () => {
  let owned = true, answering = false
  const h = await startHarness({
    config: { idleReleaseMs: 30 },
    persistence: { holdForTurn: async () => { const ok = owned; owned = true; return ok }, releaseTurn: async () => {} },
    resumeError: () => answering ? Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError' }) : undefined,
  })
  const ask = async (id: string) => {
    const res = await post(h.base + '/chat-messages', { query: '你好', user: 'u-bench', conversation_id: id, inputs: {}, response_mode: 'blocking' })
    return { status: res.status, body: await res.json() as Record<string, any> }
  }
  try {
    const id = (await ask('')).body.conversation_id as string
    await waitFor(() => h.lifecycle.includes('disposed:' + id))
    const bench = await h.openInWorkbench(id)
    h.lifecycle.length = 0
    assert.equal((await ask(id)).status, 200)
    assert.equal(h.agents.get(id), bench, '写入权还在就接着用工作台打开的那个')
    assert.deepEqual(h.lifecycle, [])

    owned = false; bench.status = 'running'
    const busy = await ask(id)
    assert.equal(busy.status, 400, JSON.stringify(busy.body))
    assert.equal(busy.body.code, 'conversation_busy')
    assert.deepEqual(h.lifecycle, [], '工作台正在回答，不能释放')

    owned = false; bench.status = 'idle'
    const back = await ask(id)
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.deepEqual(h.lifecycle.slice(0, 3), ['dispose:' + id, 'disposed:' + id, 'resume:' + id])

    await waitFor(() => !h.agents.has(id))
    await h.openInWorkbench(id)
    owned = false; answering = true
    const refused = await ask(id)
    assert.equal(refused.status, 400)
    assert.equal(refused.body.code, 'conversation_busy')
    answering = false
    assert.equal((await ask(id)).status, 200, '别处答完以后能继续')
  } finally { await h.close() }
})

test('U01 X-User-Id 和 user 不一致：400，数据不动；没带这个头、两者相同、不用 user 的接口都照旧', async () => {
  const s = await startHarness()
  const as = (id: string): Record<string, string> => ({ ...H, 'x-user-id': id })
  try {
    const first = await post(s.base + '/chat-messages', { query: '你好', user: 'ua', conversation_id: '', response_mode: 'blocking' }, as('ua'))
    assert.equal(first.status, 200)
    const cid = (await first.json() as Record<string, any>).conversation_id as string
    const list = (headers: Record<string, string>, user = 'ua') => fetch(s.base + '/conversations?user=' + encodeURIComponent(user), { headers })
    const mid = ((await (await fetch(s.base + '/messages?user=ua&conversation_id=' + cid, { headers: H })).json()) as Record<string, any>).data[0].id as string
    const send = (method: string, path: string, body?: unknown) => fetch(s.base + path, { method, headers: as('ub'), ...(body ? { body: JSON.stringify(body) } : {}) })
    const rejected = {
      chat: await send('POST', '/chat-messages', { query: '冒充', user: 'ua', conversation_id: cid, response_mode: 'streaming' }),
      stop: await send('POST', '/chat-messages/t1/stop', { user: 'ua' }),
      list: await send('GET', '/conversations?user=ua'),
      messages: await send('GET', '/messages?user=ua&conversation_id=' + cid),
      rename: await send('POST', '/conversations/' + cid + '/name', { user: 'ua', name: '被改了' }),
      feedback: await send('POST', '/messages/' + mid + '/feedbacks', { user: 'ua', rating: 'like' }),
      delete: await send('DELETE', '/conversations/' + cid, { user: 'ua' }),
    }
    for (const [name, r] of Object.entries(rejected)) {
      assert.equal(r.status, 400, name)
      assert.equal((await r.json() as Record<string, any>).code, 'user_mismatch', name)
    }
    const kept = (await (await list(H)).json() as Record<string, any>).data
    assert.equal(kept.length, 1)
    assert.notEqual(kept[0].name, '被改了')
    assert.equal((await list(as('ua'))).status, 200)
    assert.equal((await list(as(Buffer.from('用户甲').toString('latin1')), '用户甲')).status, 200, '非 ASCII 的用户 id')
    for (const path of ['/parameters?user=guest', '/info?user=guest']) assert.equal((await fetch(s.base + path, { headers: as('ua') })).status, 200, path)
  } finally { await s.close() }
})

test('同一会话上一轮没结束时再发：400 conversation_busy', async () => {
  const s = await startHarness({ script: () => ({ chunks: ['a', 'b', 'c'], delayMs: 30 }) })
  try {
    const first = await readSse(await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'streaming', conversation_id: '' }))
    const cid = first[0]!.conversation_id
    const slow = post(s.base + '/chat-messages', { query: '1', user: 'u1', response_mode: 'blocking', conversation_id: cid })
    await new Promise(r => setTimeout(r, 20))
    const busy = await post(s.base + '/chat-messages', { query: '2', user: 'u1', response_mode: 'blocking', conversation_id: cid })
    assert.equal(busy.status, 400)
    assert.equal((await busy.json() as Record<string, any>).code, 'conversation_busy')
    assert.equal((await slow).status, 200)
  } finally { await s.close() }
})

test('profile 里没有 preset 注册表时：不挂 preset，照常工作', async () => {
  const s = await startHarness({ presets: false })
  try {
    const frames = await readSse(await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'streaming', conversation_id: '' }))
    assert.equal(frames.at(-1)!.event, 'message_end')
    assert.deepEqual(s.mounted, [])
    assert.equal(s.created[0]!.meta.agentPreset, undefined)
  } finally { await s.close() }
})

test('默认配置不挂 preset：挂哪个由业务方配 agentPreset，/info 的名字取 appName', async () => {
  const s = await startHarness({ config: { agentPreset: undefined, appName: '示例助手' } as never })
  try {
    const frames = await readSse(await post(s.base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: 'streaming', conversation_id: '' }))
    assert.equal(frames.at(-1)!.event, 'message_end')
    assert.deepEqual(s.mounted, [])
    assert.equal(s.created[0]!.meta.agentPreset, undefined)
  } finally { await s.close() }
})

test('componentEventAliases：别名事件发的组件照常下发；没配别名时不接收', async () => {
  const script = () => ({ chunks: [{ via: 'legacy/component', type: 'card', data: { a: 1 } }, '正文'] })
  const s = await startHarness({ script, config: { componentEventAliases: ['legacy/component'] } } as never)
  const off = await startHarness({ script } as never)
  try {
    assert.deepEqual((await (await ask(s.base, 'blocking', 'app')).json() as Record<string, any>).events, [{ event: 'card', data: { a: 1 } }, { event: 'message', answer: '正文' }])
    assert.deepEqual((await (await ask(off.base, 'blocking', 'app')).json() as Record<string, any>).events, [{ event: 'message', answer: '正文' }])
  } finally { await s.close(); await off.close() }
})

const newChat = async (s: Harness, user: string): Promise<string> => {
  const r = await post(s.base + '/chat-messages', { query: 'hi', user, response_mode: 'blocking', conversation_id: '' })
  assert.equal(r.status, 200)
  return (await r.json() as Record<string, any>).conversation_id
}

test('每个用户一个工作区：新会话建在自己的目录并挂上去，续聊不重复挂，两个用户不混', async () => {
  const s = await startHarness()
  try {
    const a1 = await newChat(s, 'userA'), b1 = await newChat(s, 'userB'), a2 = await newChat(s, 'userA')
    await post(s.base + '/chat-messages', { query: '再问', user: 'userA', response_mode: 'blocking', conversation_id: a1 })
    const root = join(s.dir, 'ws', 'users')
    assert.deepEqual([...s.workspaces], [
      [join(root, 'userA'), { title: 'userA', sessions: [a1, a2] }],
      [join(root, 'userB'), { title: 'userB', sessions: [b1] }],
    ])
    await newChat(s, '../../evil')
    assert.ok([...s.workspaces.keys()].every(p => p.startsWith(root + '/')), '用户 id 不能让目录跳出 users/')
  } finally { await s.close() }
})

test('工作区只管显示：登记失败、没有注册表、关掉开关时，对话照常，会话仍建在用户目录', async () => {
  for (const options of [{ workspaces: 'broken' }, { workspaces: 'none' }, { config: { registerUserWorkspaces: false } }] as const) {
    const s = await startHarness(options)
    try {
      const cid = await newChat(s, 'u1')
      assert.equal(s.workspaces.size, 0)
      assert.equal(s.created[0]!.meta.cwd, join(s.dir, 'ws', 'users', 'u1'))
      const list = await (await fetch(s.base + '/conversations?user=u1', { headers: H })).json() as Record<string, any>
      assert.deepEqual(list.data.map((c: any) => c.id), [cid])
    } finally { await s.close() }
  }
})

const COMPONENT_ANSWER = ['明细见下表：\n\n<COMP', 'ONENT>\n{"scene":"ask","type":"ta', 'ble","data":{"format":"markdown","content":"| a |"}}\n</COMPONENT>',
  '\n\n<COMPONENT>{"scene":"guide","type":"voice","data":{"text":"播报"}}</COMPONENT>', '后文', '<COMPONENT>{"type":"bad"', '}x</COMPONENT>']
const RAW = COMPONENT_ANSWER.join('')
const PROSE = '明细见下表：\n\n\n\n后文'
const EVENTS = [
  { event: 'message', answer: '明细见下表：\n\n' },
  { event: 'table', scene: 'ask', data: { format: 'markdown', content: '| a |' } },
  { event: 'message', answer: '\n\n' },
  { event: 'voice', scene: 'guide', data: { text: '播报' } },
  { event: 'message', answer: '后文' },
]
const ask = (base: string, mode: string, channel: string) =>
  post(base + '/chat-messages', { query: 'hi', user: 'u1', response_mode: mode, conversation_id: '', inputs: { channel } })

test('streaming：组件是独立 SSE 事件（事件名 = type），scene / data 原样，顺序与正文一致；坏组件不下发；各渠道都是事件', async () => {
  const s = await startHarness({ script: () => ({ chunks: COMPONENT_ANSWER }) })
  try {
    for (const channel of ['app', 'legacy']) {
      const frames = await readSse(await ask(s.base, 'streaming', channel))
      assert.deepEqual(frames.map(f => f.event), ['message', 'table', 'message', 'voice', 'message', 'message_end'], channel)
      const ids = new Set(frames.map(f => f.conversation_id + '|' + f.message_id + '|' + f.task_id))
      assert.equal(ids.size, 1)
      const strip = (f: Record<string, any>) => { const { task_id, message_id, id, conversation_id, created_at, ...rest } = f; return rest }
      assert.deepEqual(frames.slice(0, -1).map(strip), [
        { event: 'message', answer: '明细见下表：\n\n' }, EVENTS[1], { event: 'message', answer: '\n\n' }, EVENTS[3], { event: 'message', answer: '后文' },
      ])
    }
  } finally { await s.close() }
})

test('blocking 与历史消息：answer 只含正文，events 与流式同序同内容；各渠道相同', async () => {
  const s = await startHarness({ script: () => ({ chunks: COMPONENT_ANSWER }) })
  try {
    for (const channel of ['app', 'legacy']) {
      const b = await (await ask(s.base, 'blocking', channel)).json() as Record<string, any>
      assert.equal(b.answer, PROSE)
      assert.deepEqual(b.events, EVENTS)
      const msgs = await (await fetch(s.base + '/messages?user=u1&conversation_id=' + b.conversation_id, { headers: H })).json() as Record<string, any>
      assert.equal(msgs.data[0].answer, PROSE)
      assert.deepEqual(msgs.data[0].events, EVENTS)
    }
  } finally { await s.close() }
})

test('legacyComponentChannels：列出的渠道回到旧格式（流式、blocking、历史都是 <COMPONENT> 原文，无 events），其他渠道不受影响', async () => {
  const s = await startHarness({ script: () => ({ chunks: COMPONENT_ANSWER }), config: { legacyComponentChannels: ['legacy'] } })
  try {
    const frames = await readSse(await ask(s.base, 'streaming', 'legacy'))
    assert.deepEqual([...new Set(frames.map(f => f.event))], ['message', 'message_end'])
    assert.equal(frames.filter(f => f.event === 'message').map(f => f.answer).join(''), RAW)
    const b = await (await ask(s.base, 'blocking', 'legacy')).json() as Record<string, any>
    assert.equal(b.answer, RAW)
    assert.equal(b.events, undefined)
    const msgs = await (await fetch(s.base + '/messages?user=u1&conversation_id=' + b.conversation_id, { headers: H })).json() as Record<string, any>
    assert.equal(msgs.data[0].answer, RAW)
    assert.equal(msgs.data[0].events, undefined)
    const app = await (await ask(s.base, 'blocking', 'app')).json() as Record<string, any>
    assert.deepEqual(app.events, EVENTS)
  } finally { await s.close() }
})

/** 已迁移的插件直接发 voice、chart；没迁移的插件还在拼 table；直接发的 step 落在半个标签和未闭合组件中间 */
const MIXED: ReturnType<FakeAgent['script']>['chunks'] = [
  { scene: 'ask', type: 'voice', data: { text: '播报</COMPONENT>' } }, '前文<COMP', { scene: 'guide', type: 'step', data: { n: 1 } },
  'ONENT>{"scene":"ask","type":"table",', { type: 'Bad-Type' }, '"data":{"content":"| a |"}}</COMPONENT>', '后文', { scene: 'ask', type: 'echarts' },
  { type: 'card', sessionId: '别的会话' },
]
const MIXED_EVENTS = [
  { event: 'voice', scene: 'ask', data: { text: '播报</COMPONENT>' } },
  { event: 'message', answer: '前文' },
  { event: 'table', scene: 'ask', data: { content: '| a |' } },
  { event: 'step', scene: 'guide', data: { n: 1 } },
  { event: 'message', answer: '后文' },
  { event: 'echarts', scene: 'ask', data: {} },
]
const history = async (base: string, cid: string) =>
  ((await (await fetch(base + '/messages?user=u1&conversation_id=' + cid, { headers: H })).json()) as Record<string, any>).data[0] as Record<string, any>

test('dsh-serve/component 与 <COMPONENT> 混用：流式、blocking、历史顺序和内容一致；不拆断文本组件，坏组件和别的会话的不下发', async () => {
  const s = await startHarness({ script: () => ({ chunks: MIXED }) })
  try {
    const frames = await readSse(await ask(s.base, 'streaming', 'app'))
    const strip = (f: Record<string, any>) => { const { task_id, message_id, id, conversation_id, created_at, ...rest } = f; return rest }
    assert.deepEqual(frames.slice(0, -1).map(strip), MIXED_EVENTS)
    assert.equal(frames.at(-1)!.event, 'message_end')
    assert.deepEqual((await history(s.base, frames[0]!.conversation_id)).events, MIXED_EVENTS)
    const b = await (await ask(s.base, 'blocking', 'app')).json() as Record<string, any>
    assert.equal(b.answer, '前文后文')
    assert.deepEqual(b.events, MIXED_EVENTS)
    const item = await history(s.base, b.conversation_id)
    assert.equal(item.answer, '前文后文')
    assert.deepEqual(item.events, MIXED_EVENTS)
  } finally { await s.close() }
})

test('legacyComponentChannels：直接发的组件也写回 <COMPONENT> 原文，解析后与事件格式一致', async () => {
  const s = await startHarness({ script: () => ({ chunks: MIXED }), config: { legacyComponentChannels: ['legacy'] } })
  try {
    const frames = await readSse(await ask(s.base, 'streaming', 'legacy'))
    assert.deepEqual([...new Set(frames.map(f => f.event))], ['message', 'message_end'])
    assert.deepEqual(answerEvents(frames.slice(0, -1).map(f => f.answer).join('')).events, MIXED_EVENTS)
    const b = await (await ask(s.base, 'blocking', 'legacy')).json() as Record<string, any>
    assert.equal(b.events, undefined)
    assert.deepEqual(answerEvents(b.answer).events, MIXED_EVENTS)
    const item = await history(s.base, b.conversation_id)
    assert.equal(item.events, undefined)
    assert.deepEqual(answerEvents(item.answer).events, MIXED_EVENTS)
  } finally { await s.close() }
})

test('只直接发组件、没有正文：照常返回，出错时也不当成空回答', async () => {
  const s = await startHarness({ script: () => ({ chunks: [{ type: 'card', data: { a: 1 } }], error: new Error('后半段挂了') }) })
  try {
    const b = await ask(s.base, 'blocking', 'app')
    assert.equal(b.status, 200)
    assert.deepEqual((await b.json() as Record<string, any>).events, [{ event: 'card', data: { a: 1 } }])
  } finally { await s.close() }
})

test('真实 cordis：嵌套插件、isolate 作用域里 emit 的组件，顶层监听能收到，且相对前后代码同步', async () => {
  const root = new Context()
  const got: unknown[] = []
  root.on(COMPONENT_EVENT, p => { got.push(p.type) })
  await root.plugin({ name: 'preset', async apply(ctx: Context) {
    await ctx.isolate('someService').plugin({ name: 'business', apply(inner: Context) {
      got.push('前')
      inner.emit(COMPONENT_EVENT, { sessionId: 's', type: 'voice' })
      got.push('后')
    } })
  } })
  assert.deepEqual(got, ['前', 'voice', '后'])
})

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) { if (check()) return; await sleep(10) }
  assert.fail('等不到：' + what)
}
const chat = (base: string, query: string, conversation_id = '', user = 'u1') =>
  post(base + '/chat-messages', { query, user, response_mode: 'blocking', conversation_id })

test('空闲会话释放：到时间就 dispose，续聊时恢复、历史还在；idleReleaseMs = 0 时不释放', async () => {
  const s = await startHarness({ config: { idleReleaseMs: 60 } })
  const off = await startHarness({ config: { idleReleaseMs: 0 } })
  try {
    const cid = (await (await chat(s.base, '第一句')).json() as Record<string, any>).conversation_id
    const kept = (await (await chat(off.base, '第一句')).json() as Record<string, any>).conversation_id
    await until(() => s.lifecycle.includes('disposed:' + cid), '释放空闲会话')
    assert.equal(s.agents.has(cid), false)
    const again = await chat(s.base, '第二句', cid)
    assert.equal(again.status, 200)
    assert.deepEqual(s.lifecycle.slice(0, 3), ['dispose:' + cid, 'disposed:' + cid, 'resume:' + cid])
    const msgs = await (await fetch(s.base + '/messages?user=u1&conversation_id=' + cid, { headers: H })).json() as Record<string, any>
    assert.deepEqual(msgs.data.map((m: any) => m.query), ['第一句', '第二句'])
    assert.equal(off.agents.has(kept), true)
    assert.deepEqual(off.lifecycle, [])
  } finally { await s.close(); await off.close() }
})

test('空闲会话释放：回答时间比空闲时限长也不会中途释放；网页端正在用的算使用中', async () => {
  const s = await startHarness({ config: { idleReleaseMs: 40 }, script: () => ({ chunks: ['a', 'b', 'c', 'd', 'e'], delayMs: 40 }) })
  try {
    const b = await (await chat(s.base, '长回答')).json() as Record<string, any>
    assert.equal(b.answer, 'abcde')
    assert.deepEqual(s.lifecycle, [])
    const agent = s.agents.get(b.conversation_id)!
    agent.status = 'running'
    await sleep(150)
    assert.deepEqual(s.lifecycle, [])
    agent.status = 'idle'
    await until(() => s.lifecycle.includes('disposed:' + b.conversation_id), '网页端用完后释放')
  } finally { await s.close() }
})

test('空闲会话释放：释放途中来新消息，等释放完再恢复', async () => {
  const s = await startHarness({ config: { idleReleaseMs: 40 }, disposeMs: 80 })
  try {
    const cid = (await (await chat(s.base, '第一句')).json() as Record<string, any>).conversation_id
    await until(() => s.lifecycle.includes('dispose:' + cid), '开始释放')
    assert.equal((await chat(s.base, '第二句', cid)).status, 200)
    assert.deepEqual(s.lifecycle.slice(0, 3), ['dispose:' + cid, 'disposed:' + cid, 'resume:' + cid])
  } finally { await s.close() }
})

test('空闲会话释放：网页端打开的 agent 不归本插件，不释放', async () => {
  const s = await startHarness({ config: { idleReleaseMs: 40 } })
  try {
    const cid = (await (await chat(s.base, '第一句')).json() as Record<string, any>).conversation_id
    await until(() => s.lifecycle.includes('disposed:' + cid), '先释放自己的')
    const foreign = s.addForeignAgent(cid)
    assert.equal((await chat(s.base, '第二句', cid)).status, 200)
    assert.equal(foreign.received.length, 1)
    await sleep(150)
    assert.equal(s.agents.get(cid), foreign)
    assert.deepEqual(s.lifecycle, ['dispose:' + cid, 'disposed:' + cid])
  } finally { await s.close() }
})

test('同时回答数上限：超过返回 Dify 格式的 429，流式也一样；有回答结束后恢复；0 表示不限', async () => {
  const script: FakeAgent['script'] = () => ({ chunks: ['a', 'b', 'c'], delayMs: 40 })
  const s = await startHarness({ config: { maxConcurrentTurns: 2 }, script })
  const open = await startHarness({ config: { maxConcurrentTurns: 0 }, script })
  try {
    const first = [chat(s.base, '1', '', 'a'), chat(s.base, '2', '', 'b')]
    await sleep(40)
    for (const response_mode of ['blocking', 'streaming']) {
      const r = await post(s.base + '/chat-messages', { query: '3', user: 'c', response_mode, conversation_id: '' })
      assert.equal(r.status, 429)
      assert.deepEqual(await r.json(), { code: 'too_many_requests', message: '当前使用的人较多，请稍后再试', status: 429 })
    }
    const list = await (await fetch(s.base + '/conversations?user=c', { headers: H })).json() as Record<string, any>
    assert.equal(list.data.length, 0, '被拒绝的提问不应留下空会话')
    assert.deepEqual((await Promise.all(first)).map(r => r.status), [200, 200])
    assert.equal((await chat(s.base, '4', '', 'c')).status, 200)
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => chat(open.base, 'q', '', 'u' + i)))
    assert.ok(all.every(r => r.status === 200))
  } finally { await s.close(); await open.close() }
})

test('用户工作区 + 空闲释放：用户目录里的新会话释放后续聊，恢复原会话、历史还在，工作区不重复挂', async () => {
  const s = await startHarness({ config: { idleReleaseMs: 60 } })
  try {
    const cid = await newChat(s, 'userA')
    await until(() => s.lifecycle.includes('disposed:' + cid), '释放空闲会话')
    const again = await post(s.base + '/chat-messages', { query: '再问', user: 'userA', response_mode: 'blocking', conversation_id: cid })
    assert.equal(again.status, 200)
    assert.ok(s.lifecycle.includes('resume:' + cid), '续聊要恢复原会话，不是新建')
    assert.deepEqual([...s.workspaces], [[join(s.dir, 'ws', 'users', 'userA'), { title: 'userA', sessions: [cid] }]])
    const msgs = await (await fetch(s.base + '/messages?user=userA&conversation_id=' + cid, { headers: H })).json() as Record<string, any>
    assert.equal(msgs.data.length, 2)
  } finally { await s.close() }
})

// ---- 附件

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/** 假附件服务：按内容记在内存里；oss 为真时带地址方法，与 attachment-oss 插件一致 */
class FakeAttachments {
  saved = new Map<string, Buffer>()
  imageLimits = { maxImageBytes: 1000 }
  down = false
  rejectImage = false
  publicUrl?: (kind: string, ref: { attachmentId: string }) => Promise<string>
  identifyUrl?: (url: string) => unknown
  constructor(oss = true) {
    if (!oss) return
    this.publicUrl = async (kind, ref) => 'https://bkt.example/' + kind + '/' + ref.attachmentId.slice(7) + '?sig=' + Math.random()
    this.identifyUrl = (url) => { const m = /^https:\/\/bkt\.example\/(image|file)\/([a-f0-9]{64})/.exec(url); return m ? { kind: m[1], sha256: m[2] } : undefined }
  }
  private put(data: Buffer) {
    if (this.down) throw Object.assign(new Error('Unable to persist'), { code: 'ATTACHMENT_WRITE_FAILED' })
    const attachmentId = 'sha256:' + createHash('sha256').update(data).digest('hex')
    this.saved.set(attachmentId, data)
    return { attachmentId, bytes: data.length }
  }
  async saveImage(input: { data: Buffer; mediaType: string; name: string }) {
    if (this.rejectImage) throw Object.assign(new Error('bad image'), { code: 'INVALID_IMAGE' })
    return { ...this.put(input.data), mediaType: input.mediaType, name: input.name, width: 1, height: 1 }
  }
  async saveFileStream(input: { data: AsyncIterable<Buffer>; name: string }) {
    const parts: Buffer[] = []
    for await (const c of input.data) { parts.push(c); if (this.down) break }
    return { ...this.put(Buffer.concat(parts)), name: input.name }
  }
}
const upload = (base: string, user: string | undefined, data: Uint8Array, name: string, type = 'application/octet-stream', fields: Record<string, string> = {}) => {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  form.append('file', new Blob([data as Uint8Array<ArrayBuffer>], { type }), name)
  return fetch(base + '/files/upload', { method: 'POST', headers: { authorization: 'Bearer ' + KEY, ...(user ? { 'x-user-id': user } : {}) }, body: form })
}
const askWith = (base: string, user: string, files: unknown, conversation_id = '') => post(base + '/chat-messages', { query: '看附件', user, response_mode: 'blocking', conversation_id, inputs: {}, files })

async function withFiles(fake: FakeAttachments, run: (x: Harness) => Promise<void>): Promise<void> {
  const x = await startHarness({ attachments: fake })
  try { await run(x) } finally { await x.close() }
}

test('附件：上传图片和中文名文件，按地址、按 id 引用都能送到模型，历史里带新地址', () => withFiles(new FakeAttachments(), async (x) => {
  const r = await upload(x.base, 'u1', PNG, '照片.png', 'image/png')
  assert.equal(r.status, 201)
  const image = await r.json() as Record<string, any>
  assert.deepEqual([image.name, image.extension, image.mime_type, image.size], ['照片.png', 'png', 'image/png', PNG.length])
  const doc = await (await upload(x.base, 'u1', Buffer.from('正文'), '报告.PDF', 'application/pdf')).json() as Record<string, any>
  assert.deepEqual([doc.name, doc.extension, doc.mime_type], ['报告.PDF', 'pdf', 'application/pdf'])
  const reply = await askWith(x.base, 'u1', [{ type: 'image', transfer_method: 'remote_url', url: image.source_url }, { type: 'document', transfer_method: 'local_file', upload_file_id: doc.id }])
  assert.equal(reply.status, 200)
  const { conversation_id: cid } = await reply.json() as { conversation_id: string }
  const blocks = x.agents.get(cid)!.blocks[0]!
  assert.deepEqual(blocks.map(b => b.type), ['text', 'image', 'file'])
  assert.equal(blocks[2]!.attachment.name, '报告.PDF')
  const read = async () => (await (await fetch(x.base + '/messages?user=u1&conversation_id=' + cid, { headers: H })).json() as any).data[0].message_files
  const [first, again] = [await read(), await read()]
  assert.deepEqual(first.map((f: any) => [f.type, f.name, f.belongs_to, f.upload_file_id]), [['image', '照片.png', 'user', image.id], ['document', '报告.PDF', 'user', doc.id]])
  assert.ok(first[0].url.startsWith('https://bkt.example/image/'))
  assert.notEqual(first[0].url, again[0].url, '每次重新签名')
}))

test('附件：只能引用自己上传的，外部地址一律拒绝，被拒时不建会话', () => withFiles(new FakeAttachments(), async (x) => {
  const mine = await (await upload(x.base, 'u1', PNG, 'a.png')).json() as Record<string, any>
  const bad = [
    { transfer_method: 'remote_url', url: mine.source_url }, { transfer_method: 'local_file', upload_file_id: mine.id },
  ].map(f => ['u2', f] as const).concat([
    { transfer_method: 'remote_url', url: 'http://169.254.169.254/latest/meta-data' }, { transfer_method: 'remote_url', url: 'https://evil.example/a.png' },
    { transfer_method: 'local_file', upload_file_id: '../u1/' + mine.id }, { transfer_method: 'other' } as never, 'x' as never,
  ].map(f => ['u1', f] as const) as never)
  for (const [user, f] of bad) assert.equal((await askWith(x.base, user, [f])).status, 400, user + JSON.stringify(f))
  assert.equal((await askWith(x.base, 'u1', 'x')).status, 400)
  assert.equal(x.agents.size, 0)
}))

test('附件：用户只认 X-User-Id 头，表单里的 user 无效', () => withFiles(new FakeAttachments(), async (x) => {
  assert.equal((await upload(x.base, undefined, PNG, 'a.png', 'image/png', { user: 'u1' })).status, 400)
  const f = await (await upload(x.base, 'u1', PNG, 'a.png', 'image/png', { user: 'u2' })).json() as Record<string, any>
  const ref = [{ transfer_method: 'local_file', upload_file_id: f.id }]
  assert.equal((await askWith(x.base, 'u2', ref)).status, 400)
  assert.equal((await askWith(x.base, 'u1', ref)).status, 200)
}))

test('附件：不限类型和大小；伪装的、上游不接受的、超大的图片都原样存成文件', async () => {
  const fake = new FakeAttachments()
  await withFiles(fake, async (x) => {
    const kindOf = async (data: Uint8Array, name: string, type: string) => {
      const f = await (await upload(x.base, 'u1', data, name, type)).json() as Record<string, any>
      assert.equal(f.size, data.length)
      return f.source_url.split('/')[3] as string
    }
    assert.equal(await kindOf(Buffer.from('<svg/>'), 'a.svg', 'image/svg+xml'), 'file')
    assert.equal(await kindOf(Buffer.from('不是图片'), 'a.png', 'image/png'), 'file')
    assert.equal(await kindOf(PNG, 'a.bin', 'application/octet-stream'), 'image', '按内容认图片')
    const huge = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 1)])   // 超过图片上限，也超过 JSON 请求体上限 4 MB
    assert.equal(await kindOf(huge, 'huge.png', 'image/png'), 'file')
    assert.ok([...fake.saved.values()].some(b => b.equals(huge)), '一个字节不差')
    assert.equal(await kindOf(Buffer.alloc(0), '空.txt', 'text/plain'), 'file')
    fake.rejectImage = true
    assert.equal(await kindOf(PNG, 'broken.png', 'image/png'), 'file')
  })
})

test('附件：存储失败返回 500 且连接不断；传到一半断开不留记录；不是 multipart 返回 400', async () => {
  const fake = new FakeAttachments()
  await withFiles(fake, async (x) => {
    fake.down = true
    assert.equal((await upload(x.base, 'u1', Buffer.alloc(3 * 1024 * 1024, 1), 'a.bin')).status, 500)
    assert.equal((await upload(x.base, 'u1', PNG, 'a.png')).status, 500)
    fake.down = false
    assert.equal((await post(x.base + '/files/upload', {}, { ...H, 'x-user-id': 'u1' })).status, 400)
    const url = new URL(x.base + '/files/upload')
    await new Promise<void>((resolve) => {
      const req = request(url, { method: 'POST', headers: { authorization: 'Bearer ' + KEY, 'x-user-id': 'u1', 'content-type': 'multipart/form-data; boundary=b', 'content-length': 100000 } })
      req.on('error', () => resolve())
      req.write('--b\r\nContent-Disposition: form-data; name="file"; filename="half.bin"\r\n\r\n' + 'x'.repeat(5000), () => { setTimeout(() => req.destroy(), 50) })
    })
    assert.equal((await upload(x.base, 'u1', PNG, 'ok.png')).status, 201, '之后照常能传')
    assert.equal(fake.saved.size, 1, '半截文件没有存下来')
  })
})

test('附件：没装 OSS 插件时没有地址，用 id 引用；没有附件服务时明确报错，普通对话不受影响', async () => {
  await withFiles(new FakeAttachments(false), async (x) => {
    const f = await (await upload(x.base, 'u1', PNG, 'a.png')).json() as Record<string, any>
    assert.equal(f.source_url, null)
    assert.equal((await askWith(x.base, 'u1', [{ transfer_method: 'local_file', upload_file_id: f.id }])).status, 200)
  })
  assert.equal((await upload(h.base, 'u1', PNG, 'a.png')).status, 503)
  assert.equal((await askWith(h.base, 'u1', [])).status, 200)
})

// ---- 本轮用户服务 dshServeTurnUser

const waitFor = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 400; i += 1) { if (ok()) return; await new Promise(r => setTimeout(r, 5)) }
  throw new Error('等待超时')
}
const slowScript: FakeAgent['script'] = () => ({ chunks: Array.from({ length: 20 }, (_, i) => 'c' + i), delayMs: 5 })
const askAs = (s: Harness, user: string, conversation_id = '', extra: Record<string, unknown> = {}) =>
  post(s.base + '/chat-messages', { query: 'hi', user, response_mode: 'streaming', conversation_id, ...extra })

test('本轮用户：两个用户同时提问各取各的；只认顶层 user，不认 inputs.user_id；结束后取不到', async () => {
  const seen: [string, string | undefined][] = []
  let s!: Harness
  s = await startHarness({ script: slowScript })
  try {
    const both = [askAs(s, 'app-1', '', { inputs: { user_id: 'app-2' } }), askAs(s, 'app-2', '', { inputs: { user_id: 'DEMO-1' } })]
    await waitFor(() => s.agents.size === 2 && [...s.agents.keys()].every(id => s.turnUser(id)))
    for (const id of s.agents.keys()) seen.push([id, s.turnUser(id)])
    const cids = (await Promise.all(both.map(async r => readSse(await r)))).map(f => f[0]!.conversation_id as string)
    assert.deepEqual(new Map(seen), new Map([[cids[0]!, 'app-1'], [cids[1]!, 'app-2']]))
    for (const id of cids) assert.equal(s.turnUser(id), undefined)
    assert.equal(s.turnUser('no-such-session'), undefined)
  } finally { await s.close() }
})

test('本轮用户：别人续聊被拒且不影响身份；切回本人后仍正确', async () => {
  const seen: (string | undefined)[] = []
  let s!: Harness
  s = await startHarness({ script: () => { seen.push(s.turnUser([...s.agents.keys()][0]!)); return { chunks: ['ok'] } } })
  try {
    const cid = (await readSse(await askAs(s, 'app-1')))[0]!.conversation_id as string
    assert.equal((await askAs(s, 'app-2', cid)).status, 404)
    assert.equal(s.turnUser(cid), undefined)
    await readSse(await askAs(s, 'app-1', cid))
    assert.deepEqual(seen, ['app-1', 'app-1'])
  } finally { await s.close() }
})

test('本轮用户：点停止后立即取不到，下一轮恢复', async () => {
  const s = await startHarness({ script: slowScript })
  try {
    const res = await askAs(s, 'app-1')
    const cid = [...s.agents.keys()][0]!
    await waitFor(() => s.turnUser(cid) === 'app-1')
    const reader = res.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    await post(s.base + '/chat-messages/' + first.match(/"task_id":"([^"]+)"/)![1] + '/stop', { user: 'app-1' })
    assert.equal(s.turnUser(cid), undefined)
    while (!(await reader.read()).done) { /* 读完 */ }
    const next = askAs(s, 'app-1', cid)
    await waitFor(() => s.turnUser(cid) === 'app-1')
    await readSse(await next)
  } finally { await s.close() }
})

test('本轮用户：模型出错后清理；客户端断开时保留到这一轮跑完再清理', async () => {
  const failing = await startHarness({ script: () => ({ chunks: [], error: new Error('模型挂了') }) })
  try {
    const cid = (await readSse(await askAs(failing, 'app-1')))[0]!.conversation_id as string
    assert.equal(failing.turnUser(cid), undefined)
  } finally { await failing.close() }
  const s = await startHarness({ script: slowScript })
  try {
    const abort = new AbortController()
    await fetch(s.base + '/chat-messages', { method: 'POST', headers: H, signal: abort.signal, body: JSON.stringify({ query: 'hi', user: 'app-1', response_mode: 'streaming' }) })
    const cid = [...s.agents.keys()][0]!
    await waitFor(() => s.turnUser(cid) === 'app-1')
    abort.abort()
    await new Promise(r => setTimeout(r, 20))
    assert.equal(s.turnUser(cid), 'app-1')
    await waitFor(() => s.turnUser(cid) === undefined)
  } finally { await s.close() }
})

test('本轮用户：网页工作台里正在跑的那一轮取不到，等它结束才绑定', async () => {
  let s!: Harness
  s = await startHarness({ script: slowScript })
  try {
    const cid = (await readSse(await askAs(s, 'app-1')))[0]!.conversation_id as string
    const agent = s.agents.get(cid)!
    agent.followup({ content: [{ type: 'text', text: '网页端发的' }] })
    let webDone = false
    void agent.whenIdle().then(() => { webDone = true })
    const next = askAs(s, 'app-1', cid)
    await waitFor(() => { if (!webDone) assert.equal(s.turnUser(cid), undefined); return s.turnUser(cid) === 'app-1' })
    assert.ok(webDone)
    await readSse(await next)
  } finally { await s.close() }
})

test('本轮用户：真实 cordis 里，别的插件用 ctx.get 就能取到；卸载 client-api 后取不到', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'client-api-cordis-'))
  const root = new Context()
  try {
    await root.plugin({ name: 'stubs', apply(ctx: any) {
      ctx.provide('webServer', { register: () => () => {} })
      ctx.provide('agents', { get: () => undefined })
      ctx.provide('agentDefaultModel', { currentSelection: () => ({}) })
    } } as any)
    let business!: Context
    await root.plugin({ name: 'business', apply(ctx: Context) { business = ctx } } as any)
    assert.equal(business.get('dshServeTurnUser'), undefined, '没装 client-api 时是 undefined，不抛错')
    const fiber = root.plugin({ name: 'client-api', inject: ['webServer', 'agents', 'agentDefaultModel'], apply } as any, Config({ dataDir: dir })) as any
    await fiber
    assert.equal(typeof business.get('dshServeTurnUser')?.getUser, 'function')
    assert.equal(business.get('dshServeTurnUser')!.getUser('x'), undefined)
    await fiber.dispose()
    assert.equal(business.get('dshServeTurnUser'), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('会话已被归档：返回 400 conversation_archived，不去问模型；恢复后照常', async () => {
  const archived: string[] = []
  const x = await startHarness({ archived })
  try {
    const ask = async (id: string): Promise<{ status: number; body: any }> => { const r = await post(x.base + '/chat-messages', { query: 'q', user: 'u1', response_mode: 'blocking', conversation_id: id, inputs: {} }); return { status: r.status, body: await r.json() } }
    const id = (await ask('')).body.conversation_id as string
    archived.push(id)
    const refused = await ask(id)
    assert.deepEqual([refused.status, refused.body.code], [400, 'conversation_archived'])
    assert.equal(x.agents.get(id)!.received.length, 1)
    archived.pop()
    assert.equal((await ask(id)).status, 200)
  } finally { await x.close() }
})
