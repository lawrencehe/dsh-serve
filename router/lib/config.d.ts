/**
 * 路由组件的配置：全部来自环境变量，不读文件。前缀 DSH_SERVE_ROUTER_；库和 Bearer key 沿用 dsh 容器那一组变量名（同一个库、同一个 key）。
 */
export interface PgConfig {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
}
export interface RouterConfig {
    host: string;
    port: number;
    /** 和 client-api 同一个 Bearer key */
    apiKey: string;
    pg: PgConfig;
    /** 实例地址模板，{instance} 换成实例名，如 http://{instance}.dsh-headless.ns.svc.cluster.local:3080 */
    instanceUrl: string;
    /** 个别实例的固定地址，优先于模板（单实例阶段 dsh 还是 Deployment + 普通 Service 时用） */
    instanceUrls: Record<string, string>;
    /** 路由在内存里缓存多久；迁移用户时管理脚本至少要等这么久 */
    cacheSeconds: number;
    /** 所有 open 实例的剩余名额合计低于总容量的这个比例就告警 */
    alertRatio: number;
    /** 占用数只算最近多少天有请求的用户 */
    activeDays: number;
    /** 不活跃（超过 activeDays 没来）的用户回来时，是否重新分配到人数最少的实例；默认否，留在原实例 */
    reassignInactive: boolean;
    /** last_seen_at 每个用户最多多久写一次 */
    seenSeconds: number;
    /** 定时核对容量、刷新实例列表的间隔 */
    checkSeconds: number;
    /** 后台探库的间隔；/readyz 只读探测结果 */
    probeSeconds: number;
    /** 一次探库最多等多久，超过算不通 */
    probeTimeoutMs: number;
    /** 迁移中返回 503 时的 Retry-After */
    retryAfterSeconds: number;
    /** 连实例的建连超时（只管建连，不管回答多长） */
    connectTimeoutMs: number;
    /** Node http 服务端超时，见 docs/DSH-Serve.md「用户路由」 */
    requestTimeoutMs: number;
    headersTimeoutMs: number;
    keepAliveTimeoutMs: number;
    /** 收到 SIGTERM 后最多等在途请求多久 */
    shutdownSeconds: number;
    /** 新登记实例的默认容量 */
    defaultCapacity: number;
}
type Env = Record<string, string | undefined>;
export declare function parseInstanceUrls(raw: string | undefined): Record<string, string>;
/** 只读管理脚本（route.sh）用得到的部分时，不要求 Bearer key 和实例地址 */
export declare function loadConfig(env: Env, { forAdmin }?: {
    forAdmin?: boolean;
}): RouterConfig;
export {};
