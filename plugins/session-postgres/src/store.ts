/**
 * PostgreSQL 读写，不依赖 dsh 的运行时：两张表、追加写、按 seq 读。
 *
 * 防双写：每个写句柄有一个 writer 标记，打开写时写进 sessions.writer；每批写入先锁住会话行，
 * 核对 writer 和 event_count，再插入。旧写者的写入会得到 WriterReplacedError。
 * 租约：正在回答的会话 active_until 在将来，这期间别的实例打不开写（WriterBusyError）；空闲的（为空或已过期）谁打开归谁。
 * 实例名相同的总能接管：同名的新进程就是重启后的自己。
 * 提交结果不明（COMMIT 发出后断线）：重试时 writer 还是自己、但 event_count 已经往前走了，
 * 说明上一次其实写成功了；核对内容一致后只补写剩下的部分。
 */
import pg from 'pg'

export interface StoreOptions {
  host: string
  port: number
  database: string
  user: string
  /** 建立新连接时现取 */
  password: () => string | Promise<string>
  schema: string
  ssl: boolean
  poolMax: number
  connectTimeoutMs: number
  statementTimeoutMs: number
  /** 本实例的名字，写进 sessions.writer_instance */
  instance: string
  /** 正在回答的会话，每次写入后写入权再保留多久 */
  turnLeaseMs: number
  onIdleError: (error: Error) => void
}

export interface SessionRow {
  id: string
  header: string
  inheritedEventCount: number
  eventCount: number
  /** 会话行的创建标识，区分「删掉后用同一个 id 重建」 */
  incarnation: string
}

export interface StoredEvent { seq: number; data: string }

export interface NewSession { id: string; workspace: string | undefined; header: string; formatVersion: number; inheritedEventCount: number }

class StoreError extends Error {}
/** 写入权已经被另一个写句柄拿走，或会话行已不存在 */
export class WriterReplacedError extends StoreError {}
/** 会话正在另一个实例上回答，现在不能接管 */
export class WriterBusyError extends StoreError {}
/** 新建时 id 已被占用 */
export class SessionExistsError extends StoreError {}
/** 库里的数据和这个写句柄的认知对不上 */
export class StoreInconsistentError extends StoreError {}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/
const SESSION_COLUMNS = 'session_id, header, inherited_event_count, event_count, incarnation::text AS incarnation'

interface RawSessionRow { session_id: string; header: string; inherited_event_count: number; event_count: number; incarnation: string }
const toRow = (r: RawSessionRow): SessionRow => ({
  id: r.session_id, header: r.header, inheritedEventCount: r.inherited_event_count, eventCount: r.event_count, incarnation: r.incarnation,
})

export class PgStore {
  private readonly pool: pg.Pool
  private readonly sessions: string
  private readonly events: string
  private readonly schema: string
  private readonly instance: string
  private readonly turnLeaseMs: number

  constructor(options: StoreOptions) {
    if (!IDENTIFIER.test(options.schema)) throw new Error('session-postgres: schema 名不合法：' + options.schema)
    this.schema = options.schema
    this.instance = options.instance
    this.turnLeaseMs = options.turnLeaseMs
    this.sessions = options.schema + '.sessions'
    this.events = options.schema + '.session_events'
    this.pool = new pg.Pool({
      host: options.host,
      port: options.port,
      database: options.database,
      user: options.user,
      password: async () => options.password(),
      ssl: options.ssl,
      max: options.poolMax,
      connectionTimeoutMillis: options.connectTimeoutMs,
      statement_timeout: options.statementTimeoutMs,
      // 服务端没响应（网络断开但连接没关）时客户端自己也要放弃
      query_timeout: options.statementTimeoutMs + 1000,
      keepAlive: true,
      application_name: 'dsh-session-postgres',
    })
    // 空闲连接断开会在 pool 上抛 error 事件，没人接就会让整个进程退出
    this.pool.on('error', options.onIdleError)
  }

  /** 连上库并建表；多个容器同时启动时用 advisory lock 排队 */
  async init(): Promise<void> {
    await this.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('dsh-serve-session-postgres:' || $1))", [this.schema])
      await client.query('CREATE SCHEMA IF NOT EXISTS ' + this.schema)
      await client.query(`CREATE TABLE IF NOT EXISTS ${this.sessions} (
        session_id            text PRIMARY KEY,
        workspace             text,
        header                text NOT NULL,
        format_version        integer NOT NULL,
        inherited_event_count integer NOT NULL DEFAULT 0,
        event_count           integer NOT NULL DEFAULT 0,
        writer                text,
        writer_instance       text,
        active_until          timestamptz,
        incarnation           uuid NOT NULL DEFAULT gen_random_uuid(),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now()
      )`)
      // 旧版本建的表补列。先查再改：ALTER TABLE 就算什么都不用加，也要等到独占锁，会卡住别的实例的读写
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = $1::regclass AND attname IN ('writer_instance', 'active_until') AND NOT attisdropped`, [this.sessions])
      if (rows[0]?.n !== 2) {
        await client.query(`ALTER TABLE ${this.sessions} ADD COLUMN IF NOT EXISTS writer_instance text, ADD COLUMN IF NOT EXISTS active_until timestamptz`)
      }
      await client.query(`CREATE INDEX IF NOT EXISTS sessions_workspace_idx ON ${this.sessions} (workspace, updated_at DESC)`)
      await client.query(`CREATE TABLE IF NOT EXISTS ${this.events} (
        session_id text NOT NULL REFERENCES ${this.sessions} (session_id) ON DELETE CASCADE,
        seq        integer NOT NULL,
        data       text NOT NULL,
        PRIMARY KEY (session_id, seq)
      )`)
    })
  }

  async get(id: string): Promise<SessionRow | undefined> {
    const { rows } = await this.pool.query<RawSessionRow>(`SELECT ${SESSION_COLUMNS} FROM ${this.sessions} WHERE session_id = $1`, [id])
    return rows[0] && toRow(rows[0])
  }

  async list(): Promise<SessionRow[]> {
    const { rows } = await this.pool.query<RawSessionRow>(`SELECT ${SESSION_COLUMNS} FROM ${this.sessions}`)
    return rows.map(toRow)
  }

  /**
   * 取得写入权，返回当前的会话行；不存在返回 undefined，正在别的实例上回答抛 WriterBusyError。
   * 取得时会话算空闲：只是打开（比如在工作台里点开看）不挡别的实例，真正开始回答才用 renew 占住。
   */
  async claim(id: string, writer: string): Promise<SessionRow | undefined> {
    const { rows } = await this.pool.query<RawSessionRow>(
      `UPDATE ${this.sessions} SET writer = $2, writer_instance = $3, active_until = NULL
       WHERE session_id = $1 AND (active_until IS NULL OR active_until < now() OR writer_instance = $3) RETURNING ${SESSION_COLUMNS}`,
      [id, writer, this.instance])
    if (rows[0]) return toRow(rows[0])
    if (await this.get(id) === undefined) return undefined
    throw new WriterBusyError('会话正在另一个实例上回答')
  }

  /** 确认写入权还是自己的，同时占住 turnLeaseMs；已经不是了返回 false。查和占是同一条语句，中间不会被抢 */
  async renew(id: string, writer: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE ${this.sessions} SET active_until = ${this.leaseEnd('$3')} WHERE session_id = $1 AND writer = $2`, [id, writer, this.turnLeaseMs])
    return rowCount === 1
  }

  /** 不再占住；写入权仍是自己的，直到别人接管 */
  async release(id: string, writer: string): Promise<void> {
    await this.pool.query(`UPDATE ${this.sessions} SET active_until = NULL WHERE session_id = $1 AND writer = $2`, [id, writer])
  }

  /** 读 [offset, offset+length) 的事件和当时的总条数，两者来自同一个快照；会话不存在返回 undefined */
  async read(id: string, offset: number, length: number): Promise<{ eventCount: number; events: StoredEvent[] } | undefined> {
    const end = Math.min(Number.MAX_SAFE_INTEGER, offset + length)
    const { rows } = await this.pool.query<{ event_count: number; seq: number | null; data: string | null }>(
      `SELECT s.event_count, e.seq, e.data FROM ${this.sessions} s
       LEFT JOIN ${this.events} e ON e.session_id = s.session_id AND e.seq >= $2::bigint AND e.seq < $3::bigint
       WHERE s.session_id = $1 ORDER BY e.seq`, [id, offset, end])
    if (!rows[0]) return undefined
    const events: StoredEvent[] = []
    for (const row of rows) if (row.seq !== null && row.data !== null) events.push({ seq: row.seq, data: row.data })
    return { eventCount: rows[0].event_count, events }
  }

  /**
   * 从 cursor 起追加一批事件；create 非空表示会话行可能还没建。整批在一个事务里。
   * 同一个 writer 用同样的 cursor 重试是安全的。
   * answering：写完这一批后是否仍在回答中。是就续期，不是就在同一个事务里释放。
   */
  async append(id: string, writer: string, cursor: number, events: readonly string[], create?: NewSession, answering = false): Promise<void> {
    const lease = answering ? this.turnLeaseMs : null
    await this.transaction(async (client) => {
      if (create) {
        await client.query(
          `INSERT INTO ${this.sessions} (session_id, workspace, header, format_version, inherited_event_count, writer, writer_instance, active_until)
           VALUES ($1, $2, $3, $4, $5, $6, $7, ${this.leaseEnd('$8')}) ON CONFLICT (session_id) DO NOTHING`,
          [id, create.workspace ?? null, create.header, create.formatVersion, create.inheritedEventCount, writer, this.instance, lease])
      }
      const { rows } = await client.query<{ event_count: number; writer: string | null }>(
        `SELECT event_count, writer FROM ${this.sessions} WHERE session_id = $1 FOR UPDATE`, [id])
      const row = rows[0]
      if (!row) throw new WriterReplacedError('会话行不存在')
      if (row.writer !== writer) {
        if (create) throw new SessionExistsError(id)
        throw new WriterReplacedError('写入权已被另一个写句柄取得')
      }
      const done = row.event_count - cursor
      if (done < 0 || done > events.length) {
        throw new StoreInconsistentError(`会话 ${id}：库里有 ${row.event_count} 条，写句柄认为应从 ${cursor} 续写 ${events.length} 条`)
      }
      if (done > 0) await this.assertSame(client, id, cursor, events.slice(0, done))
      const rest = events.slice(done)
      if (rest.length === 0) return
      await client.query(
        `INSERT INTO ${this.events} (session_id, seq, data)
         SELECT $1, $2::integer + (t.n - 1)::integer, t.data FROM unnest($3::text[]) WITH ORDINALITY AS t(data, n)`,
        [id, cursor + done, rest])
      await client.query(
        `UPDATE ${this.sessions} SET event_count = $2, updated_at = now(), active_until = ${this.leaseEnd('$3')} WHERE session_id = $1`,
        [id, cursor + events.length, lease])
    })
  }

  async close(): Promise<void> {
    await this.pool.end()
  }

  /** 从现在起若干毫秒之后的时刻；参数为 null 时结果也是 null */
  private leaseEnd(param: string): string {
    return `now() + ${param}::float8 * interval '1 millisecond'`
  }

  private async assertSame(client: pg.PoolClient, id: string, from: number, expected: readonly string[]): Promise<void> {
    const { rows } = await client.query<{ data: string }>(
      `SELECT data FROM ${this.events} WHERE session_id = $1 AND seq >= $2 AND seq < $3 ORDER BY seq`, [id, from, from + expected.length])
    if (rows.length !== expected.length || rows.some((r, i) => r.data !== expected[i])) {
      throw new StoreInconsistentError(`会话 ${id}：从第 ${from} 条起，库里已有的内容和要写的不一致`)
    }
  }

  private async transaction<T>(body: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let broken: Error | undefined
    // 借出的连接断开时也会抛 error 事件；查询本身会失败，这里只防止进程退出
    const onError = (error: Error): void => { broken = error }
    client.on('error', onError)
    try {
      await client.query('BEGIN')
      const result = await body(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      // 数据库明确报错或我们自己判定失败：回滚后连接还能用。其他错误（断线、客户端超时）连接状态不明，
      // 直接丢弃，服务端会自己回滚；再发 ROLLBACK 只会多等一次超时
      if (error instanceof pg.DatabaseError || error instanceof StoreError) {
        await client.query('ROLLBACK').catch((rollbackError: Error) => { broken = rollbackError })
      } else {
        broken = error instanceof Error ? error : new Error(String(error))
      }
      throw error
    } finally {
      client.off('error', onError)
      // 有问题的连接直接丢掉，不还给池子
      client.release(broken)
    }
  }
}
