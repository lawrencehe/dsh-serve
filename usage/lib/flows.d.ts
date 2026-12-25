import { type TurnFlow } from './logic.ts';
export interface DayTokens {
    in: number;
    cache: number;
    out: number;
    total: number;
}
export interface Flows {
    instances: string[];
    /** 会话号 → 回答流水，已去重 */
    turns: Map<string, TurnFlow[]>;
    /** 会话号#轮次 → 用过的工具名 */
    tools: Map<string, Set<string>>;
    /** 日期 → 全部模型请求的 token（含起标题等会话日志之外的，不含转交行）；那天没有流水就没有这个键 */
    tokens: Map<string, DayTokens>;
    warnings: string[];
}
/** from～to 是提问的日期；流水按结束时间分文件，所以多看后一天 */
export declare function readFlows(root: string, from: string, to: string, sessions: Set<string>): Promise<Flows>;
