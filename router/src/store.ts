/**
 * 路由表（PG）。和会话同一个库，表由路由组件启动时自动建：
 *   router_instances     实例名、状态（open / closed / draining）、容量
 *   router_user_routes   用户 → 实例，状态（active / moving），last_seen_at
 * 分配新用户：INSERT … SELECT 人数最少的 open 实例 … ON CONFLICT DO NOTHING，再读一次。
 * 两个路由副本同时遇到同一个新用户，主键保证只有一行，两边读回来的是同一个实例。
 */
import pg from 'pg'
import type { PgConfig } from './config.ts'
import { INSTANCE_NAME, INSTANCE_STATES, type InstanceLoad, type InstanceState } from './logic.ts'

export interface Route {
  user: string
  instance: string
  state: 'active' | 'moving'
  lastSeenAt: number
  assignedAt: number
}

interface RouteRow { user_id: string; instance: string; state: 'active' | 'moving'; last_seen_at: Date; assigned_at: Date }
const toRoute = (r: RouteRow): Route => ({ user: r.user_id, instance: r.instance, state: r.state, lastSeenAt: r.last_seen_at.getTime(), assignedAt: r.assigned_at.getTime() })

/** 每个 open 实例当前的活跃用户数，供挑人数最少的；$1 是活跃天数 */
const LEAST_LOADED = `
  SELECT i.instance FROM router_instances i
  LEFT JOIN (SELECT instance, count(*) AS n FROM router_user_routes
             WHERE last_seen_at > now() - make_interval(days => $1::int) GROUP BY instance) c USING (instance)
  WHERE i.state = 'open'
  ORDER BY coalesce(c.n, 0), i.instance
  LIMIT 1`

export class RouteStore {
  readonly pool: pg.Pool

  constructor(config: PgConfig, { applicationName = 'dsh-serve-router', max = 10, onIdleError }: { applicationName?: string; max?: number; onIdleError?: (e: Error) => void } = {}) {
    this.pool = new pg.Pool({
      host: config.host, port: config.port, database: config.database, user: config.user, password: config.password,
      max, connectionTimeoutMillis: 3000, statement_timeout: 5000, query_timeout: 6000, keepAlive: true, allowExitOnIdle: true,
      application_name: applicationName,
    })
    // 空闲连接断开会抛 error 事件，没人接就会让整个进程退出
    this.pool.on('error', (e) => onIdleError?.(e))
  }

  /** 建表；可以重复调用。advisory lock 让同时启动的副本排队 */
  async init(): Promise<void> {
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(hashtext('dsh-serve-router'));
      CREATE TABLE IF NOT EXISTS router_instances (
        instance   text PRIMARY KEY,
        state      text NOT NULL CHECK (state IN ('open', 'closed', 'draining')),
        capacity   int  NOT NULL CHECK (capacity > 0),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS router_user_routes (
        user_id      text PRIMARY KEY,
        instance     text NOT NULL,
        state        text NOT NULL CHECK (state IN ('active', 'moving')),
        last_seen_at timestamptz NOT NULL,
        assigned_at  timestamptz NOT NULL,
        updated_at   timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS router_user_routes_instance_seen_idx ON router_user_routes (instance, last_seen_at)`)
  }

  /**
   * 正在迁移的，以及上次以来改过的路由，供路由副本核对缓存。往前多看 60 秒：防止和正在提交的改动擦肩而过。
   * 返回的 now 是库的时钟，下次原样传回来；第一次不传，只返回正在迁移的。
   */
  async changedRoutes(since?: string): Promise<{ now: string; routes: { user: string; instance: string; state: Route['state'] }[] }> {
    const { rows } = await this.pool.query<{ now: string; user: string | null; instance: string; state: Route['state'] }>(`
      SELECT now()::text AS now, r.user_id AS "user", r.instance, r.state FROM (SELECT 1) one
      LEFT JOIN router_user_routes r ON r.state = 'moving' OR r.updated_at > $1::timestamptz - interval '60 seconds'`, [since ?? null])
    return { now: rows[0]!.now, routes: rows.flatMap((r) => r.user === null ? [] : [{ user: r.user, instance: r.instance, state: r.state }]) }
  }

  async ping(): Promise<void> { await this.pool.query('SELECT 1') }

  async close(): Promise<void> { await this.pool.end() }

  async lookup(user: string): Promise<Route | undefined> {
    const { rows } = await this.pool.query<RouteRow>('SELECT user_id, instance, state, last_seen_at, assigned_at FROM router_user_routes WHERE user_id = $1', [user])
    return rows[0] && toRoute(rows[0])
  }

  /**
   * 给新用户分配实例。返回 { route, created }：created 表示这一次插入的；别的副本抢先插入时 created 为 false、route 是那一行。
   * 没有 open 实例时 route 为 undefined。
   */
  async assign(user: string, activeDays: number): Promise<{ route: Route | undefined; created: boolean }> {
    const inserted = await this.pool.query(`
      INSERT INTO router_user_routes (user_id, instance, state, last_seen_at, assigned_at, updated_at)
      SELECT $2, instance, 'active', now(), now(), now() FROM (${LEAST_LOADED}) pick
      ON CONFLICT (user_id) DO NOTHING`, [activeDays, user])
    return { route: await this.lookup(user), created: (inserted.rowCount ?? 0) > 0 }
  }

  /** 不活跃用户回来时重新分配（只在配置打开时用）：只改仍是 active、仍在原实例、仍不活跃的那一行 */
  async reassignInactive(user: string, from: string, activeDays: number): Promise<Route | undefined> {
    await this.pool.query(`
      UPDATE router_user_routes r SET instance = pick.instance, assigned_at = now(), updated_at = now(), last_seen_at = now()
      FROM (${LEAST_LOADED}) pick
      WHERE r.user_id = $2 AND r.instance = $3 AND r.state = 'active' AND r.last_seen_at <= now() - make_interval(days => $1::int)`,
    [activeDays, user, from])
    return this.lookup(user)
  }

  /** 低频更新 last_seen_at：库里的值比 seenSeconds 还旧才写 */
  async touch(user: string, seenSeconds: number): Promise<void> {
    await this.pool.query(`UPDATE router_user_routes SET last_seen_at = now()
      WHERE user_id = $1 AND last_seen_at < now() - make_interval(secs => $2::double precision)`, [user, seenSeconds])
  }

  /** 各实例的状态、容量、活跃人数、登记人数；登记了用户但实例表里没有的实例也列出来（state 记为 closed、容量 0） */
  async loads(activeDays: number): Promise<InstanceLoad[]> {
    const { rows } = await this.pool.query<{ instance: string; state: InstanceState | null; capacity: number | null; active: string; total: string }>(`
      WITH c AS (
        SELECT instance, count(*) FILTER (WHERE last_seen_at > now() - make_interval(days => $1::int)) AS active, count(*) AS total
        FROM router_user_routes GROUP BY instance)
      SELECT coalesce(i.instance, c.instance) AS instance, i.state, i.capacity, coalesce(c.active, 0) AS active, coalesce(c.total, 0) AS total
      FROM router_instances i FULL JOIN c ON c.instance = i.instance
      ORDER BY 1`, [activeDays])
    return rows.map((r) => ({ instance: r.instance, state: r.state ?? 'closed', capacity: r.capacity ?? 0, active: Number(r.active), total: Number(r.total) }))
  }

  async instances(): Promise<{ instance: string; state: InstanceState }[]> {
    const { rows } = await this.pool.query<{ instance: string; state: InstanceState }>('SELECT instance, state FROM router_instances ORDER BY instance')
    return rows
  }

  // ---------- 管理操作（route.sh） ----------

  async addInstance(instance: string, capacity: number, state: InstanceState): Promise<boolean> {
    if (!INSTANCE_NAME.test(instance)) throw new Error('实例名不合法（小写字母、数字、-）：' + instance)
    if (!INSTANCE_STATES.includes(state)) throw new Error('状态只能是 ' + INSTANCE_STATES.join(' / '))
    const r = await this.pool.query('INSERT INTO router_instances (instance, state, capacity) VALUES ($1, $2, $3) ON CONFLICT (instance) DO NOTHING', [instance, state, capacity])
    return (r.rowCount ?? 0) > 0
  }

  async setState(instance: string, state: InstanceState): Promise<boolean> {
    if (!INSTANCE_STATES.includes(state)) throw new Error('状态只能是 ' + INSTANCE_STATES.join(' / '))
    const r = await this.pool.query('UPDATE router_instances SET state = $2, updated_at = now() WHERE instance = $1', [instance, state])
    return (r.rowCount ?? 0) > 0
  }

  async setCapacity(instance: string, capacity: number): Promise<boolean> {
    const r = await this.pool.query('UPDATE router_instances SET capacity = $2, updated_at = now() WHERE instance = $1', [instance, capacity])
    return (r.rowCount ?? 0) > 0
  }

  /** 删实例登记：上面还有用户时拒绝 */
  async removeInstance(instance: string): Promise<'removed' | 'missing' | 'has-users'> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const users = await client.query('SELECT 1 FROM router_user_routes WHERE instance = $1 LIMIT 1', [instance])
      if (users.rowCount) { await client.query('ROLLBACK'); return 'has-users' }
      const r = await client.query('DELETE FROM router_instances WHERE instance = $1', [instance])
      await client.query('COMMIT')
      return r.rowCount ? 'removed' : 'missing'
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
  }

  /**
   * 实例改名（比如单实例阶段的名字改成 StatefulSet 的 Pod 名）：实例登记和上面的用户一起换成新名字，状态、容量不变。
   * 两张表先加锁再改：改名期间正在分配的新用户要么排在前面（跟着一起改），要么排在后面（看到的已经是新名字），不会落在旧名字上。
   * 路由副本缓存里的旧名字最多再用一个缓存周期（库连不上时更久），所以改名前后路由组件的实例地址要新旧名字都认得。
   */
  async renameInstance(from: string, to: string): Promise<{ result: 'renamed'; users: number } | { result: 'missing' | 'exists' }> {
    if (!INSTANCE_NAME.test(to)) throw new Error('实例名不合法（小写字母、数字、-）：' + to)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('LOCK TABLE router_instances, router_user_routes IN SHARE ROW EXCLUSIVE MODE')
      const taken = await client.query('SELECT 1 FROM router_instances WHERE instance = $1 UNION ALL SELECT 1 FROM router_user_routes WHERE instance = $1 LIMIT 1', [to])
      if (taken.rowCount) { await client.query('ROLLBACK'); return { result: 'exists' } }
      const renamed = await client.query('UPDATE router_instances SET instance = $2, updated_at = now() WHERE instance = $1', [from, to])
      if (!renamed.rowCount) { await client.query('ROLLBACK'); return { result: 'missing' } }
      const users = await client.query('UPDATE router_user_routes SET instance = $2, updated_at = now() WHERE instance = $1', [from, to])
      await client.query('COMMIT')
      return { result: 'renamed', users: users.rowCount ?? 0 }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
  }

  /**
   * 迁移第一步：置为 moving。返回原来的路由，以及这次迁移的标记（置 moving 的时刻）。
   * 后面几步都凭标记：被 cancel-move 撤销、或者又被另一个 move 接手之后，这一次就不能再改路由。
   */
  async beginMove(user: string): Promise<{ route: Route; token: string } | undefined> {
    const { rows } = await this.pool.query<RouteRow & { token: string }>(`UPDATE router_user_routes SET state = 'moving', updated_at = now()
      WHERE user_id = $1 RETURNING user_id, instance, state, last_seen_at, assigned_at, updated_at::text AS token`, [user])
    return rows[0] && { route: toRoute(rows[0]), token: rows[0].token }
  }

  /** 这次迁移还在不在 */
  async moveActive(user: string, token: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("SELECT 1 FROM router_user_routes WHERE user_id = $1 AND state = 'moving' AND updated_at = $2::timestamptz", [user, token])
    return (rowCount ?? 0) > 0
  }

  /** 迁移最后一步：改实例、置回 active。返回 false 表示这次迁移已经不在了，什么都没改 */
  async finishMove(user: string, from: string, to: string, token: string): Promise<boolean> {
    const r = await this.pool.query(`UPDATE router_user_routes SET instance = $3, state = 'active', assigned_at = now(), updated_at = now()
      WHERE user_id = $1 AND instance = $2 AND state = 'moving' AND updated_at = $4::timestamptz`, [user, from, to, token])
    return (r.rowCount ?? 0) > 0
  }

  /** 撤销迁移：置回 active，实例不变。给了 token 就只撤销那一次。返回 false 表示没有可撤销的 */
  async cancelMove(user: string, token?: string): Promise<boolean> {
    const r = await this.pool.query(`UPDATE router_user_routes SET state = 'active', updated_at = now()
      WHERE user_id = $1 AND state = 'moving' AND ($2::timestamptz IS NULL OR updated_at = $2::timestamptz)`, [user, token ?? null])
    return (r.rowCount ?? 0) > 0
  }

  /** 正在迁移的用户和已持续的秒数，最久的在前 */
  async movingUsers(): Promise<{ user: string; instance: string; seconds: number }[]> {
    const { rows } = await this.pool.query<{ user: string; instance: string; seconds: number }>(`
      SELECT user_id AS "user", instance, floor(extract(epoch FROM now() - updated_at))::int AS seconds
      FROM router_user_routes WHERE state = 'moving' ORDER BY updated_at, user_id`)
    return rows
  }

  /** 首次上线前回填：client_api_conversations 里已有的用户全部登记到 instance，已有路由的不动。返回新登记的人数 */
  async backfill(instance: string): Promise<{ added: number; skipped: number }> {
    const exists = await this.pool.query("SELECT to_regclass('client_api_conversations') IS NOT NULL AS ok")
    if (!exists.rows[0]?.ok) throw new Error('库里没有 client_api_conversations 表：client-api 还没有用 PG 存会话索引，或者连错了库')
    const r = await this.pool.query(`
      INSERT INTO router_user_routes (user_id, instance, state, last_seen_at, assigned_at, updated_at)
      SELECT user_id, $1, 'active', max(updated_at), now(), now() FROM client_api_conversations GROUP BY user_id
      ON CONFLICT (user_id) DO NOTHING`, [instance])
    const all = await this.pool.query('SELECT count(DISTINCT user_id)::int AS n FROM client_api_conversations')
    const added = r.rowCount ?? 0
    return { added, skipped: Number(all.rows[0]?.n ?? 0) - added }
  }
}
