/**
 * 会话（聊天记录）存 PostgreSQL：替换 dsh 自带的 session-persistence-jsonl，提供同一个 ctx.sessionPersistence。
 * 服务一加载就提供，连库在后台做并自动重试；连不上时新建、打开会话明确报错，绝不退化成只存内存（见 gate.ts）。
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "dsh-serve-session-postgres";
export interface Config {
    host: string;
    port: number;
    database: string;
    user: string;
    /** 口令所在的环境变量名。名字要含 PASSWORD / SECRET / KEY / TOKEN，dsh 起 shell 等子进程时才会滤掉 */
    passwordEnv: string;
    schema: string;
    ssl: boolean;
    poolMax: number;
    connectTimeoutMs: number;
    statementTimeoutMs: number;
    /** 启动后这段时间内连不上库，操作先等着；超过后立刻报错（后台仍在重试） */
    startupGraceMs: number;
    /** 实时事件最多攒多久写一批，与 dsh 自带后端一致 */
    batchDelayMs: number;
    /** 本实例的名字，多实例时每个实例必须不同、重启后不变。留空读环境变量 DSH_SERVE_INSTANCE */
    instance?: string;
    /** 正在回答的会话，每次写入后写入权再保留多久；期间别的实例接管不了。回答结束就释放，这个时长只兜底进程崩溃 */
    turnLeaseMs: number;
    /** 填 JSONL 会话目录时，启动时把 PG 里还没有的会话搬进来 */
    importJsonlRoot?: string;
}
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): Promise<void>;
