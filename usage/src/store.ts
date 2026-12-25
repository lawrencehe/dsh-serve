/**
 * 统计表（PG），放在单独的 schema 里，和会话库同库：
 *   usage_turn    每次提问一行，不存对话正文
 *   usage_user    每个用户一行；account_type / note 留给人工标记，统计任务不碰
 *   usage_daily   每天一行，看板的趋势直接读它
 *   usage_run     每次统计的结果，页面上显示最近一次
 * 源表 client_api_conversations 只读。
 */
import pg from 'pg'
import type { PgConfig } from './config.ts'
import type { DayTokens } from './flows.ts'
import { addDays, dayOf, dayStart, isExcluded, toMs } from './logic.ts'

export interface Question { id: string; conversation: string; user: string; at: number; ok: boolean; feedback: string | null; channel: string | null; scene: string | null }
export interface TurnRow extends Question {
  instance: string | null; durationMs: number | null; steps: number | null; toolCalls: number | null; toolErrors: number | null
  in: number | null; cache: number | null; out: number | null; total: number | null
  /** null = 没配上流水，不知道；[] = 配上了但没用业务工具 */
  biz: string[] | null
}
export interface RunResult { from: string; to: string; questions: number; paired: number; instances: string[]; warnings: string[] }

const MS = (expr: string): string => `(CASE WHEN ${expr} > 1e11 THEN ${expr} ELSE ${expr} * 1000 END)`

export class UsageStore {
  readonly pool: pg.Pool
  private readonly s: string

  constructor(config: PgConfig, schema: string, onIdleError?: (e: Error) => void) {
    this.s = schema
    this.pool = new pg.Pool({ ...config, max: 5, connectionTimeoutMillis: 5000, statement_timeout: 60000, query_timeout: 65000, keepAlive: true, application_name: 'dsh-serve-usage' })
    this.pool.on('error', (e) => onIdleError?.(e))
  }

  async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect()
    let broken: Error | undefined
    try {
      await c.query('BEGIN')
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK').catch((x: Error) => { broken = x })
      throw e
    } finally { c.release(broken) }
  }

  async init(): Promise<void> {
    const s = this.s
    await this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('dsh-serve-usage-init'))")
      // 先查再建：账号没有建 schema 的权限时，由管理员建好并授权即可，IF NOT EXISTS 在没权限时照样报错
      const { rows } = await c.query<{ ok: boolean }>('SELECT to_regnamespace($1) IS NOT NULL AS ok', [s])
      if (!rows[0]?.ok) await c.query('CREATE SCHEMA ' + s)
      await c.query(`
        CREATE TABLE IF NOT EXISTS ${s}.usage_turn (
          message_id      text PRIMARY KEY,
          conversation_id text NOT NULL,
          user_id         text NOT NULL,
          asked_at        timestamptz NOT NULL,
          day             date NOT NULL,
          channel         text,
          scene           text,
          ok              boolean NOT NULL,
          feedback        text,
          instance        text,
          duration_ms     integer,
          steps           integer,
          tool_calls      integer,
          tool_errors     integer,
          tokens_in       bigint,
          tokens_cache    bigint,
          tokens_out      bigint,
          tokens_total    bigint,
          biz             text[]
        );
        CREATE INDEX IF NOT EXISTS usage_turn_day_idx ON ${s}.usage_turn (day, user_id);
        CREATE INDEX IF NOT EXISTS usage_turn_user_idx ON ${s}.usage_turn (user_id, asked_at);
        CREATE TABLE IF NOT EXISTS ${s}.usage_user (
          user_id        text PRIMARY KEY,
          first_asked_at timestamptz NOT NULL,
          last_asked_at  timestamptz NOT NULL,
          account_type   text,
          note           text
        );
        CREATE TABLE IF NOT EXISTS ${s}.usage_daily (
          day           date PRIMARY KEY,
          active_users  integer NOT NULL,
          active_7d     integer NOT NULL,
          active_30d    integer NOT NULL,
          new_users     integer NOT NULL,
          conversations integer NOT NULL,
          questions     integer NOT NULL,
          failed        integer NOT NULL,
          paired        integer NOT NULL,
          duration_p50  integer,
          duration_p95  integer,
          tokens_in     bigint,
          tokens_cache  bigint,
          tokens_out    bigint,
          tokens_total  bigint,
          updated_at    timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS ${s}.usage_run (
          id          bigserial PRIMARY KEY,
          finished_at timestamptz NOT NULL DEFAULT now(),
          ok          boolean NOT NULL,
          detail      jsonb NOT NULL
        )`)
    })
  }

  /** 会话库里最早一次提问的日期；一次都没有返回 undefined */
  async earliestDay(): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ t: string | null }>(`
      SELECT min(${MS("(m->>'created_at')::numeric")})::text AS t
      FROM client_api_conversations c CROSS JOIN LATERAL jsonb_array_elements(c.data::jsonb->'messages') m`)
    const t = rows[0]?.t
    return t ? dayOf(Number(t)) : undefined
  }

  async hasData(): Promise<boolean> {
    const { rows } = await this.pool.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${this.s}.usage_run WHERE ok) AS ok`)
    return rows[0]?.ok ?? false
  }

  /** 这几天的提问，和这段时间有动静的会话号（算 token 用）。被用户删除的会话是软删除，照样算；不取正文 */
  async questions(from: string, to: string, exclude: string[]): Promise<{ questions: Question[]; sessions: Set<string> }> {
    const start = dayStart(from), end = dayStart(addDays(to, 1))
    const { rows } = await this.pool.query<{ conversation: string; user: string; id: string | null; at: string | null; status: string | null; feedback: string | null; channel: string | null; scene: string | null }>(`
      SELECT c.id AS conversation, c.user_id AS "user", m->>'id' AS id, m->>'created_at' AS at, m->>'status' AS status, m->>'feedback' AS feedback,
             m->'inputs'->>'channel' AS channel, m->'inputs'->>'scene' AS scene
      FROM client_api_conversations c LEFT JOIN LATERAL jsonb_array_elements(c.data::jsonb->'messages') m ON true
      WHERE c.updated_at >= $1`, [new Date(start)])
    const questions: Question[] = [], sessions = new Set<string>()
    for (const r of rows) {
      if (isExcluded(r.user, exclude)) continue
      sessions.add(r.conversation)
      if (!r.id || !r.at) continue
      const at = toMs(Number(r.at))
      if (at >= start && at < end) questions.push({ id: r.id, conversation: r.conversation, user: r.user, at, ok: r.status !== 'error', feedback: r.feedback, channel: r.channel, scene: r.scene })
    }
    return { questions, sessions }
  }

  /** 一次写完这几天：明细、用户、每日汇总在同一个事务里。拿不到锁（另一个在跑）返回 false */
  async save(from: string, to: string, rows: TurnRow[], tokens: Map<string, DayTokens>, exclude: string[]): Promise<boolean> {
    const s = this.s
    return this.tx(async (c) => {
      const lock = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('dsh-serve-usage-job')) AS ok")
      if (!lock.rows[0]?.ok) return false
      // 源里已经没有的提问去掉；排除名单改了，以前统计进来的也去掉
      await c.query(`DELETE FROM ${s}.usage_turn WHERE day BETWEEN $1::date AND $2::date AND NOT (message_id = ANY($3::text[]))`, [from, to, rows.map((r) => r.id)])
      if (exclude.length) await c.query(`DELETE FROM ${s}.usage_turn t WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) p WHERE starts_with(t.user_id, p))`, [exclude])
      for (let i = 0; i < rows.length; i += 1000) {
        const part = rows.slice(i, i + 1000).map((r) => ({
          message_id: r.id, conversation_id: r.conversation, user_id: r.user, asked_at: new Date(r.at).toISOString(), day: dayOf(r.at), channel: r.channel, scene: r.scene, ok: r.ok, feedback: r.feedback,
          instance: r.instance, duration_ms: r.durationMs, steps: r.steps, tool_calls: r.toolCalls, tool_errors: r.toolErrors, tokens_in: r.in, tokens_cache: r.cache, tokens_out: r.out, tokens_total: r.total, biz: r.biz }))
        // 流水可能已按保留期清掉：这次没配上的，留着上次配上的值
        const keep = ['instance', 'duration_ms', 'steps', 'tool_calls', 'tool_errors', 'tokens_in', 'tokens_cache', 'tokens_out', 'tokens_total', 'biz']
        await c.query(`
          INSERT INTO ${s}.usage_turn SELECT * FROM jsonb_populate_recordset(NULL::${s}.usage_turn, $1::jsonb)
          ON CONFLICT (message_id) DO UPDATE SET conversation_id = excluded.conversation_id, user_id = excluded.user_id, asked_at = excluded.asked_at, day = excluded.day,
            channel = excluded.channel, scene = excluded.scene, ok = excluded.ok, feedback = excluded.feedback,
            ${keep.map((k) => `${k} = CASE WHEN excluded.instance IS NULL THEN usage_turn.${k} ELSE excluded.${k} END`).join(', ')}`, [JSON.stringify(part)])
      }
      await c.query(`
        INSERT INTO ${s}.usage_user (user_id, first_asked_at, last_asked_at) SELECT user_id, min(asked_at), max(asked_at) FROM ${s}.usage_turn GROUP BY user_id
        ON CONFLICT (user_id) DO UPDATE SET first_asked_at = excluded.first_asked_at, last_asked_at = excluded.last_asked_at`)
      await c.query(`DELETE FROM ${s}.usage_user u WHERE account_type IS NULL AND note IS NULL AND NOT EXISTS (SELECT 1 FROM ${s}.usage_turn t WHERE t.user_id = u.user_id)`)
      // 近 7 日、近 30 日活跃会受前面日子影响，所以从 from 一直重算到最后一天
      const tok = [...tokens].map(([day, t]) => ({ day, ...t }))
      await c.query(`
        INSERT INTO ${s}.usage_daily (day, active_users, active_7d, active_30d, new_users, conversations, questions, failed, paired, duration_p50, duration_p95, tokens_in, tokens_cache, tokens_out, tokens_total)
        SELECT d.day, coalesce(a.users, 0),
          (SELECT count(DISTINCT user_id) FROM ${s}.usage_turn WHERE day > d.day - 7 AND day <= d.day),
          (SELECT count(DISTINCT user_id) FROM ${s}.usage_turn WHERE day > d.day - 30 AND day <= d.day),
          (SELECT count(*) FROM ${s}.usage_user WHERE (first_asked_at AT TIME ZONE 'Asia/Shanghai')::date = d.day AND EXISTS (SELECT 1 FROM ${s}.usage_turn t WHERE t.user_id = usage_user.user_id)),
          coalesce(a.convs, 0), coalesce(a.questions, 0), coalesce(a.failed, 0), coalesce(a.paired, 0), a.p50, a.p95, k."in", k.cache, k.out, k.total
        FROM (SELECT generate_series($1::date, greatest($2::date, (SELECT max(day) FROM ${s}.usage_daily)), interval '1 day')::date AS day) d
        LEFT JOIN (SELECT day, count(DISTINCT user_id) AS users, count(DISTINCT conversation_id) AS convs, count(*) AS questions, count(*) FILTER (WHERE NOT ok) AS failed, count(instance) AS paired,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE ok) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE ok) AS p95
          FROM ${s}.usage_turn WHERE day >= $1::date GROUP BY day) a USING (day)
        LEFT JOIN jsonb_to_recordset($3::jsonb) AS k(day date, "in" bigint, cache bigint, out bigint, total bigint) USING (day)
        ON CONFLICT (day) DO UPDATE SET active_users = excluded.active_users, active_7d = excluded.active_7d, active_30d = excluded.active_30d, new_users = excluded.new_users,
          conversations = excluded.conversations, questions = excluded.questions, failed = excluded.failed, paired = excluded.paired, duration_p50 = excluded.duration_p50, duration_p95 = excluded.duration_p95,
          tokens_in = coalesce(excluded.tokens_in, usage_daily.tokens_in), tokens_cache = coalesce(excluded.tokens_cache, usage_daily.tokens_cache),
          tokens_out = coalesce(excluded.tokens_out, usage_daily.tokens_out), tokens_total = coalesce(excluded.tokens_total, usage_daily.tokens_total), updated_at = now()`, [from, to, JSON.stringify(tok)])
      return true
    })
  }

  async recordRun(ok: boolean, detail: object): Promise<void> {
    await this.pool.query(`INSERT INTO ${this.s}.usage_run (ok, detail) VALUES ($1, $2)`, [ok, JSON.stringify(detail)])
    await this.pool.query(`DELETE FROM ${this.s}.usage_run WHERE finished_at < now() - interval '90 days'`)
  }

  /** 看板要的全部数据。活跃用户数不能跨天相加，区间内的都从明细去重算 */
  async summary(from: string, to: string): Promise<Record<string, unknown>> {
    const s = this.s, q = async (sql: string, args: unknown[] = [from, to]): Promise<Record<string, unknown>[]> => (await this.pool.query(sql, args)).rows
    const [total, daily, biz, users, runs] = await Promise.all([
      q(`SELECT count(DISTINCT user_id)::int AS "activeUsers", count(DISTINCT conversation_id)::int AS conversations, count(*)::int AS questions, count(*) FILTER (WHERE NOT ok)::int AS failed, count(instance)::int AS paired,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE ok))::int AS "durationP50", round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE ok))::int AS "durationP95",
           (SELECT count(*)::int FROM ${s}.usage_user u WHERE (u.first_asked_at AT TIME ZONE 'Asia/Shanghai')::date BETWEEN $1::date AND $2::date AND EXISTS (SELECT 1 FROM ${s}.usage_turn t WHERE t.user_id = u.user_id)) AS "newUsers",
           (SELECT count(DISTINCT user_id)::int FROM ${s}.usage_turn WHERE day = $2::date) AS dau,
           (SELECT count(DISTINCT user_id)::int FROM ${s}.usage_turn WHERE day > $2::date - 7 AND day <= $2::date) AS wau,
           (SELECT count(DISTINCT user_id)::int FROM ${s}.usage_turn WHERE day > $2::date - 30 AND day <= $2::date) AS mau,
           (SELECT sum(tokens_total)::float8 FROM ${s}.usage_daily WHERE day BETWEEN $1::date AND $2::date) AS tokens
         FROM ${s}.usage_turn WHERE day BETWEEN $1::date AND $2::date`),
      q(`SELECT day::text, active_users AS "activeUsers", active_7d AS "active7d", active_30d AS "active30d", new_users AS "newUsers", conversations, questions, failed, paired,
           duration_p50 AS "durationP50", duration_p95 AS "durationP95", tokens_in::float8 AS "tokensIn", tokens_cache::float8 AS "tokensCache", tokens_out::float8 AS "tokensOut", tokens_total::float8 AS "tokensTotal"
         FROM ${s}.usage_daily WHERE day BETWEEN $1::date AND $2::date ORDER BY day`),
      q(`SELECT name, count(*)::int AS questions, count(DISTINCT user_id)::int AS users FROM (
           SELECT user_id, unnest(CASE WHEN biz IS NULL THEN ARRAY['']::text[] WHEN cardinality(biz) = 0 THEN ARRAY['*']::text[] ELSE biz END) AS name
           FROM ${s}.usage_turn WHERE day BETWEEN $1::date AND $2::date) x GROUP BY name ORDER BY questions DESC, name`),
      q(`SELECT t.user_id AS "user", u.account_type AS "accountType", count(*)::int AS questions, count(DISTINCT conversation_id)::int AS conversations, count(DISTINCT day)::int AS days, count(*) FILTER (WHERE NOT ok)::int AS failed,
           sum(tokens_total)::float8 AS tokens, max(asked_at) AS "lastAskedAt", u.first_asked_at AS "firstAskedAt"
         FROM ${s}.usage_turn t JOIN ${s}.usage_user u USING (user_id) WHERE day BETWEEN $1::date AND $2::date GROUP BY 1, 2, u.first_asked_at ORDER BY questions DESC, "user" LIMIT 200`),
      q(`(SELECT ok, finished_at AS "finishedAt", detail FROM ${s}.usage_run ORDER BY id DESC LIMIT 1) UNION ALL (SELECT ok, finished_at, NULL FROM ${s}.usage_run WHERE ok ORDER BY id DESC LIMIT 1)`, []),
    ])
    return { from, to, total: total[0], daily, biz, users, lastRun: runs[0] ?? null, lastOkAt: runs.filter((r) => r.ok).at(-1)?.finishedAt ?? null }
  }

  async close(): Promise<void> { await this.pool.end() }
}
