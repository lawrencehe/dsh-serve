#!/usr/bin/env node
/**
 * 用真实的桶验证：甲实例存，空缓存的乙实例取；签名地址能直接下载。对象放在 selftest/<随机>/ 下，跑完删除。
 *   OSS_BUCKET=… OSS_KEY_ID=… OSS_KEY_SECRET=… [LIVE_BYTES=3145728] node scripts/live.mjs     先 npm run build
 * 境外机器到上海上行很慢，LIVE_BYTES 调小；集群里设 OSS_ENDPOINT 为内网地址，用默认大小
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import OSS from 'ali-oss'
import { OssObjectStore } from '../lib/object-store.js'
import { OssAttachmentStore } from '../lib/service.js'

const { OSS_BUCKET: bucket, OSS_REGION: region, OSS_KEY_ID: id, OSS_KEY_SECRET: secret } = process.env
if (!bucket || !region || !id || !secret) throw new Error('要设 OSS_BUCKET、OSS_REGION、OSS_KEY_ID、OSS_KEY_SECRET')
const endpoint = process.env.OSS_ENDPOINT || region + '.aliyuncs.com'
const prefix = 'selftest/' + randomUUID()
const objects = new OssObjectStore({ bucket, region, endpoint, publicEndpoint: region + '.aliyuncs.com', timeoutMs: 120000, accessKeyId: () => id, accessKeySecret: () => secret })
const homes = []
const pod = async () => { const dshHome = await mkdtemp(join(tmpdir(), 'oss-live-')); homes.push(dshHome); return new OssAttachmentStore(new Context(), objects, { dshHome, prefix }) }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
try {
  const a = await pod(), b = await pod()
  const image = await a.saveImage({ data: png, mediaType: 'image/png', name: 'a.png' })
  const body = Buffer.alloc(Number(process.env.LIVE_BYTES || 3 * 1024 * 1024), '附件')
  const t0 = Date.now()
  const file = await a.saveFile({ data: body, name: '报告 1.txt' })
  console.log('上传 ' + body.length + ' 字节用时 ' + (Date.now() - t0) + ' ms')
  assert.deepEqual(Buffer.from((await b.readImage(image)).data), png); console.log('OK 乙实例从 OSS 读到图片')
  const parts = []; for await (const c of b.readFileStream(file)) parts.push(c)
  assert.ok(Buffer.concat(parts).equals(body)); console.log('OK 乙实例从 OSS 读到文件')
  const imageUrl = await b.publicUrl('image', image, { expiresSeconds: 60 })
  const r1 = await fetch(imageUrl)
  assert.equal(r1.status, 200); assert.equal(r1.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await r1.arrayBuffer()), png)
  const r2 = await fetch(await b.publicUrl('file', file, { expiresSeconds: 60, filename: file.name }))
  assert.equal(r2.status, 200); assert.ok(r2.headers.get('content-disposition').includes(encodeURIComponent(file.name))); await r2.arrayBuffer()
  assert.equal((await fetch(imageUrl.split('?')[0])).status, 403); console.log('OK 签名地址能下载，去掉签名是 403')
  assert.deepEqual(b.identifyUrl(imageUrl), { kind: 'image', sha256: String(image.attachmentId).slice(7) })
  await assert.rejects(b.readImage({ ...image, attachmentId: 'sha256:' + '0'.repeat(64) }), { code: 'ATTACHMENT_NOT_FOUND' }); console.log('OK 不存在的附件明确报错')
} finally {
  const client = new OSS({ bucket, region, endpoint: 'https://' + endpoint, accessKeyId: id, accessKeySecret: secret, authorizationV4: true })
  const { objects: left } = await client.listV2({ prefix, 'max-keys': 100 })
  for (const o of left ?? []) await client.delete(o.name)
  console.log('已删除测试对象 ' + (left ?? []).length + ' 个')
  await Promise.all(homes.map(h => rm(h, { recursive: true, force: true })))
}
