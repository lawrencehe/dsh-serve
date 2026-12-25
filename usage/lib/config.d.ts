/** 统计服务的配置：全部来自环境变量。前缀 DSH_SERVE_USAGE_；库地址和信任头沿用 dsh 容器那一组变量名。 */
export interface PgConfig {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
}
export interface BizRule {
    name: string;
    prefixes: string[];
}
export interface UsageConfig {
    host: string;
    port: number;
    /** 页面和接口的路径前缀，和登录代理里配的一致 */
    route: string;
    /** 登录代理的信任头，和 dsh 容器同一个值 */
    proxyKey: string;
    pg: PgConfig;
    /** 统计表放在哪个 schema */
    schema: string;
    /** 下面每个子目录是一个实例的日志目录，子目录名就是实例名 */
    logRoot: string;
    /** 用户标识以这些开头的不统计 */
    excludePrefixes: string[];
    /** 按工具名前缀归业务 */
    bizRules: BizRule[];
    intervalMinutes: number;
    /** 每次重算最近几天（含今天） */
    recalcDays: number;
    /** 提问时间和流水开始时间最多差多少秒算同一次 */
    pairSeconds: number;
    /** 某天配对率低于它，页面提示耗时和 token 不完整 */
    pairWarnRatio: number;
}
type Env = Record<string, string | undefined>;
export declare function parseBizRules(raw: string | undefined): BizRule[];
export declare function loadConfig(env: Env, { forJob }?: {
    forJob?: boolean;
}): UsageConfig;
export {};
