/** 纯函数：切天、归业务、流水去重、提问和流水配对。不碰库和文件。 */
import type { BizRule } from './config.ts';
/** 毫秒 → UTC+8 的日期 YYYY-MM-DD */
export declare const dayOf: (t: number) => string;
/** UTC+8 的日期 → 当天 0 点的毫秒 */
export declare const dayStart: (day: string) => number;
export declare const addDays: (day: string, n: number) => string;
export declare const isDay: (s: unknown) => s is string;
/** 含首尾的日期列表 */
export declare function daysBetween(from: string, to: string): string[];
/** 会话索引里的时间有秒有毫秒，统一成毫秒 */
export declare const toMs: (v: number) => number;
export declare const isExcluded: (user: string, prefixes: string[]) => boolean;
/** 一次提问调用的工具 → 业务（可以多个，按规则的顺序，不重复） */
export declare const classify: (tools: string[], rules: BizRule[]) => string[];
export interface TurnFlow {
    sid: string;
    seq: number;
    turn: number | null;
    instance: string;
    t0: number;
    backfill: boolean;
    ms: number | null;
    steps: number | null;
    tools: number | null;
    toolErrors: number | null;
    in: number | null;
    cache: number | null;
    out: number | null;
    total: number | null;
}
/**
 * 用户迁到别的实例后，新实例会把整个会话从头补记一遍，所以同一个（会话号, 序号）可能出现在两个实例的流水里。
 * 只留一行：优先留当时实时记的，不留补记的。
 */
export declare function dedupeTurns(rows: TurnFlow[]): TurnFlow[];
/** 同一个会话里，提问和流水按时间最近的先配，各自只配一次。返回 提问 id → 流水 */
export declare function pairTurns(questions: {
    id: string;
    at: number;
}[], turns: TurnFlow[], maxMs: number): Map<string, TurnFlow>;
