/** 对象存储的最小接口和阿里云 OSS 实现。不依赖 dsh；换别的云只改这个文件 */
import type { Readable } from 'node:stream'
import OSS from 'ali-oss'

export interface SignOptions {
  expiresSeconds: number
  /** 下载时显示的文件名 */
  filename?: string
}

export interface ObjectStore {
  /** 上传本地文件；同名覆盖（对象按内容命名，覆盖的是同样的内容） */
  put(key: string, path: string, contentType: string): Promise<void>
  /** 对象不存在时抛 ObjectNotFoundError */
  get(key: string): Promise<Readable>
  exists(key: string): Promise<boolean>
  /** 浏览器可直接访问的临时地址 */
  signedUrl(key: string, options: SignOptions): Promise<string>
  /** 从本桶的地址取出对象路径；不是本桶的地址返回 undefined。只解析，不联网 */
  keyFromUrl(url: string): string | undefined
}

export class ObjectNotFoundError extends Error {}

export interface OssOptions {
  bucket: string
  region: string
  /** 服务端读写用的地址，集群里填内网地址 */
  endpoint: string
  /** 签名地址用的公网地址 */
  publicEndpoint: string
  timeoutMs: number
  accessKeyId: () => string
  accessKeySecret: () => string
}

const isMissing = (error: unknown): boolean => {
  const e = error as { status?: number; code?: string }
  return e?.code === 'NoSuchKey' || e?.status === 404 && e.code !== 'NoSuchBucket'
}

export class OssObjectStore implements ObjectStore {
  private readonly options: OssOptions
  private readonly clients = new Map<string, OSS>()

  constructor(options: OssOptions) { this.options = options }

  async put(key: string, path: string, contentType: string): Promise<void> {
    await this.client(this.options.endpoint).put(key, path, { mime: contentType, timeout: this.options.timeoutMs })
  }

  async get(key: string): Promise<Readable> {
    try {
      const { stream } = await this.client(this.options.endpoint).getStream(key, { timeout: this.options.timeoutMs })
      return stream as Readable
    } catch (error) {
      if (isMissing(error)) throw new ObjectNotFoundError('OSS 里没有 ' + key, { cause: error })
      throw error
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client(this.options.endpoint).head(key, { timeout: this.options.timeoutMs })
      return true
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }

  async signedUrl(key: string, { expiresSeconds, filename }: SignOptions): Promise<string> {
    const queries = filename === undefined ? undefined
      : { 'response-content-disposition': "attachment; filename*=UTF-8''" + encodeRfc5987(filename) }
    return this.client(this.options.publicEndpoint).signatureUrlV4('GET', expiresSeconds, queries && { queries }, key)
  }

  keyFromUrl(url: string): string | undefined {
    if (!URL.canParse(url)) return undefined
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.hostname !== this.options.bucket + '.' + this.options.publicEndpoint) return undefined
    try { return decodeURIComponent(parsed.pathname.slice(1)) } catch { return undefined /* 百分号编码不合法 */ }
  }

  private client(endpoint: string): OSS {
    const cached = this.clients.get(endpoint)
    if (cached) return cached
    const accessKeyId = this.options.accessKeyId(), accessKeySecret = this.options.accessKeySecret()
    if (!accessKeyId || !accessKeySecret) throw new Error('OSS 访问密钥没有设置')
    const client = new OSS({
      bucket: this.options.bucket, region: this.options.region, endpoint: 'https://' + endpoint, accessKeyId, accessKeySecret,
      secure: true, authorizationV4: true, timeout: this.options.timeoutMs,
    })
    this.clients.set(endpoint, client)
    return client
  }
}

const encodeRfc5987 = (value: string): string =>
  encodeURIComponent(value).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
