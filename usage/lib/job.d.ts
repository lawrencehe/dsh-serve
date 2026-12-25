/** 一次统计：从会话库取提问，从各实例的流水取耗时、token、工具，配对后写进统计表。重复跑结果不变。 */
import type { UsageConfig } from './config.ts';
import type { RunResult, UsageStore } from './store.ts';
/** 不给起止日期时：第一次从最早的提问算起，以后重算最近 recalcDays 天 */
export declare function runJob(config: UsageConfig, store: UsageStore, range?: {
    from: string;
    to: string;
}, now?: number): Promise<RunResult | undefined>;
