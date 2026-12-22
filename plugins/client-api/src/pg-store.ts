/**
 * 会话索引的 PostgreSQL 版：每个会话一行。不依赖 dsh。
 *
 * 和 session-postgres（会话日志进 PG）用同一组环境变量，一起切换：
 * DSH_SERVE_SESSION_PG_HOST 设了就用 PG，没设就用文件。
 *
 * 每次请求先拿内存里已有的 (id, rev) 和库里比，取 rev 不同的行，所以用户换到别的容器、再换回来，也不会读到旧数据。
 * 不能只取「比上次看到的大」的：rev 是先分配、后提交，晚提交的小 rev 会被永远跳过。
 * 同一用户同一时间仍只能由一个容器处理：同一个会话两边同时改，后写的覆盖先写的。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { sha256Of, type AttachmentKind, type StoredFile } from './files.ts'
import { ConversationStore, type ConversationRecord, type UserData } from './store.ts'

export interface PgOptions {
  host: string
  port: number
  database: string
  user: string
  password: string
  /** 启动时把文件版索引里 PG 还没有的会话搬进来 */
  importFiles: boolean
}

/** 没设 DSH_SERVE_SESSION_PG_HOST 时返回 undefined */
export function pgFromEnv(env: Record<string, string | undefined>): PgOptions | undefined {
  if (!env.DSH_SERVE_SESSION_PG_HOST) return undefined
  return {
    host: env.DSH_SERVE_SESSION_PG_HOST,
    port: Number(env.DSH_SERVE_SESSION_PG_PORT || 5432),
    database: env.DSH_SERVE_SESSION_PG_DATABASE || 'dsh_serve',
    user: env.DSH_SERVE_SESSION_PG_USER || '',
    password: env.DSH_SERVE_SESSION_PG_PASSWORD || '',
    importFiles: env.DSH_SERVE_SESSION_PG_IMPORT === '1',
  }
}

const TABLE = 'client_api_conversations'
const FILES = 'client_api_files'
const REV = "nextval('client_api_rev')"

export class PgConversationStore extends ConversationStore {
  private readonly pool: pg.Pool
  private readonly options: PgOptions
  private readonly warn: (message: string) => void
  /** 每个会话在内存里的版本；和库里一样的行不用再解析 */
  private readonly revs = new Map<string, number>()
  /** 内存里改了但没写成功的会话，下次请求先补写 */
  private readonly dirty = new Map<string, Set<ConversationRecord>>()

  constructor(dir: string, options: PgOptions, warn: (message: string) => void) {
    super(dir)
    this.options = options
    this.warn = warn
    this.pool = new pg.Pool({
      host: options.host, port: options.port, database: options.database, user: options.user, password: options.password,
      max: 5, connectionTimeoutMillis: 5000, statement_timeout: 15000, query_timeout: 16000, keepAlive: true, allowExitOnIdle: true,
      application_name: 'dsh-client-api',
    })
    // 空闲连接断开会抛 error 事件，没人接就会让整个进程退出
    this.pool.on('error', (error) => { warn('client-api: 会话索引库的空闲连接断开：' + error.message) })
  }

  /** 建表，按需从文件导入；可以重复调用，失败了下次再来 */
  override async init(): Promise<number> {
    if (!this.options.password) throw new Error('环境变量 DSH_SERVE_SESSION_PG_PASSWORD 没有设置')
    // 多条语句在一次简单查询里，自动是一个事务；advisory lock 让同时启动的容器排队
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(hashtext('dsh-serve-client-api'));
      CREATE SEQUENCE IF NOT EXISTS client_api_rev;
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        id         text PRIMARY KEY,
        user_id    text NOT NULL,
        status     text NOT NULL,
        data       text NOT NULL,
        rev        bigint NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${TABLE}_user_rev_idx ON ${TABLE} (user_id, rev);
      CREATE TABLE IF NOT EXISTS ${FILES} (
        id         text PRIMARY KEY,
        user_id    text NOT NULL,
        kind       text NOT NULL,
        sha256     text NOT NULL,
        data       text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS ${FILES}_user_sha_idx ON ${FILES} (user_id, sha256)`)
    return this.options.importFiles ? this.importFiles() : 0
  }

  override async loadUser(user: string): Promise<void> {
    let pending = this.loading.get(user)
    if (!pending) {
      pending = this.refresh(user).finally(() => { this.loading.delete(user) })
      this.loading.set(user, pending)
    }
    await pending
  }

  override async save(user: string, changed?: ConversationRecord): Promise<void> {
    const targets = changed ? [changed] : Object.values(this.dataOf(user).conversations)
    for (const c of targets) await this.enqueue(c)
  }

  override async close(): Promise<void> {
    await super.close()
    await this.pool.end()
  }

  override async putFile(user: string, file: StoredFile): Promise<void> {
    await this.pool.query(`INSERT INTO ${FILES} (id, user_id, kind, sha256, data) VALUES ($1, $2, $3, $4, $5)`,
      [file.id, user, file.kind, sha256Of(file), JSON.stringify(file)])
  }

  override async getFile(user: string, id: string): Promise<StoredFile | undefined> {
    const { rows } = await this.pool.query<{ data: string }>(`SELECT data FROM ${FILES} WHERE id = $1 AND user_id = $2`, [id, user])
    return rows[0] && JSON.parse(rows[0].data) as StoredFile
  }

  override async findFile(user: string, kind: AttachmentKind, sha256: string): Promise<StoredFile | undefined> {
    const { rows } = await this.pool.query<{ data: string }>(
      `SELECT data FROM ${FILES} WHERE user_id = $1 AND sha256 = $2 AND kind = $3 ORDER BY created_at DESC LIMIT 1`, [user, sha256, kind])
    return rows[0] && JSON.parse(rows[0].data) as StoredFile
  }

  private async refresh(user: string): Promise<void> {
    for (const c of [...this.dirty.get(user) ?? []]) await this.enqueue(c)
    const data: UserData = this.users.get(user) ?? { user, conversations: {} }
    const known = new Map(Object.keys(data.conversations).flatMap((id) => {
      const rev = this.revs.get(id)
      return rev === undefined ? [] : [[id, rev] as const]
    }))
    const { rows } = await this.pool.query<{ id: string; data: string; rev: string }>(
      `SELECT t.id, t.data, t.rev FROM ${TABLE} t LEFT JOIN unnest($2::text[], $3::bigint[]) AS k(id, rev) ON k.id = t.id
       WHERE t.user_id = $1 AND t.rev IS DISTINCT FROM k.rev`, [user, [...known.keys()], [...known.values()]])
    for (const row of rows) {
      const rev = Number(row.rev)
      // 查询期间本进程写过、或正在写这个会话：内存里的更新，不能被查到的旧内容盖掉
      if (this.revs.get(row.id) !== known.get(row.id) || this.chains.has(row.id)) continue
      const fresh = JSON.parse(row.data) as ConversationRecord
      const held = data.conversations[row.id]
      // 就地更新：正在进行的一轮对话手里拿着同一个对象
      if (held) Object.assign(held, fresh)
      else data.conversations[row.id] = fresh
      this.revs.set(row.id, rev)
    }
    this.users.set(user, data)
  }

  /** 同一会话串行写；写的是轮到它时的最新内容 */
  private enqueue(c: ConversationRecord): Promise<void> {
    const write = async (): Promise<void> => {
      try {
        const { rows } = await this.pool.query<{ rev: string }>(
          `INSERT INTO ${TABLE} AS t (id, user_id, status, data, rev, created_at, updated_at)
           VALUES ($1, $2, $3, $4, ${REV}, to_timestamp($5), to_timestamp($6))
           ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data, rev = excluded.rev, updated_at = excluded.updated_at
           WHERE t.user_id = excluded.user_id RETURNING rev`,
          [c.id, c.user, c.status, JSON.stringify(c), c.created_at, c.updated_at])
        if (!rows[0]) throw new Error('会话不属于该用户：' + c.id)
        this.revs.set(c.id, Number(rows[0].rev))
        this.dirty.get(c.user)?.delete(c)
      } catch (error) {
        // 一句话都没有的新会话不补写，免得恢复后列表里多出空会话
        if (c.messages.length === 0) delete this.users.get(c.user)?.conversations[c.id]
        else {
          const pending = this.dirty.get(c.user) ?? new Set()
          this.dirty.set(c.user, pending.add(c))
        }
        throw error
      }
    }
    const next = (this.chains.get(c.id) ?? Promise.resolve()).then(write, write)
    this.chains.set(c.id, next)
    const done = (): void => { if (this.chains.get(c.id) === next) this.chains.delete(c.id) }
    next.then(done, done)
    return next
  }

  /** 把文件版索引搬进来：PG 里已有的会话不覆盖，文件不改不删，可以重复跑。返回新搬进来的会话数 */
  private async importFiles(): Promise<number> {
    // 更早的单文件格式先由文件版拆成每用户一个文件
    await new ConversationStore(this.dir).init()
    const folder = join(this.dir, 'users')
    let imported = 0
    for (const name of (await readdir(folder)).filter(f => f.endsWith('.json'))) {
      let all: ConversationRecord[]
      try {
        all = Object.values((JSON.parse(await readFile(join(folder, name), 'utf8')) as UserData).conversations)
      } catch (error) {
        this.warn('client-api: 会话索引文件读不了，没有导入：' + name + ' ' + String(error))
        continue
      }
      const result = await this.pool.query(
        `INSERT INTO ${TABLE} (id, user_id, status, data, rev, created_at, updated_at)
         SELECT id, user_id, status, data, ${REV}, to_timestamp(created_at), to_timestamp(updated_at)
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::float8[], $6::float8[]) AS t(id, user_id, status, data, created_at, updated_at)
         ON CONFLICT (id) DO NOTHING`,
        [all.map(c => c.id), all.map(c => c.user), all.map(c => c.status), all.map(c => JSON.stringify(c)), all.map(c => c.created_at), all.map(c => c.updated_at)])
      imported += result.rowCount ?? 0
    }
    return imported
  }
}
