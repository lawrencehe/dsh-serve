/** 附件服务：用内存里的假 OSS，每个「容器」一个独立的 DSH_HOME */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ObjectNotFoundError, OssObjectStore, type ObjectStore } from '../src/object-store.ts'
import { prepareFiles } from '../src/prepare.ts'
import { OssAttachmentStore } from '../src/service.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const image = { data: PNG, mediaType: 'image/png' as const, name: 'a.png' }
const homes: string[] = []
after(() => Promise.all(homes.map(h => rm(h, { recursive: true, force: true }))))

class FakeOss implements ObjectStore {
  readonly data = new Map<string, { body: Buffer; type: string }>()
  gets = 0
  down = false
  delayMs = 0
  private check(): void { if (this.down) throw new Error('connect ETIMEDOUT') }
  async put(key: string, path: string, type: string): Promise<void> { this.check(); this.data.set(key, { body: await readFile(path), type }) }
  async get(key: string): Promise<Readable> {
    this.gets += 1
    this.check()
    if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs))
    const hit = this.data.get(key)
    if (!hit) throw new ObjectNotFoundError(key)
    return Readable.from([hit.body])
  }
  async exists(key: string): Promise<boolean> { this.check(); return this.data.has(key) }
  async signedUrl(key: string): Promise<string> { return 'https://b.oss.example/' + key + '?sig=1' }
  keyFromUrl(url: string): string | undefined { return url.startsWith('https://b.oss.example/') ? new URL(url).pathname.slice(1) : undefined }
}

async function pod(oss: ObjectStore): Promise<OssAttachmentStore> {
  const dshHome = await mkdtemp(join(tmpdir(), 'attachment-oss-'))
  homes.push(dshHome)
  return new OssAttachmentStore(new Context(), oss, { dshHome, prefix: 'attachments/v1' })
}
const collect = async (it: AsyncIterable<Uint8Array>): Promise<string> => {
  const parts: Uint8Array[] = []
  for await (const c of it) parts.push(c)
  return Buffer.concat(parts).toString()
}
const code = (expected: string) => (e: unknown) => { assert.equal((e as { code?: string }).code, expected); return true }
async function corrupt(path: string): Promise<void> {
  const size = (await stat(path)).size
  await chmod(path, 0o600); await writeFile(path, Buffer.alloc(size, 1))
}

test('甲容器存图片和文件，空缓存的乙容器都能读', async () => {
  const oss = new FakeOss(), a = await pod(oss), b = await pod(oss)
  const [img] = await a.saveImages([image])
  const one = await a.saveImage(image)
  const file = await a.saveFile({ data: Buffer.from('报告'), name: '报告.txt' })
  const streamed = await a.saveFileStream({ data: Readable.from([Buffer.from('流'), Buffer.from('式')]), name: 's.txt' })
  assert.equal(one.attachmentId, img!.attachmentId)
  assert.equal(oss.data.size, 3)
  assert.deepEqual([...oss.data.values()].map(v => v.type).sort(), ['application/octet-stream', 'application/octet-stream', 'image/png'])
  assert.deepEqual(Buffer.from((await b.readImage(img!)).data), PNG)
  assert.equal(await collect(b.readFileStream(file)), '报告')
  assert.equal(await collect(b.readFileStream(streamed)), '流式')
  const gets = oss.gets
  await b.readImage(img!); await collect(b.readFileStream(file))
  assert.equal(oss.gets, gets, '第二次读走本地缓存')
})

test('发给模型的图片版本也能从 OSS 生成', async () => {
  const oss = new FakeOss(), ref = await (await pod(oss)).saveImage(image)
  const out = await (await pod(oss)).readImageRequest(ref, { width: 1, height: 1, maxImageBytes: 1e6, imageTargetBytes: 1e6 })
  assert.equal(out.width, 1)
})

test('写 OSS 失败就是上传失败，四个入口都一样', async () => {
  const oss = new FakeOss(), s = await pod(oss)
  oss.down = true
  await assert.rejects(s.saveImage(image), code('ATTACHMENT_WRITE_FAILED'))
  await assert.rejects(s.saveImages([image]), code('ATTACHMENT_WRITE_FAILED'))
  await assert.rejects(s.saveFile({ data: PNG }), code('ATTACHMENT_WRITE_FAILED'))
  await assert.rejects(s.saveFileStream({ data: Readable.from([PNG]) }), code('ATTACHMENT_WRITE_FAILED'))
})

test('本地缓存坏了会重新取', async () => {
  const oss = new FakeOss(), s = await pod(oss)
  const img = await s.saveImage(image), file = await s.saveFile({ data: Buffer.from('hello'), name: 'h.txt' })
  await corrupt(s.imageHostPath(img))
  assert.deepEqual(Buffer.from((await s.readImage(img)).data), PNG)
  await corrupt(s.fileHostPath(file))
  await assert.rejects(collect(s.readFileStream(file)), code('ATTACHMENT_CORRUPT'))
  assert.equal(await collect(s.readFileStream(file)), 'hello', '第二次恢复')
})

test('OSS 上的内容不对或没有：明确报错，不写进缓存', async () => {
  const oss = new FakeOss(), a = await pod(oss), b = await pod(oss)
  const img = await a.saveImage(image), file = await a.saveFile({ data: Buffer.from('hello'), name: 'h.txt' })
  for (const v of oss.data.values()) v.body = Buffer.alloc(v.body.length, 7)
  await assert.rejects(b.readImage(img), code('ATTACHMENT_CORRUPT'))
  await assert.rejects(b.ensureFile(file), code('ATTACHMENT_CORRUPT'))
  await assert.rejects(stat(b.fileHostPath(file)))
  oss.data.clear()
  await assert.rejects(b.readImage(img), code('ATTACHMENT_NOT_FOUND'))
  oss.down = true
  await assert.rejects(b.readImage(img), code('ATTACHMENT_READ_FAILED'))
  assert.deepEqual(Buffer.from((await a.readImage(img)).data), PNG, 'OSS 断了，本地有的照常读')
})

test('同时读同一附件只下载一次，一个取消不影响别人', async () => {
  const oss = new FakeOss(), img = await (await pod(oss)).saveImage(image), b = await pod(oss)
  oss.delayMs = 50
  const stop = new AbortController()
  const cancelled = b.readImage(img, stop.signal)
  const others = [b.readImage(img), b.readImage(img)]
  setTimeout(() => stop.abort(new Error('用户停止')), 10)
  await assert.rejects(cancelled, /用户停止/)
  await Promise.all(others)
  assert.equal(oss.gets, 1)
})

test('调模型前把文件取到本地；取不到也不中断', async () => {
  const oss = new FakeOss(), file = await (await pod(oss)).saveFile({ data: Buffer.from('hello'), name: 'h.txt' }), b = await pod(oss)
  const run = async (refs: FileAttachmentRef[], warnings: string[]): Promise<boolean> => {
    let present = false
    const options = { messages: [{ content: refs.map(attachment => ({ type: 'file', attachment })) }] } as unknown as GenerateOptions
    const next = async function* (): AsyncGenerator<StreamChunk> { present = await stat(b.fileHostPath(refs[0]!)).then(() => true, () => false); yield { type: 'text-delta', text: 'ok' } as StreamChunk }
    const out: StreamChunk[] = []
    for await (const c of prepareFiles(options, next, (r, s) => b.ensureFile(r, s), m => warnings.push(m))) out.push(c)
    assert.equal(out.length, 1)
    return present
  }
  const warnings: string[] = []
  assert.equal(await run([file], warnings), true)
  assert.deepEqual(warnings, [])
  const missing = { ...file, attachmentId: 'sha256:' + '0'.repeat(64) } as FileAttachmentRef
  assert.equal(await run([missing], warnings), false)
  assert.equal(warnings.length, 1)
})

test('搬迁：只传 OSS 没有的，坏文件报出来，重复跑不重传', async () => {
  const oss = new FakeOss(), s = await pod(oss)
  const img = await s.saveImage(image)
  await s.saveFile({ data: Buffer.from('x'), name: 'x.txt' })
  await s.saveFile({ data: Buffer.from('x'), name: 'y.txt' })
  const bad = await s.saveFile({ data: Buffer.from('bad'), name: 'bad.txt' })
  oss.data.clear()
  await corrupt(s.fileHostPath(bad))
  const first = await s.importLocal()
  assert.deepEqual([first.uploaded, first.skipped, first.failed.length], [2, 0, 1])
  assert.ok([...oss.data.values()].some(v => v.type === 'image/png'))
  const second = await s.importLocal()
  assert.deepEqual([second.uploaded, second.skipped, second.failed.length], [0, 2, 1])
  assert.deepEqual(Buffer.from((await (await pod(oss)).readImage(img)).data), PNG)
})

test('从地址认附件：只认本桶、本前缀、规范路径', async () => {
  const s = await pod(new FakeOss()), img = await s.saveImage(image), sha = String(img.attachmentId).slice(7)
  assert.deepEqual(s.identifyUrl(await s.publicUrl('image', img, { expiresSeconds: 60 })), { kind: 'image', sha256: sha })
  for (const url of ['https://evil.example/attachments/v1/objects/' + sha.slice(0, 2) + '/' + sha, 'https://b.oss.example/other/' + sha, 'https://b.oss.example/attachments/v1/objects/zz/' + sha, '不是地址']) {
    assert.equal(s.identifyUrl(url), undefined, url)
  }
})

test('真实 OSS 客户端：签名不联网，地址解析防冒充；没配密钥时报错', async () => {
  const make = (key: string) => new OssObjectStore({ bucket: 'bkt', region: 'oss-cn-shanghai', endpoint: 'oss-cn-shanghai-internal.aliyuncs.com', publicEndpoint: 'oss-cn-shanghai.aliyuncs.com', timeoutMs: 1000, accessKeyId: () => key, accessKeySecret: () => key })
  const url = await make('test').signedUrl('attachments/v1/objects/ab/x', { expiresSeconds: 60, filename: "报告 (1)'.pdf" })
  assert.equal(new URL(url).hostname, 'bkt.oss-cn-shanghai.aliyuncs.com')
  assert.ok(!url.includes('internal'))
  assert.equal(make('test').keyFromUrl(url), 'attachments/v1/objects/ab/x')
  for (const bad of ['http://bkt.oss-cn-shanghai.aliyuncs.com/x', 'https://bkt.oss-cn-shanghai.aliyuncs.com.evil.com/x', 'https://bkt.oss-cn-shanghai.aliyuncs.com:8443/x', 'https://u@evil.com/x', 'https://other.oss-cn-shanghai.aliyuncs.com/x']) {
    assert.equal(make('test').keyFromUrl(bad), undefined, bad)
  }
  await assert.rejects(make('').exists('x'), /密钥没有设置/)
})
