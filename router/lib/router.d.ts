/**
 * 用户路由：校验 Bearer key → 读 X-User-Id → 查路由（缓存 → 库，没有就分配）→ 把请求原样转给该用户所在的 dsh 实例。
 * 只看请求头，不解析请求体；请求体和响应都按流转发，SSE 不缓冲。设计见 docs/DSH-Serve.md「用户路由」。
 */
import http from 'node:http';
import type { RouterConfig } from './config.ts';
import type { RouteStore } from './store.ts';
export type Log = (fields: Record<string, unknown>) => void;
/** 每行一个 JSON，写标准输出 */
export declare const jsonLog: Log;
export declare class Router {
    readonly server: http.Server;
    private readonly cache;
    private readonly agent;
    private readonly agentTls;
    private initialized;
    private shuttingDown;
    private inflight;
    private lastLevel;
    private lastAlertAt;
    /** 无用户的静态接口转给谁：实例列表的缓存，库连不上时用上一次的 */
    private instances;
    private rotate;
    private timers;
    /** 后台探库的结果：undefined 还没探过；/readyz 和取路由都只读它，不在请求里同步等库 */
    private dbOk;
    private probing;
    /** 上次核对缓存时库的时钟 */
    private syncedAt;
    private syncing;
    private readonly config;
    private readonly store;
    private readonly log;
    constructor(config: RouterConfig, store: RouteStore, log?: Log);
    listen(): Promise<number>;
    /** 建表；库没起来就每 2 秒重试，期间新用户返回 503、/readyz 不就绪 */
    private initLoop;
    /**
     * 探库：SELECT 1，超过 probeTimeoutMs 就算不通。库「黑洞」（连得上但不回包、或建连一直挂着）时，
     * 不能让 /readyz 跟着等（就绪探针默认 1 秒超时，会把所有副本一起摘掉）。上一次还没结束就跳过这一轮。
     */
    private probeDb;
    /**
     * 用库里的改动核对缓存。过期的条目要留到库断的时候用，可是用户迁走以后不一定再发请求，
     * 不核对的话，库一断就会把他转回旧实例。失败不要紧，下次从上次成功的时刻接着看。
     */
    private syncCache;
    private setDb;
    private periodic;
    /** 容量告警：low 预警、full 升级；同一级别每分钟最多一条 */
    private checkCapacity;
    /** 关闭：不再接新连接、/readyz 返回 503，等在途请求结束（最多 shutdownSeconds） */
    shutdown(): Promise<void>;
    private send;
    private handle;
    /** 只读后台探库的结果，立即返回 */
    private ready;
    /** 用户 → 实例名。只有 active 的路由进缓存；库连不上时用缓存里过期的条目 */
    private resolve;
    /** last_seen_at 低频更新，失败不影响请求 */
    private maybeTouch;
    /** 静态接口：按顺序轮流试各个实例，连不上就换下一个（只用于没有请求体的 GET / HEAD） */
    private forwardAny;
    /**
     * 转发。返回 false 表示没连上（还没向客户端写任何东西）；quietConnectError 为 false 时直接回 503。
     * 客户端断开时同时断开上游；上游中途断开时同时断开客户端。
     */
    private forward;
}
export declare const errText: (e: unknown) => string;
