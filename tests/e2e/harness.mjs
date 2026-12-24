// 端到端题目共用：真实 dsh + 假模型，DSH_HOME 在临时目录，子进程只拿到列出来的环境变量。不调真实模型、不连外部。
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const ROOT = new URL('../..', import.meta.url).pathname
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function until(f, ms, label) {
  const end = Date.now() + ms
  for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error('等待超时：' + label); await sleep(50) }
}
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))

/**
 * 假模型（OpenAI 兼容）。按最后一条带「第N问」的提问决定怎么答：
 *   默认            「看到N个提问。」N 是历史里带「第N问」的提问数，用来确认历史传给了模型
 *   含「慢答」       先答一句，再每 50 ms 一片，共约 10 秒（测停止、并发）
 *   含「发组件」     正文里夹一个 <COMPONENT>…</COMPONENT>，标签故意切在两片之间
 *   含「看上下文」   报出第一条提问里请求上下文的字段名
 *   含「看取值」     报出第一条提问里请求上下文的「字段=取值」
 *   含「看附件」     报出最后一条提问里图片块的个数
 *   含「查身份」     先调用工具 whoami（fixtures/turn-user），再原样报出工具结果
 *   含「报用量」     结尾带一帧用量：输入 1200（其中缓存命中 1000）、输出 30、合计 1230
 *   含「欠费」       不答，直接返回 400 和欠费报错（供应商账号欠费时的样子）
 */
export async function startModel() {
  const state = { slowStarted: 0, requests: 0, log: [] }   // log：收到的每次请求 {raw 网线上的字节, encoding 压缩方式, body, closed 没答完就被断开}
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
      state.requests += 1
      const raw = Buffer.concat(chunks), encoding = req.headers['content-encoding']
      const body = JSON.parse((encoding === 'gzip' ? gunzipSync(raw) : raw).toString() || '{}')
      const seen = { raw, encoding, body, closed: false }; state.log.push(seen); res.on('close', () => { seen.closed = !res.writableFinished })
      const text = (m) => typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join('\n')
      const users = (body.messages ?? []).filter((m) => m.role === 'user')
      const asks = users.flatMap((m) => text(m).match(/第\d+问/g) ?? [])
      const lastMsg = users.findLast((m) => /第\d+问/.test(text(m))) ?? {}
      const last = text(lastMsg)
      if (last.includes('欠费')) {
        state.arrears = (state.arrears ?? 0) + 1
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'Access denied, please make sure your account is in good standing.', type: 'Arrearage', code: 'Arrearage' } }))
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const frame = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
      if (last.includes('查身份')) {
        const tail = (body.messages ?? []).at(-1)
        if (tail?.role !== 'tool') {
          frame({ tool_calls: [{ index: 0, id: 'call_' + state.requests, type: 'function', function: { name: 'whoami', arguments: '{}' } }] })
          frame({}, 'tool_calls')
          return res.end('data: [DONE]\n\n')
        }
        frame({ content: text(tail) })
      }
      frame({ content: '看到' + asks.length + '个提问。' })
      if (last.includes('慢答')) { state.slowStarted += 1; for (let i = 0; i < 200 && !res.destroyed; i += 1) { frame({ content: '慢' + i + ' ' }); await sleep(50) } }
      if (last.includes('发组件')) { frame({ content: '前文<COMPONENT>{"scene":"ask","type":"card",' }); frame({ content: '"data":{"a":1}}</COMPONENT>后文' }) }
      if (last.includes('看上下文')) frame({ content: '上下文字段[' + [...text(users[0] ?? {}).matchAll(/^([a-z_]+): /gm)].map((m) => m[1]).join(',') + ']' })
      if (last.includes('看取值')) frame({ content: '上下文取值[' + [...text(users[0] ?? {}).matchAll(/^([a-z_]+): (.*)$/gm)].map((m) => m[1] + '=' + m[2]).join(',') + ']' })
      if (last.includes('看附件')) { const parts = Array.isArray(lastMsg.content) ? lastMsg.content : []; frame({ content: '图片' + parts.filter((p) => p.type === 'image_url').length + '个' }) }
      frame({}, 'stop')
      if (last.includes('报用量')) res.write('data: ' + JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230, prompt_tokens_details: { cached_tokens: 1000 } } }) + '\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  const port = await listen(server)
  return { port, state, close: () => { server.closeAllConnections(); server.close() } }
}

/**
 * 建一套临时环境并装插件。
 *   plugins   要装的插件目录名（plugins/ 下），按顺序
 *   patch     追加到 profile 的 cordis.patch.yml 的内容，函数，参数是本环境
 *   env       每次启动都带的环境变量
 */
export async function createEnv({ name, plugins, patch = () => '', env = {} }) {
  const dsh = process.env.DSH_BIN
  if (!dsh) throw new Error('要设 DSH_BIN（目标版本的 dsh 可执行文件）')
  const work = mkdtempSync(join(tmpdir(), name + '-e2e-'))
  const home = join(work, 'home'), dshHome = join(home, 'dsh'), cwd = join(work, 'cwd'), workspace = join(work, 'workspace')
  for (const d of [home, cwd, join(work, 'pack')]) mkdirSync(d, { recursive: true })
  const model = await startModel()
  const baseEnv = { PATH: [dirname(dsh), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: home, DSH_HOME: dshHome, LANG: 'C.UTF-8', MOCK_API_KEY: 'mock', ...env }
  const self = { name, work, home, dshHome, cwd, workspace, model, port: 0, logs: '', child: null, results: [] }
  self.check = (what, ok, detail = '') => { self.results.push({ what, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + what + (detail === '' ? '' : '  —— ' + detail)) }
  self.section = (title) => console.log('\n== ' + title)
  for (const dir of plugins) {
    const tgz = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', join(work, 'pack')], { cwd: join(ROOT, 'plugins', dir), encoding: 'utf8' }).trim()
    execFileSync(dsh, ['plugin', '--profile', 'web', 'add', join(work, 'pack', tgz)], { cwd, env: baseEnv, stdio: 'pipe' })
  }
  self.patchFile = join(dshHome, 'profiles/web/cordis.patch.yml')
  self.writePatch = (extra = '') => writeFileSync(self.patchFile, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    "      mock: {displayName: mock, apiKeyEnv: MOCK_API_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:" + model.port + "/v1', models: [{id: mock, name: mock, input: [text, image]}]}",
    '- id: agent-default-model',
    '  config: {provider: mock, model: mock}',
    '- id: session-telemetry-otel',
    '  disabled: true',
    '',
  ].join('\n') + patch(self) + extra)
  self.writePatch()
  /** ready：判断起好了没有的函数，默认等端口能连上 */
  self.start = async (extra = {}, { ready, expectUp = true } = {}) => {
    const probe = net.createServer(); self.port = await listen(probe); await new Promise((r) => probe.close(r))
    self.logs = ''
    const child = spawn(dsh, ['--profile', 'web', '--host', '127.0.0.1', '--port', String(self.port), '--no-open'], { cwd, env: { ...baseEnv, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] })
    self.child = child
    child.exited = new Promise((r) => child.on('exit', (code, signal) => { child.done = { code, signal }; r(child.done) }))
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { self.logs += d })
    const up = ready ?? (() => fetch(self.base + '/', { signal: AbortSignal.timeout(2000) }).then(() => true, () => false))
    if (expectUp) { await until(async () => child.done || await up(), 60000, 'dsh 启动\n' + self.logs.slice(-2000)); if (child.done) throw new Error('dsh 退出了：' + self.logs.slice(-3000)) }
  }
  Object.defineProperty(self, 'base', { get: () => 'http://127.0.0.1:' + self.port })
  self.stop = async (signal = 'SIGTERM') => {
    const child = self.child
    if (!child || child.done) return child?.done
    child.kill(signal)
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
    const done = await child.exited
    clearTimeout(timer)
    return done
  }
  /** dsh 工作台用的接口（Remote API）：POST /api/<服务>/<方法> */
  self.rpc = (endpoint, headers = {}, args = {}) => new Promise((resolve) => {
    const body = JSON.stringify({ type: 'client-request', rpcId: 'e2e', method: endpoint, payload: { args } })
    const req = http.request({ host: '127.0.0.1', port: self.port, path: '/api/' + endpoint, method: 'POST', timeout: 30000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (d) => { t += d }); res.on('end', () => resolve({ status: res.statusCode, text: t }))
    })
    req.on('error', (e) => resolve({ status: 0, text: String(e) })); req.end(body)
  })
  /**
   * 像工作台那样点开一个会话：订阅会话流并要求在后台恢复 Agent（session/follow + activate）。
   * 收到历史快照就返回；和真的工作台一样，断开之后恢复出来的 Agent 仍留在进程里。
   */
  self.openInWorkbench = (sessionId, headers) => new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + self.port + '/api/remote.mux', { headers })
    const timer = setTimeout(() => { ws.close(); reject(new Error('工作台打开会话超时')) }, 20000)
    const done = (f, v) => { clearTimeout(timer); f(v) }
    ws.onopen = () => ws.send(JSON.stringify({ type: 'open', streamId: 'e2e', endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId }, activate: true } } } }))
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.type === 'item') done(resolve, { snapshot: m.value, close: () => ws.close() }); else done(reject, new Error('工作台打开会话失败：' + e.data)) }
    ws.onerror = (e) => done(reject, new Error('工作台连不上：' + (e.message ?? e.error)))
  })
  /** 收尾：停进程、删临时目录，返回失败数 */
  self.finish = async (error) => {
    if (error) { self.check('脚本跑完', false, String(error?.stack ?? error)); console.log(String(error?.stderr ?? '').slice(-2000)); console.log(self.logs.slice(-3000)) }
    if (self.child && !self.child.done) self.child.kill('SIGKILL')
    model.close()
    if (process.argv.includes('--keep')) console.log('保留目录 ' + work); else rmSync(work, { recursive: true, force: true })
    const failed = self.results.filter((r) => !r.ok)
    console.log('\n' + name + '：' + (self.results.length - failed.length) + '/' + self.results.length + ' 通过')
    return failed.length
  }
  return self
}
