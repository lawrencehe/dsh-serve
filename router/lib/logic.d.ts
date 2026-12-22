import type { IncomingHttpHeaders } from 'node:http';
/** 和 client-api 一致的错误体 */
export declare const errorBody: (status: number, code: string, message: string) => {
    code: string;
    message: string;
    status: number;
};
/** Authorization: Bearer <key>，按常量时间比较 */
export declare function bearerMatches(header: string | undefined, expected: string): boolean;
export declare const MAX_USER_ID = 256;
/** 取 X-User-Id：没有返回空串；多个同名头、过长、带控制字符的都当作不合法 */
export declare function userIdOf(headers: IncomingHttpHeaders): {
    user: string;
} | {
    invalid: string;
};
/** 不带用户也能转的两个静态接口 */
export declare function isStaticPath(method: string | undefined, url: string | undefined): boolean;
export declare const isClientApiPath: (url: string | undefined) => boolean;
/** 实例名 → 地址：固定地址表优先，其次模板 */
export declare function instanceBase(instance: string, template: string, fixed: Record<string, string>): string | undefined;
/** 合法的实例名：K8S Pod 名的子集（小写字母、数字、-，字母数字开头结尾，≤63） */
export declare const INSTANCE_NAME: RegExp;
export type InstanceState = 'open' | 'closed' | 'draining';
export declare const INSTANCE_STATES: readonly InstanceState[];
export interface InstanceLoad {
    instance: string;
    state: InstanceState;
    capacity: number;
    /** 最近 activeDays 天有请求的用户数 */
    active: number;
    /** 登记在这个实例上的全部用户数 */
    total: number;
}
export interface CapacityStatus {
    /** 所有 open 实例的容量合计 */
    capacity: number;
    /** 所有 open 实例的活跃用户合计 */
    active: number;
    /** 剩余名额（每个实例单独算，超出的不抵别的实例的空位） */
    remaining: number;
    level: 'ok' | 'low' | 'full' | 'none';
}
/** 容量判断：剩余 < 总容量 × 比例为 low，剩余为 0 为 full，没有 open 实例为 none */
export declare function capacityStatus(loads: readonly InstanceLoad[], alertRatio: number): CapacityStatus;
export interface CachedRoute {
    instance: string;
    /** 缓存到什么时候算新鲜（毫秒时间戳） */
    freshUntil: number;
    /** 库里 last_seen_at 最近一次是什么时候（毫秒时间戳），决定要不要再写 */
    seenAt: number;
}
/**
 * 路由缓存：只放 active 的路由。过期的条目不删，库连不上时还拿来用（库恢复后照常以库为准）；
 * 所以库通着的时候要拿库里的改动来核对（reconcile），不然留下的可能是用户迁走之前的实例。
 * 条目数有上限，超出时丢最久没用的。
 */
export declare class RouteCache {
    private readonly map;
    private readonly ttlMs;
    private readonly maxEntries;
    constructor(ttlMs: number, maxEntries?: number);
    get(user: string, now: number): {
        route: CachedRoute;
        fresh: boolean;
    } | undefined;
    set(user: string, instance: string, seenAt: number, now: number): CachedRoute;
    /** 库里改过的路由：正在迁移的删掉，换了实例的换成新的；没缓存过的不管 */
    reconcile(routes: readonly {
        user: string;
        instance: string;
        state: 'active' | 'moving';
    }[], now: number): void;
    delete(user: string): void;
    get size(): number;
}
/** last_seen_at 要不要写：距库里的值超过 seenSeconds 才写 */
export declare const seenDue: (seenAt: number, now: number, seenSeconds: number) => boolean;
/** 不活跃：最近一次请求早于 activeDays 天前 */
export declare const isInactive: (seenAt: number, now: number, activeDays: number) => boolean;
/** rawHeaders 形式（[名, 值, 名, 值…]）去掉逐跳头；给了 upstreamHost 就把 Host 换成它，其余全部保留（含重复的头） */
export declare function forwardHeaders(raw: readonly string[], upstreamHost?: string): string[];
/** 日志里的路径：去掉查询串（里面有 user 等参数，日志里已经单独记了用户） */
export declare const logPath: (url: string | undefined) => string;
