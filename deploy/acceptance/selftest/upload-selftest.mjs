// dsh 附件上传自测：改部署清单、换数据卷、升级 dsh 之后跑一次。失败退出码 1。
// 在 dsh 容器里跑，只读容器自己的环境变量（DSH_HOME、DSH_PORT、POD_IP、DSH_PUBLIC_URL、DSH_SERVE_PROXY_KEY）：
//   kubectl -n <命名空间> exec -i deploy/<Deployment 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/upload-selftest.mjs
// 要求装了 proxy-auth 插件（靠信任头过鉴权）。
// 在 dsh 容器里走真实上传接口传一张图片和一个文本文件。上传失败时 HTTP 仍是 200，所以判断返回内容里的 ok。
// 会留下一个没有消息的空白会话；测试文件很小、按内容去重，反复运行不会增加。
import fs from 'node:fs'
import http from 'node:http'

for (const n of ['DSH_HOME', 'DSH_PORT', 'POD_IP', 'DSH_PUBLIC_URL', 'DSH_SERVE_PROXY_KEY']) if (!process.env[n]) { console.error('容器里没有环境变量 ' + n); process.exit(1) }
const home = process.env.DSH_HOME
// dsh 只认可信名单里的 Host，用公网域名
let failed = false
const report = (ok, name, detail) => { if (!ok) failed = true; console.log((ok ? 'OK    ' : 'FAIL  ') + name + '  ' + detail) }

const stat = fs.statSync(home)
report(stat.uid === process.getuid(), '数据目录属主', home + ' uid=' + stat.uid + '，dsh uid=' + process.getuid())

function post(path, body, type) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: process.env.POD_IP, port: Number(process.env.DSH_PORT), path, method: 'POST', timeout: 30000,
      headers: {
        host: new URL(process.env.DSH_PUBLIC_URL).host, 'content-type': type, 'content-length': body.length,
        'x-dsh-serve-proxy-auth': process.env.DSH_SERVE_PROXY_KEY, 'x-dsh-serve-user': 'upload-selftest',
      },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        try { resolve(JSON.parse(text)) } catch { reject(new Error('HTTP ' + res.statusCode + ' ' + text.slice(0, 200))) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

try {
  const created = await post('/api/session/create', Buffer.from(JSON.stringify({
    type: 'client-request', rpcId: 'upload-selftest', method: 'session/create', payload: { args: { request: {} } },
  })), 'application/json')
  const sessionId = created.result?.value?.sessionId
  if (!sessionId) throw new Error('建会话失败 ' + JSON.stringify(created).slice(0, 300))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  const base = '/api/session/uploadFileBinary?sessionId=' + sessionId
  for (const [name, path, body] of [
    ['上传图片', base + '&mediaType=image%2Fpng&name=selftest.png', png],
    ['上传文件', base + '&name=selftest.txt', Buffer.from('dsh upload selftest')],
  ]) {
    const result = await post(path, body, 'application/octet-stream')
    report(result.ok === true, name, JSON.stringify(result.ok ? (result.value.image ?? result.value.file).attachmentId : result.error))
  }
} catch (error) { report(false, '接口调用', String(error)) }
process.exit(failed ? 1 : 0)
