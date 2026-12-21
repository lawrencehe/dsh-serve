/**
 * 附件服务：以 OSS 为准，本地目录只做缓存。图片规范化、校验、生成模型请求版本都沿用上游 LocalAttachmentStore。
 * 写：本地和 OSS 都成功才返回引用。读：本地没有或坏了，从 OSS 取回并核对 SHA-256。
 */
import { createReadStream } from 'node:fs'
import { open, readdir, stat, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentError, isAttachmentError } from '@deepseek-ai/dsh-attachment'
import type {
  FileAttachmentRef, ImageAttachmentRef, SaveFileAttachment, SaveFileStreamAttachment, SaveImageAttachment, StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { commitPreparedImageFile, LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { ObjectNotFoundError, type ObjectStore, type SignOptions } from './object-store.ts'

export type Kind = 'image' | 'file'
const FOLDER: Record<Kind, string> = { image: 'objects', file: 'file-objects' }
const OCTET = 'application/octet-stream'

export interface ServiceOptions {
  dshHome?: string
  /** 对象路径前缀，不带首尾斜杠 */
  prefix: string
}

export interface ImportResult { uploaded: number; skipped: number; failed: { path: string; error: string }[] }

const hex = (ref: { attachmentId: unknown }): string => {
  const match = /^sha256:([a-f0-9]{64})$/.exec(String(ref.attachmentId))
  if (!match) throw new AttachmentError('Attachment reference is invalid.', 'INVALID_ATTACHMENT_REF')
  return match[1]!
}

export class OssAttachmentStore extends LocalAttachmentStore {
  private readonly objects: ObjectStore
  private readonly prefix: string
  private readonly inflight = new Map<string, Promise<void>>()

  constructor(ctx: Context, objects: ObjectStore, options: ServiceOptions) {
    super(ctx, options.dshHome === undefined ? {} : { dshHome: options.dshHome })
    this.objects = objects
    this.prefix = options.prefix
  }

  // ---- 写

  override async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    const ref = await super.saveImage(input)
    await this.upload('image', ref, this.imageHostPath(ref), ref.mediaType)
    return ref
  }

  // 上游的 saveImages 不经过 saveImage，要单独处理
  override async saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> {
    const refs = await super.saveImages(inputs)
    await Promise.all(refs.map(ref => this.upload('image', ref, this.imageHostPath(ref), ref.mediaType)))
    return refs
  }

  override async saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef> {
    const ref = await super.saveFile(input)
    await this.upload('file', ref, this.fileHostPath(ref), OCTET)
    return ref
  }

  override async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
    const ref = await super.saveFileStream(input)
    await this.upload('file', ref, this.fileHostPath(ref), OCTET)
    input.signal?.throwIfAborted()
    return ref
  }

  // ---- 读

  override async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    try {
      return await super.readImage(ref, signal)
    } catch (error) {
      if (!isAttachmentError(error) || error.code !== 'ATTACHMENT_NOT_FOUND' && error.code !== 'ATTACHMENT_CORRUPT') throw error
    }
    await this.once('image', ref, signal, () => this.fetchImage(ref))
    return super.readImage(ref, signal)
  }

  override async* readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    await this.ensureFile(ref, signal)
    try {
      yield* super.readFileStream(ref, signal)
    } catch (error) {
      // 内容已经吐出去一部分，这次只能失败；删掉坏的缓存，下次重新取
      if (isAttachmentError(error) && error.code === 'ATTACHMENT_CORRUPT') await this.dropFile(ref)
      throw error
    }
  }

  /** 保证文件在本地；fileHostPath() 是同步的，给模型路径之前要先调它 */
  async ensureFile(ref: FileAttachmentRef, signal?: AbortSignal): Promise<void> {
    if (await this.cached(ref)) return
    await this.once('file', ref, signal, () => this.fetchFile(ref))
  }

  // ---- 给接入层用（client-api）

  /** 浏览器可直接访问的临时地址 */
  publicUrl(kind: Kind, ref: ImageAttachmentRef | FileAttachmentRef, options: SignOptions): Promise<string> {
    return this.objects.signedUrl(this.key(kind, hex(ref)), options)
  }

  /** 从 publicUrl 给出的地址认出是哪个附件；不是本桶附件的地址返回 undefined。只解析，不联网，也不代表有权访问 */
  identifyUrl(url: string): { kind: Kind; sha256: string } | undefined {
    const key = this.objects.keyFromUrl(url)
    const sha256 = key?.slice(-64) ?? ''
    if (!/^[a-f0-9]{64}$/.test(sha256)) return undefined
    const kind = (['image', 'file'] as const).find(k => this.key(k, sha256) === key)
    return kind && { kind, sha256 }
  }

  // ---- 搬迁

  /** 把本地已有、OSS 还没有的附件传上去。只读本地文件，可以重复跑 */
  async importLocal(): Promise<ImportResult> {
    const result: ImportResult = { uploaded: 0, skipped: 0, failed: [] }
    for (const kind of ['image', 'file'] as const) {
      const root = join(this.root, FOLDER[kind])
      const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const path = join(entry.parentPath, entry.name)
        try {
          const key = this.key(kind, entry.name)
          if (await this.objects.exists(key)) { result.skipped += 1; continue }
          if (await digestFile(path) !== entry.name) throw new Error('内容和文件名里的 SHA-256 不一致')
          await this.objects.put(key, path, kind === 'image' ? await sniffImage(path) : OCTET)
          result.uploaded += 1
        } catch (error) {
          result.failed.push({ path, error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    return result
  }

  private key(kind: Kind, sha256: string): string {
    return this.prefix + '/' + FOLDER[kind] + '/' + sha256.slice(0, 2) + '/' + sha256
  }

  private async upload(kind: Kind, ref: ImageAttachmentRef | FileAttachmentRef, path: string, contentType: string): Promise<void> {
    try {
      await this.objects.put(this.key(kind, hex(ref)), path, contentType)
    } catch (error) {
      throw new AttachmentError('Unable to persist attachment to object storage.', 'ATTACHMENT_WRITE_FAILED', { cause: error })
    }
  }

  /** 同一附件同时只下载一次；某个等待者取消不影响其他等待者 */
  private async once(kind: Kind, ref: ImageAttachmentRef | FileAttachmentRef, signal: AbortSignal | undefined, run: () => Promise<void>): Promise<void> {
    signal?.throwIfAborted()
    // 文件的本地路径带文件名，同内容不同名要各取一次
    const id = kind + ':' + hex(ref) + ':' + (kind === 'file' ? ref.name : '')
    let pending = this.inflight.get(id)
    if (!pending) {
      pending = run().catch((error: unknown) => { throw readFailure(error) }).finally(() => { this.inflight.delete(id) })
      this.inflight.set(id, pending)
    }
    if (!signal) return pending
    let abort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      abort = () => { reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
    })
    try { await Promise.race([pending, aborted]) } finally { signal.removeEventListener('abort', abort) }
  }

  private async fetchImage(ref: ImageAttachmentRef): Promise<void> {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of await this.objects.get(this.key('image', hex(ref))) as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > ref.bytes) throw new AttachmentError('Stored attachment is larger than its reference.', 'ATTACHMENT_CORRUPT')
      chunks.push(chunk)
    }
    const data = Buffer.concat(chunks)
    // 先核对再动缓存：OSS 上的内容不对时，不删本地文件
    if (createHash('sha256').update(data).digest('hex') !== hex(ref)) {
      throw new AttachmentError('Stored attachment failed integrity verification.', 'ATTACHMENT_CORRUPT')
    }
    await remove(this.imageHostPath(ref))
    await commitPreparedImageFile(this.root, { data, ref })
  }

  private async fetchFile(ref: FileAttachmentRef): Promise<void> {
    const data = await this.objects.get(this.key('file', hex(ref))) as AsyncIterable<Uint8Array>
    await this.dropFile(ref)
    // 上游按实际内容算哈希、决定存到哪，内容不对就不会落到 ref 的路径上
    const stored = await super.saveFileStream({ data, name: ref.name })
    if (stored.attachmentId !== ref.attachmentId || stored.bytes !== ref.bytes) {
      throw new AttachmentError('Stored file attachment failed integrity verification.', 'ATTACHMENT_CORRUPT')
    }
  }

  private async cached(ref: FileAttachmentRef): Promise<boolean> {
    try {
      return (await stat(this.fileHostPath(ref))).size === ref.bytes
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  /** 带文件名的路径和按哈希命名的文件是同一份内容的两个硬链接，要一起删 */
  private async dropFile(ref: FileAttachmentRef): Promise<void> {
    const sha256 = hex(ref)
    await remove(this.fileHostPath(ref))
    await remove(join(this.root, FOLDER.file, sha256.slice(0, 2), sha256))
  }
}

async function remove(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
}

function readFailure(error: unknown): unknown {
  if (isAttachmentError(error)) return error
  if (error instanceof ObjectNotFoundError) return new AttachmentError('Attachment object is missing.', 'ATTACHMENT_NOT_FOUND', { cause: error })
  return new AttachmentError('Unable to read attachment from object storage.', 'ATTACHMENT_READ_FAILED', { cause: error })
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) hash.update(chunk)
  return hash.digest('hex')
}

/** 上游存下来的图片只有这几种格式，看文件头就够 */
async function sniffImage(path: string): Promise<string> {
  const handle = await open(path)
  try {
    const head = Buffer.alloc(12)
    await handle.read(head, 0, 12, 0)
    if (head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG') return 'image/png'
    if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg'
    if (head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
    if (head.toString('latin1', 0, 3) === 'GIF') return 'image/gif'
    return OCTET
  } finally { await handle.close() }
}
