/**
 * 会话索引和消息记录：每个用户一个 JSON 文件（{dataDir}/users/{userKey}.json），用到时才读进内存。不依赖 dsh。
 * 这是文件版，也是 PG 版（pg-store.ts）的基类：内存里的结构和查询两者相同，只是存取的地方不同。
 *
 * dsh 会话日志本身照常存在 DSH_HOME/sessions；这里只存 Dify 接口需要、而 dsh 日志里没有的东西
 * （会话归属的 user、会话名、网关注入的 inputs、每轮的 query / answer / 反馈），供会话列表和消息列表使用。
 *
 * 按用户分文件：不同用户的写入互不影响，以后多个 dsh 实例可以各自负责一部分用户。
 * 同一用户同一时间只能由一个实例处理——内存里有缓存，文件没有跨进程锁。
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Of, type AttachmentKind, type StoredFile } from './files.ts'
import type { AnswerEvent } from './protocol.ts'

export interface MessageRecord {
  id: string
  query: string
  /** 模型输出的原文（没迁移的插件拼的 <COMPONENT> 也在里面） */
  answer: string
  /** 按顺序的正文 / 组件事件。只在该轮有插件用 dsh-serve/component 直接发组件时才存，否则读出时从 answer 解析 */
  events?: AnswerEvent[]
  inputs: Record<string, unknown>
  /** 随这一问发来的附件 */
  files?: StoredFile[]
  created_at: number
  status: 'normal' | 'error'
  error: string | null
  feedback?: 'like' | 'dislike' | null
  feedbackContent?: string | null
}

export interface ConversationRecord {
  id: string
  user: string
  name: string
  inputs: Record<string, unknown>
  status: 'normal' | 'deleted'
  created_at: number
  updated_at: number
  messages: MessageRecord[]
}

export interface UserData {
  user: string
  conversations: Record<string, ConversationRecord>
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** 0.4.x 及以前：所有用户在同一个文件里 */
interface LegacyData {
  conversations: Record<string, ConversationRecord>
}

/**
 * 用户 id → 目录名 / 文件名。只含字母、数字、`_`、`-` 且不超过 64 位的原样使用（方便在工作台和盘上辨认）；
 * 其余的换掉特殊字符再加哈希：不会跳出目录，也不会两个用户撞到一起（原样使用的名字里不会有 `.`）。
 */
export function userKey(user: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(user)) return user
  const readable = user.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40)
  return readable + '.' + createHash('sha256').update(user).digest('hex').slice(0, 16)
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('会话文件读取失败：' + path, { cause: error })
  }
}

export class ConversationStore {
  protected readonly users = new Map<string, UserData>()
  protected readonly loading = new Map<string, Promise<void>>()
  protected readonly chains = new Map<string, Promise<void>>()
  readonly dir: string
  readonly legacyFile: string

  constructor(dir: string) {
    this.dir = dir
    this.legacyFile = join(dir, 'conversations.json')
  }

  fileOf(user: string): string {
    return join(this.dir, 'users', userKey(user) + '.json')
  }

  // ---- 上传文件的归属：{dataDir}/files/{userKey}/{id}.json，写入后不改

  async putFile(user: string, file: StoredFile): Promise<void> {
    const dir = join(this.dir, 'files', userKey(user))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, file.id + '.json'), JSON.stringify(file))
  }

  /** 按 id 取这个用户自己上传的文件；别人的、不存在的都返回 undefined */
  async getFile(user: string, id: string): Promise<StoredFile | undefined> {
    if (!UUID.test(id)) return undefined
    return readJsonFile<StoredFile>(join(this.dir, 'files', userKey(user), id + '.json'))
  }

  /** 按内容找这个用户自己上传的文件，同样内容传过多次时取最近一次 */
  async findFile(user: string, kind: AttachmentKind, sha256: string): Promise<StoredFile | undefined> {
    const dir = join(this.dir, 'files', userKey(user))
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error })
    const all = await Promise.all(names.map(name => readJsonFile<StoredFile>(join(dir, name))))
    return all.filter(f => f !== undefined).filter(f => f.kind === kind && sha256Of(f) === sha256).sort((a, b) => b.created_at - a.created_at)[0]
  }

  /**
   * 启动时调用：建目录；有旧的 conversations.json 就按用户拆开，全部写完再把它改名为 .migrated 留作备份。
   * 中途失败时旧文件原样保留，下次启动重来；已经拆过的会话以用户文件为准，不覆盖。返回拆出的会话数。
   */
  async init(): Promise<number> {
    await mkdir(join(this.dir, 'users'), { recursive: true })
    const legacy = await readJsonFile<LegacyData>(this.legacyFile)
    if (!legacy) return 0
    const all = Object.values(legacy.conversations)
    const owners = new Set(all.map(c => c.user))
    for (const user of owners) {
      await this.loadUser(user)
      const own = this.dataOf(user).conversations
      for (const c of all) if (c.user === user && !own[c.id]) own[c.id] = c
      await this.save(user)
    }
    await rename(this.legacyFile, this.legacyFile + '.migrated')
    return all.length
  }

  /** 把 user 的文件读进内存（已读过就直接返回）。下面按 user 取数据的方法都要先调用它 */
  async loadUser(user: string): Promise<void> {
    if (this.users.has(user)) return
    let pending = this.loading.get(user)
    if (!pending) {
      pending = (async () => {
        const path = this.fileOf(user)
        const data = await readJsonFile<UserData>(path)
        if (data && data.user !== user) throw new Error('会话文件不属于该用户：' + path)
        this.users.set(user, data ?? { user, conversations: {} })
      })().finally(() => { this.loading.delete(user) })
      this.loading.set(user, pending)
    }
    await pending
  }

  protected dataOf(user: string): UserData {
    const data = this.users.get(user)
    if (!data) throw new Error('用户的会话还没有加载')
    return data
  }

  /**
   * 同一用户串行落盘；返回这一次写入完成的 Promise。上一次写失败不影响这一次。
   * changed 是这次改动的会话：文件版总是写整个用户，PG 版只写这一条。
   */
  save(user: string, _changed?: ConversationRecord): Promise<void> {
    const snapshot = JSON.stringify(this.dataOf(user))
    const path = this.fileOf(user)
    const write = async (): Promise<void> => {
      const tmp = path + '.tmp'
      await writeFile(tmp, snapshot)
      await rename(tmp, path)
    }
    const next = (this.chains.get(user) ?? Promise.resolve()).then(write, write)
    this.chains.set(user, next)
    return next
  }

  /** 属于 user 且未删除的会话；不存在或不属于该用户时返回 undefined（调用方一律按「不存在」处理，不泄露存在性） */
  get(id: string, user: string): ConversationRecord | undefined {
    const c = this.users.get(user)?.conversations[id]
    return c && c.user === user && c.status !== 'deleted' ? c : undefined
  }

  put(c: ConversationRecord): void {
    this.dataOf(c.user).conversations[c.id] = c
  }

  /** 文件里的会话 id，第一次用到时读一遍；之后新建的都在内存里 */
  private filed: Promise<Set<string>> | undefined

  /** 这些 id 里有没有经本接口建的会话，不管是谁的、删没删。读不了就抛错，不当作「没有」 */
  async ownsAny(ids: string[]): Promise<boolean> {
    if (this.holdsAny(ids)) return true
    const filed = await (this.filed ??= this.readIds().catch((error: unknown) => { this.filed = undefined; throw error }))
    return ids.some(id => filed.has(id))
  }

  protected holdsAny(ids: string[]): boolean {
    return [...this.users.values()].some(data => ids.some(id => Object.hasOwn(data.conversations, id)))
  }

  private async readIds(): Promise<Set<string>> {
    const folder = join(this.dir, 'users')
    const all = await Promise.all((await readdir(folder)).filter(f => f.endsWith('.json')).map(f => readJsonFile<UserData>(join(folder, f))))
    return new Set(all.flatMap(data => Object.keys(data?.conversations ?? {})))
  }

  /** user 的会话，按更新时间倒序；lastId 之后的那一页 */
  list(user: string, limit: number, lastId?: string | null): { data: ConversationRecord[]; hasMore: boolean } {
    let all = Object.values(this.users.get(user)?.conversations ?? {})
      .filter(c => c.user === user && c.status !== 'deleted')
      .sort((a, b) => b.updated_at - a.updated_at)
    if (lastId) {
      const i = all.findIndex(c => c.id === lastId)
      if (i >= 0) all = all.slice(i + 1)
    }
    return { data: all.slice(0, limit), hasMore: all.length > limit }
  }

  /** 会话里的消息，正序；firstId 之前的最后 limit 条（Dify 的向前翻页语义） */
  messages(c: ConversationRecord, limit: number, firstId?: string | null): { data: MessageRecord[]; hasMore: boolean } {
    let msgs = c.messages
    if (firstId) {
      const i = msgs.findIndex(m => m.id === firstId)
      if (i >= 0) msgs = msgs.slice(0, i)
    }
    return { data: msgs.slice(-limit), hasMore: msgs.length > limit }
  }

  findMessage(messageId: string, user: string): { conversation: ConversationRecord; message: MessageRecord } | undefined {
    for (const c of Object.values(this.users.get(user)?.conversations ?? {})) {
      if (c.user !== user || c.status === 'deleted') continue
      const message = c.messages.find(x => x.id === messageId)
      if (message) return { conversation: c, message }
    }
    return undefined
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
  }
}
