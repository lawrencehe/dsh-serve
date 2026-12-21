// 附件进对象存储自测：升级 dsh、改 attachment-oss / client-api、改 DSH_SERVE_ATTACHMENT_OSS_* 之后跑。失败退出码 1。
// 在 dsh 容器里跑，只读容器自己的环境变量：
//   kubectl -n <命名空间> exec -i deploy/<Deployment 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/attachment-oss-selftest.mjs
// 会调真实模型（两问），模型要能看图。
// ① 走 dsh 自带的上传接口（工作台用的那个）传一张图、一个文件；② 走 client-api 传图并问真实模型，清掉本机缓存后再追问。
// 每次用随机内容，会留下两个测试会话和 3 个很小的附件；是否真在桶里，用输出的 key 另外到桶里核对。
// 环境变量 BIG_MB=50 时加测大文件，测完要按输出的 key 自己删。
// 测试环境（假模型、单独的桶前缀）：MOCK_MODEL=1 不核对模型回答的内容，OSS_PREFIX=<插件配置的 prefix>。
// 业务入口要求 inputs 里带字段（如 scene）时：TEST_INPUTS='<JSON>'。这三个是可选开关，用 kubectl exec … -- env X=… node … 传。
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'

for (const n of ['DSH_HOME', 'DSH_PORT', 'POD_IP', 'DSH_PUBLIC_URL', 'DSH_SERVE_PROXY_KEY', 'DSH_SERVE_CLIENT_API_KEY']) if (!process.env[n]) { console.error('容器里没有环境变量 ' + n); process.exit(1) }
const root = process.env.DSH_HOME + '/attachments/v1'
const prefix = process.env.OSS_PREFIX || 'attachments/v1', mockModel = process.env.MOCK_MODEL === '1'
let failed = false
const report = (ok, name, detail = '') => { if (!ok) failed = true; console.log((ok ? 'OK    ' : 'FAIL  ') + name + '  ' + detail) }

// 七段数码管数字 + 底部色条，数字和颜色随机，模型猜不出来
const SEG = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' }
const COLORS = [['红', [220, 20, 20]], ['绿', [20, 160, 40]], ['蓝', [20, 60, 220]]]
function picture() {
  const digits = Array.from({ length: 4 }, () => crypto.randomInt(10)).join('')
  const [color, rgb] = COLORS[crypto.randomInt(COLORS.length)]
  const w = 480, h = 260, px = Buffer.alloc(w * h * 3, 255)
  const rect = (x, y, rw, rh, c) => { for (let j = y; j < y + rh; j++) for (let i = x; i < x + rw; i++) px.set(c, (j * w + i) * 3) }
  ;[...digits].forEach((d, n) => {
    const x = 30 + n * 110, y = 25, k = [0, 0, 0]
    const at = { a: [x, y, 80, 14], g: [x, y + 73, 80, 14], d: [x, y + 146, 80, 14], f: [x, y, 14, 87], b: [x + 66, y, 14, 87], e: [x, y + 73, 14, 87], c: [x + 66, y + 73, 14, 87] }
    for (const s of SEG[d]) rect(...at[s], k)
  })
  rect(0, 215, w, 45, rgb)
  const raw = Buffer.concat(Array.from({ length: h }, (_, j) => Buffer.concat([Buffer.from([0]), px.subarray(j * w * 3, (j + 1) * w * 3)])))
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2
  return { digits, color, png: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]) }
}

function post(url, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: process.env.POD_IP, port: Number(process.env.DSH_PORT), path: url, method: 'POST', timeout: 240000,
      headers: { 'content-length': body.length, ...headers },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }) } catch { reject(new Error('HTTP ' + res.statusCode + ' ' + text.slice(0, 200))) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}
const workbench = (url, body, type) => post(url, body, {
  host: new URL(process.env.DSH_PUBLIC_URL).host, 'content-type': type,
  'x-dsh-serve-proxy-auth': process.env.DSH_SERVE_PROXY_KEY, 'x-dsh-serve-user': 'oss-selftest',
}).then(r => r.body)
const api = (url, body, type) => post(url, body, {
  'content-type': type,
  authorization: 'Bearer ' + process.env.DSH_SERVE_CLIENT_API_KEY, 'x-user-id': 'oss-selftest',
})
async function upload(name, type, data) {
  const b = 'selftest' + crypto.randomUUID()
  const r = await api('/v1/files/upload', Buffer.concat([
    Buffer.from('--' + b + '\r\nContent-Disposition: form-data; name="file"; filename="' + name + '"\r\nContent-Type: ' + type + '\r\n\r\n'),
    data, Buffer.from('\r\n--' + b + '--\r\n'),
  ]), 'multipart/form-data; boundary=' + b)
  if (r.status >= 300) throw new Error('上传失败 ' + r.status + ' ' + JSON.stringify(r.body))
  return r.body
}
const keyOf = url => decodeURIComponent(new URL(url).pathname.slice(1))
const ask = async (query, extra) => {
  const r = await api('/v1/chat-messages', Buffer.from(JSON.stringify({ query, user: 'oss-selftest', response_mode: 'blocking', inputs: JSON.parse(process.env.TEST_INPUTS || '{}'), conversation_id: '', ...extra })), 'application/json')
  if (r.status !== 200) throw new Error('对话失败 ' + r.status + ' ' + JSON.stringify(r.body))
  return r.body
}

try {
  const created = await workbench('/api/session/create', Buffer.from(JSON.stringify({
    type: 'client-request', rpcId: 'oss-selftest', method: 'session/create', payload: { args: { request: {} } },
  })), 'application/json')
  const sessionId = created.result?.value?.sessionId
  if (!sessionId) throw new Error('建会话失败 ' + JSON.stringify(created).slice(0, 300))
  const base = '/api/session/uploadFileBinary?sessionId=' + sessionId
  for (const [name, query, data] of [
    ['dsh 标准接口：上传图片', '&mediaType=image%2Fpng&name=oss-selftest.png', picture().png],
    ['dsh 标准接口：上传文件', '&name=oss-selftest.txt', Buffer.from('dsh attachment oss selftest ' + crypto.randomUUID())],
  ]) {
    const r = await workbench(base + query, data, 'application/octet-stream')
    const ref = r.ok ? (r.value.image ?? r.value.file) : undefined
    report(!!ref, name, ref ? 'bytes=' + data.length + ' sent_sha256=' + crypto.createHash('sha256').update(data).digest('hex') + ' id=' + ref.attachmentId : JSON.stringify(r.error))
  }

  const pic = picture()
  const up = await upload('oss-selftest-model.png', 'image/png', pic.png)
  const key = keyOf(up.source_url)
  report(true, 'client-api 上传图片', 'key=' + key)
  const again = await upload('oss-selftest-model.png', 'image/png', pic.png)
  report(keyOf(again.source_url) === key, '同一张图再传一次，桶里还是同一个对象')
  const got = await fetch(up.source_url)
  report(got.status === 200, '签名公网地址可打开', got.status + ' ' + got.headers.get('content-type'))
  const plain = await fetch(up.source_url.split('?')[0])
  report(plain.status === 403, '去掉签名打不开', String(plain.status))

  const first = await ask('请看我上传的图片，图里的 4 位数字是多少？只回答数字。', { files: [{ type: 'image', transfer_method: 'local_file', upload_file_id: up.id }] })
  report(mockModel ? !!first.answer : first.answer.replace(/\D/g, '').includes(pic.digits), mockModel ? '带图提问（假模型，不核对内容）' : '真实模型看图', '应为 ' + pic.digits + '，答：' + first.answer.slice(0, 120))

  const local = path.join(root, key.replace(prefix + '/', ''))
  const had = fs.existsSync(local)
  fs.rmSync(local, { force: true })
  const second = await ask('刚才那张图里，数字下面的横条是什么颜色？只回答颜色。', { conversation_id: first.conversation_id })
  report(mockModel ? !!second.answer : second.answer.includes(pic.color), '清掉本机缓存后追问', '应为 ' + pic.color + '，答：' + second.answer.slice(0, 120))
  report(had && fs.existsSync(local), '缓存已从 OSS 取回', local)

  const big = Number(process.env.BIG_MB || 0)
  if (big) {
    const data = crypto.randomBytes(big * 1024 * 1024), t = Date.now()
    const r = await upload('oss-selftest-big.bin', 'application/octet-stream', data)
    report(true, '大文件上传 ' + big + ' MB', (Date.now() - t) + ' ms id=' + r.id + ' key=' + keyOf(r.source_url))
  }
} catch (error) { report(false, '接口调用', String(error?.stack || error)) }
process.exit(failed ? 1 : 0)
