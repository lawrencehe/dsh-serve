#!/usr/bin/env node
/**
 * 端到端：真实 dsh + client-api + 本插件 + 假模型 + 真实的桶。对象放在 selftest/<随机>/ 下，跑完删除；DSH_HOME 在临时目录。
 *   DSH_BIN=<dsh 0.3.0-rc.1> OSS_BUCKET=… OSS_REGION=oss-cn-… OSS_KEY_ID=… OSS_KEY_SECRET=… node scripts/e2e.mjs     先在两个插件里 npm run build
 * 子进程只拿到列出来的环境变量。要真实桶的密钥，不进 CI。
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import OSS from 'ali-oss'
import sharp from 'sharp'

const here = new URL('..', import.meta.url).pathname
const { DSH_BIN: dsh, OSS_BUCKET: bucket, OSS_REGION: region, OSS_KEY_ID: keyId, OSS_KEY_SECRET: keySecret } = process.env
if (!dsh || !bucket || !region || !keyId || !keySecret) throw new Error('要设 DSH_BIN、OSS_BUCKET、OSS_REGION、OSS_KEY_ID、OSS_KEY_SECRET')
const PUBLIC = region + '.aliyuncs.com', prefix = 'selftest/' + randomUUID()
const bucketClient = new OSS({ bucket, region, endpoint: 'https://' + PUBLIC, accessKeyId: keyId, accessKeySecret: keySecret, authorizationV4: true })
const objects = async () => ((await bucketClient.listV2({ prefix: prefix + '/', 'max-keys': 100 })).objects ?? []).map(o => o.name)
const work = mkdtempSync(join(tmpdir(), 'attachment-oss-e2e-'))
const home = join(work, 'home'), dshHome = join(home, 'dsh'), cwd = join(work, 'cwd')
for (const d of [home, cwd, join(work, 'pack')]) mkdirSync(d, { recursive: true })

const results = []
const check = (name, ok, detail = '') => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === '' ? '' : '  —— ' + detail)) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(f, ms, label) {
  for (const end = Date.now() + ms; ;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error('等待超时：' + label); await sleep(100) }
}
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))

// 假模型：回答里报告这次请求带了几张图、几个文件路径，路径上的内容读不读得到
const model = http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c)); req.on('end', () => {
    const text = JSON.stringify(JSON.parse(Buffer.concat(chunks).toString() || '{}').messages ?? [])
    const images = (text.match(/data:image\//g) ?? []).length
    const paths = [...new Set([...text.matchAll(/saved at \\+"([^"\\]+)/g)].map(m => m[1]))]
    const contents = paths.map(p => existsSync(p) ? readFileSync(p, 'utf8') : '<缺>')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const frame = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'm', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
    frame({ content: '图' + images + ' 文件[' + contents.join('|') + ']' }); frame({}, 'stop')
    res.end('data: [DONE]\n\n')
  })
})
const modelPort = await listen(model)
const baseEnv = {
  PATH: [dirname(dsh), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: home, DSH_HOME: dshHome, LANG: 'C.UTF-8',
  DSH_SERVE_CLIENT_API_KEY: 'e2e', MOCK_API_KEY: 'mock',
}
const ossEnv = { DSH_SERVE_ATTACHMENT_OSS_BUCKET: bucket, DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID: keyId, DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET: keySecret }

const profile = ({ endpoint = PUBLIC, importLocal = false } = {}) => writeFileSync(join(dshHome, 'profiles/web/cordis.patch.yml'), `
- id: llm-pi-ai
  config:
    providers:
      mock: {displayName: mock, apiKeyEnv: MOCK_API_KEY, api: openai-completions, baseURL: 'http://127.0.0.1:${modelPort}/v1', models: [{id: mock, name: mock, input: [text, image]}]}
- id: agent-default-model
  config: {provider: mock, model: mock}
- id: session-telemetry-otel
  disabled: true
- id: dsh-serve-client-api
  config: {dataDir: '${join(dshHome, 'client-api')}', cwd: '${join(work, 'workspace')}', agentPreset: minimal}
- id: dsh-serve-attachment-oss
  config: {bucket: '${bucket}', region: '${region}', endpoint: '${endpoint}', publicEndpoint: '${PUBLIC}', prefix: '${prefix}', importLocal: ${importLocal}, timeoutMs: 20000}
`)

let child, port, logs = '', allLogs = ''
async function start(env) {
  const probe = net.createServer(); port = await listen(probe); await new Promise(r => probe.close(r))
  logs = ''
  const me = child = spawn(dsh, ['--profile', 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: { ...baseEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  me.exited = new Promise(r => me.on('exit', (code) => { me.done = true; r(code) }))
  for (const s of [me.stdout, me.stderr]) s.on('data', (d) => { logs += d; allLogs += d })
  await until(() => me.done || fetch(url('/parameters'), { headers: auth }).then(r => r.ok, () => false), 60000, 'dsh 启动')
  if (me.done) throw new Error('dsh 退出了：' + logs.slice(-3000))
}
async function stop() {
  if (!child || child.done) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
  await child.exited; clearTimeout(timer)
}
const auth = { authorization: 'Bearer e2e' }
const url = path => 'http://127.0.0.1:' + port + '/v1' + path
async function upload(user, data, name, type) {
  const form = new FormData(); form.append('file', new Blob([data], { type }), name)
  const r = await fetch(url('/files/upload'), { method: 'POST', headers: { ...auth, 'x-user-id': user }, body: form })
  return { status: r.status, ...await r.json().catch(() => ({})) }
}
async function ask(user, files, id = '') {
  const r = await fetch(url('/chat-messages'), { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, signal: AbortSignal.timeout(90000),
    body: JSON.stringify({ query: '看附件', user, conversation_id: id, response_mode: 'blocking', inputs: {}, files }) })
  const b = await r.json().catch(() => ({}))
  return { status: r.status, answer: b.answer ?? '', id: b.conversation_id ?? id, error: b.message ?? '' }
}
const byUrl = f => ({ type: 'image', transfer_method: 'remote_url', url: f.source_url })
const byId = f => ({ type: 'document', transfer_method: 'local_file', upload_file_id: f.id })
const png = color => sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).png().toBuffer()

try {
  for (const dir of ['../client-api', '.']) {
    const tgz = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', join(work, 'pack')], { cwd: join(here, dir), encoding: 'utf8' }).trim()
    execFileSync(dsh, ['plugin', '--profile', 'web', 'add', join(work, 'pack', tgz)], { cwd, env: baseEnv, stdio: 'pipe' })
  }

  console.log('== 1 没设开关：照旧只存本地')
  profile(); await start({})
  const old = await upload('ua', await png('red'), '旧图.png', 'image/png')
  const a1 = await ask('ua', [byId(old)])
  check('没有 OSS 也能上传并发给模型', old.status === 201 && old.source_url === null && a1.answer.startsWith('图1'), a1.answer || a1.error)
  check('没有写 OSS', (await objects()).length === 0)
  const oldSha = readdirSync(join(dshHome, 'attachments/v1/objects'), { recursive: true }).find(f => /[a-f0-9]{64}$/.test(f)).slice(-64)
  await stop()

  console.log('== 2 打开开关并搬迁')
  profile({ importLocal: true }); await start(ossEnv)
  // 成功的汇总是 info 级日志，dsh 默认不打到标准输出，所以看桶里的对象
  await until(async () => (await objects()).length >= 1, 60000, '搬迁结束')
  check('旧图搬进 OSS', (await objects())[0].endsWith(oldSha) && !/搬迁(本地附件)?失败/.test(logs))
  const image = await upload('ua', await png('blue'), '新图.png', 'image/png')
  const doc = await upload('ua', Buffer.from('报告正文'), '报告.txt', 'text/plain')
  check('新附件写进 OSS', image.status === 201 && doc.status === 201 && (await objects()).length === 3)
  const a2 = await ask('ua', [byUrl(image), byId(doc)], a1.id)
  check('续聊：旧图新图都给了模型，文件路径读得到', a2.answer === '图2 文件[报告正文]', a2.answer || a2.error)
  check('别人不能用这个附件', (await ask('ub', [byUrl(image)])).status === 400 && (await ask('ub', [byId(doc)])).status === 400)
  check('外部地址被拒', (await ask('ua', [{ transfer_method: 'remote_url', url: 'http://127.0.0.1:' + modelPort + '/x.png' }])).status === 400)
  await stop()

  console.log('== 3 换容器：本地附件和缓存都没了')
  rmSync(join(dshHome, 'attachments'), { recursive: true, force: true }); rmSync(join(dshHome, 'cache/attachments'), { recursive: true, force: true })
  profile(); await start(ossEnv)
  const a3 = await ask('ua', [], a1.id)
  check('续聊：两张图和文件都从 OSS 取回', a3.answer === '图2 文件[报告正文]', a3.answer || a3.error)
  const history = (await (await fetch(url('/messages?user=ua&limit=20&conversation_id=' + a1.id), { headers: auth })).json()).data
  const links = history.flatMap(m => m.message_files)
  const fetched = await Promise.all(links.map(f => fetch(f.url).then(async r => ({ status: r.status, size: (await r.arrayBuffer()).byteLength, type: r.headers.get('content-type') }))))
  check('历史里三个附件的地址都能直接打开', links.length === 3 && fetched.every(f => f.status === 200 && f.size > 0), fetched.map(f => f.type).join('、'))
  await stop()

  console.log('== 4 OSS 连不上')
  rmSync(join(dshHome, 'attachments'), { recursive: true, force: true })
  profile({ endpoint: 'oss-down.invalid' }); await start(ossEnv)
  const t = await ask('uc', [])
  check('纯文字对话不受影响', t.status === 200 && t.answer.startsWith('图0'), t.answer || t.error)
  const failed = await upload('uc', await png('green'), 'x.png', 'image/png')
  check('上传明确失败', failed.status === 500, failed.message)
  const a4 = await ask('ua', [], a1.id)
  check('带图的旧会话明确报错，不假装看过', a4.status >= 400 || !a4.answer.startsWith('图2'), 'HTTP ' + a4.status + ' ' + (a4.error || a4.answer))
  check('dsh 没有退出', !child.done)
  await stop()
  check('日志里没有密钥', !allLogs.includes(keySecret))
} catch (error) {
  check('脚本跑完', false, String(error?.stack ?? error)); console.log(String(error?.stderr ?? '').slice(-2000)); console.log(logs.slice(-4000).replaceAll(keySecret, '***'))
} finally {
  if (child && !child.done) child.kill('SIGKILL')
  model.closeAllConnections(); model.close()
  const left = await objects()
  for (const name of left) await bucketClient.delete(name)
  console.log('已删除测试对象 ' + left.length + ' 个')
  rmSync(work, { recursive: true, force: true })
}
const bad = results.filter(ok => !ok).length
console.log('\n' + (results.length - bad) + '/' + results.length + ' 通过')
process.exit(bad ? 1 : 0)
