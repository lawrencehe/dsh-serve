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
    private readonly config;
    private readonly store;
    private readonly log;
    constructor(config: RouterConfig, store: RouteStore, log?: Log);
    listen(): Promise<number>;
    /** 建表；库没起来就每 2 秒重试，期间新用户返回 503、/readyz 不就绪 */
    private initLoop;
    private periodic;
    /** 容量告警：low 预警、full 升级；同一级别每分钟最多一条 */
    private checkCapacity;
    /** 关闭：不再接新连接、/readyz 返回 503，等在途请求结束（最多 shutdownSeconds） */
    shutdown(): Promise<void>;
    private send;
    private handle;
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
