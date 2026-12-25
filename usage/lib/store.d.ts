/**
 * 统计表（PG），放在单独的 schema 里，和会话库同库：
 *   usage_turn    每次提问一行，不存对话正文
 *   usage_user    每个用户一行；account_type / note 留给人工标记，统计任务不碰
 *   usage_daily   每天一行，看板的趋势直接读它
 *   usage_run     每次统计的结果，页面上显示最近一次
 * 源表 client_api_conversations 只读。
 */
import pg from 'pg';
import type { PgConfig } from './config.ts';
import type { DayTokens } from './flows.ts';
export interface Question {
    id: string;
    conversation: string;
    user: string;
    at: number;
    ok: boolean;
    feedback: string | null;
    channel: string | null;
    scene: string | null;
}
export interface TurnRow extends Question {
    instance: string | null;
    durationMs: number | null;
    steps: number | null;
    toolCalls: number | null;
    toolErrors: number | null;
    in: number | null;
    cache: number | null;
    out: number | null;
    total: number | null;
    /** null = 没配上流水，不知道；[] = 配上了但没用业务工具 */
    biz: string[] | null;
}
export interface RunResult {
    from: string;
    to: string;
    questions: number;
    paired: number;
    instances: string[];
    warnings: string[];
}
export declare class UsageStore {
    readonly pool: pg.Pool;
    private readonly s;
    constructor(config: PgConfig, schema: string, onIdleError?: (e: Error) => void);
    tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T>;
    init(): Promise<void>;
    /** 会话库里最早一次提问的日期；一次都没有返回 undefined */
    earliestDay(): Promise<string | undefined>;
    hasData(): Promise<boolean>;
    /** 这几天的提问，和这段时间有动静的会话号（算 token 用）。被用户删除的会话是软删除，照样算；不取正文 */
    questions(from: string, to: string, exclude: string[]): Promise<{
        questions: Question[];
        sessions: Set<string>;
    }>;
    /** 一次写完这几天：明细、用户、每日汇总在同一个事务里。拿不到锁（另一个在跑）返回 false */
    save(from: string, to: string, rows: TurnRow[], tokens: Map<string, DayTokens>, exclude: string[]): Promise<boolean>;
    recordRun(ok: boolean, detail: object): Promise<void>;
    /** 看板要的全部数据。活跃用户数不能跨天相加，区间内的都从明细去重算 */
    summary(from: string, to: string): Promise<Record<string, unknown>>;
    close(): Promise<void>;
}
