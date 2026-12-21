/**
 * PostgreSQL 读写，不依赖 dsh 的运行时：两张表、追加写、按 seq 读。
 *
 * 防双写：每个写句柄有一个 writer 标记，打开写时写进 sessions.writer，后打开的生效；
 * 每批写入先锁住会话行，核对 writer 和 event_count，再插入。旧写者的写入会得到 WriterReplacedError。
 * 提交结果不明（COMMIT 发出后断线）：重试时 writer 还是自己、但 event_count 已经往前走了，
 * 说明上一次其实写成功了；核对内容一致后只补写剩下的部分。
 */
import pg from 'pg';
class StoreError extends Error {
}
/** 写入权已经被另一个写句柄拿走，或会话行已不存在 */
export class WriterReplacedError extends StoreError {
}
/** 新建时 id 已被占用 */
export class SessionExistsError extends StoreError {
}
/** 库里的数据和这个写句柄的认知对不上 */
export class StoreInconsistentError extends StoreError {
}
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const SESSION_COLUMNS = 'session_id, header, inherited_event_count, event_count, incarnation::text AS incarnation';
const toRow = (r) => ({
    id: r.session_id, header: r.header, inheritedEventCount: r.inherited_event_count, eventCount: r.event_count, incarnation: r.incarnation,
});
export class PgStore {
    pool;
    sessions;
    events;
    schema;
    constructor(options) {
        if (!IDENTIFIER.test(options.schema))
            throw new Error('session-postgres: schema 名不合法：' + options.schema);
        this.schema = options.schema;
        this.sessions = options.schema + '.sessions';
        this.events = options.schema + '.session_events';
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
        });
        // 空闲连接断开会在 pool 上抛 error 事件，没人接就会让整个进程退出
        this.pool.on('error', options.onIdleError);
    }
    /** 连上库并建表；多个容器同时启动时用 advisory lock 排队 */
    async init() {
        await this.transaction(async (client) => {
            await client.query("SELECT pg_advisory_xact_lock(hashtext('dsh-serve-session-postgres:' || $1))", [this.schema]);
            await client.query('CREATE SCHEMA IF NOT EXISTS ' + this.schema);
            await client.query(`CREATE TABLE IF NOT EXISTS ${this.sessions} (
        session_id            text PRIMARY KEY,
        workspace             text,
        header                text NOT NULL,
        format_version        integer NOT NULL,
        inherited_event_count integer NOT NULL DEFAULT 0,
        event_count           integer NOT NULL DEFAULT 0,
        writer                text,
        incarnation           uuid NOT NULL DEFAULT gen_random_uuid(),
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now()
      )`);
            await client.query(`CREATE INDEX IF NOT EXISTS sessions_workspace_idx ON ${this.sessions} (workspace, updated_at DESC)`);
            await client.query(`CREATE TABLE IF NOT EXISTS ${this.events} (
        session_id text NOT NULL REFERENCES ${this.sessions} (session_id) ON DELETE CASCADE,
        seq        integer NOT NULL,
        data       text NOT NULL,
        PRIMARY KEY (session_id, seq)
      )`);
        });
    }
    async get(id) {
        const { rows } = await this.pool.query(`SELECT ${SESSION_COLUMNS} FROM ${this.sessions} WHERE session_id = $1`, [id]);
        return rows[0] && toRow(rows[0]);
    }
    async list() {
        const { rows } = await this.pool.query(`SELECT ${SESSION_COLUMNS} FROM ${this.sessions}`);
        return rows.map(toRow);
    }
    /** 取得写入权（后来者生效），返回当前的会话行；不存在返回 undefined */
    async claim(id, writer) {
        const { rows } = await this.pool.query(`UPDATE ${this.sessions} SET writer = $2 WHERE session_id = $1 RETURNING ${SESSION_COLUMNS}`, [id, writer]);
        return rows[0] && toRow(rows[0]);
    }
    /** 读 [offset, offset+length) 的事件和当时的总条数，两者来自同一个快照；会话不存在返回 undefined */
    async read(id, offset, length) {
        const end = Math.min(Number.MAX_SAFE_INTEGER, offset + length);
        const { rows } = await this.pool.query(`SELECT s.event_count, e.seq, e.data FROM ${this.sessions} s
       LEFT JOIN ${this.events} e ON e.session_id = s.session_id AND e.seq >= $2::bigint AND e.seq < $3::bigint
       WHERE s.session_id = $1 ORDER BY e.seq`, [id, offset, end]);
        if (!rows[0])
            return undefined;
        const events = [];
        for (const row of rows)
            if (row.seq !== null && row.data !== null)
                events.push({ seq: row.seq, data: row.data });
        return { eventCount: rows[0].event_count, events };
    }
    /**
     * 从 cursor 起追加一批事件；create 非空表示会话行可能还没建。整批在一个事务里。
     * 同一个 writer 用同样的 cursor 重试是安全的。
     */
    async append(id, writer, cursor, events, create) {
        await this.transaction(async (client) => {
            if (create) {
                await client.query(`INSERT INTO ${this.sessions} (session_id, workspace, header, format_version, inherited_event_count, writer)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (session_id) DO NOTHING`, [id, create.workspace ?? null, create.header, create.formatVersion, create.inheritedEventCount, writer]);
            }
            const { rows } = await client.query(`SELECT event_count, writer FROM ${this.sessions} WHERE session_id = $1 FOR UPDATE`, [id]);
            const row = rows[0];
            if (!row)
                throw new WriterReplacedError('会话行不存在');
            if (row.writer !== writer) {
                if (create)
                    throw new SessionExistsError(id);
                throw new WriterReplacedError('写入权已被另一个写句柄取得');
            }
            const done = row.event_count - cursor;
            if (done < 0 || done > events.length) {
                throw new StoreInconsistentError(`会话 ${id}：库里有 ${row.event_count} 条，写句柄认为应从 ${cursor} 续写 ${events.length} 条`);
            }
            if (done > 0)
                await this.assertSame(client, id, cursor, events.slice(0, done));
            const rest = events.slice(done);
            if (rest.length === 0)
                return;
            await client.query(`INSERT INTO ${this.events} (session_id, seq, data)
         SELECT $1, $2::integer + (t.n - 1)::integer, t.data FROM unnest($3::text[]) WITH ORDINALITY AS t(data, n)`, [id, cursor + done, rest]);
            await client.query(`UPDATE ${this.sessions} SET event_count = $2, updated_at = now() WHERE session_id = $1`, [id, cursor + events.length]);
        });
    }
    async close() {
        await this.pool.end();
    }
    async assertSame(client, id, from, expected) {
        const { rows } = await client.query(`SELECT data FROM ${this.events} WHERE session_id = $1 AND seq >= $2 AND seq < $3 ORDER BY seq`, [id, from, from + expected.length]);
        if (rows.length !== expected.length || rows.some((r, i) => r.data !== expected[i])) {
            throw new StoreInconsistentError(`会话 ${id}：从第 ${from} 条起，库里已有的内容和要写的不一致`);
        }
    }
    async transaction(body) {
        const client = await this.pool.connect();
        let broken;
        // 借出的连接断开时也会抛 error 事件；查询本身会失败，这里只防止进程退出
        const onError = (error) => { broken = error; };
        client.on('error', onError);
        try {
            await client.query('BEGIN');
            const result = await body(client);
            await client.query('COMMIT');
            return result;
        }
        catch (error) {
            // 数据库明确报错或我们自己判定失败：回滚后连接还能用。其他错误（断线、客户端超时）连接状态不明，
            // 直接丢弃，服务端会自己回滚；再发 ROLLBACK 只会多等一次超时
            if (error instanceof pg.DatabaseError || error instanceof StoreError) {
                await client.query('ROLLBACK').catch((rollbackError) => { broken = rollbackError; });
            }
            else {
                broken = error instanceof Error ? error : new Error(String(error));
            }
            throw error;
        }
        finally {
            client.off('error', onError);
            // 有问题的连接直接丢掉，不还给池子
            client.release(broken);
        }
    }
}
