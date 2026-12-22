/**
 * 路由表（PG）。和会话同一个库，表由路由组件启动时自动建：
 *   router_instances     实例名、状态（open / closed / draining）、容量
 *   router_user_routes   用户 → 实例，状态（active / moving），last_seen_at
 * 分配新用户：INSERT … SELECT 人数最少的 open 实例 … ON CONFLICT DO NOTHING，再读一次。
 * 两个路由副本同时遇到同一个新用户，主键保证只有一行，两边读回来的是同一个实例。
 */
import pg from 'pg';
import type { PgConfig } from './config.ts';
import { type InstanceLoad, type InstanceState } from './logic.ts';
export interface Route {
    user: string;
    instance: string;
    state: 'active' | 'moving';
    lastSeenAt: number;
    assignedAt: number;
}
export declare class RouteStore {
    readonly pool: pg.Pool;
    constructor(config: PgConfig, { applicationName, max, onIdleError }?: {
        applicationName?: string;
        max?: number;
        onIdleError?: (e: Error) => void;
    });
    /** 建表；可以重复调用。advisory lock 让同时启动的副本排队 */
    init(): Promise<void>;
    /**
     * 正在迁移的，以及上次以来改过的路由，供路由副本核对缓存。往前多看 60 秒：防止和正在提交的改动擦肩而过。
     * 返回的 now 是库的时钟，下次原样传回来；第一次不传，只返回正在迁移的。
     */
    changedRoutes(since?: string): Promise<{
        now: string;
        routes: {
            user: string;
            instance: string;
            state: Route['state'];
        }[];
    }>;
    ping(): Promise<void>;
    close(): Promise<void>;
    lookup(user: string): Promise<Route | undefined>;
    /**
     * 给新用户分配实例。返回 { route, created }：created 表示这一次插入的；别的副本抢先插入时 created 为 false、route 是那一行。
     * 没有 open 实例时 route 为 undefined。
     */
    assign(user: string, activeDays: number): Promise<{
        route: Route | undefined;
        created: boolean;
    }>;
    /** 不活跃用户回来时重新分配（只在配置打开时用）：只改仍是 active、仍在原实例、仍不活跃的那一行 */
    reassignInactive(user: string, from: string, activeDays: number): Promise<Route | undefined>;
    /** 低频更新 last_seen_at：库里的值比 seenSeconds 还旧才写 */
    touch(user: string, seenSeconds: number): Promise<void>;
    /** 各实例的状态、容量、活跃人数、登记人数；登记了用户但实例表里没有的实例也列出来（state 记为 closed、容量 0） */
    loads(activeDays: number): Promise<InstanceLoad[]>;
    instances(): Promise<{
        instance: string;
        state: InstanceState;
    }[]>;
    addInstance(instance: string, capacity: number, state: InstanceState): Promise<boolean>;
    setState(instance: string, state: InstanceState): Promise<boolean>;
    setCapacity(instance: string, capacity: number): Promise<boolean>;
    /** 删实例登记：上面还有用户时拒绝 */
    removeInstance(instance: string): Promise<'removed' | 'missing' | 'has-users'>;
    /**
     * 实例改名（比如单实例阶段的名字改成 StatefulSet 的 Pod 名）：实例登记和上面的用户一起换成新名字，状态、容量不变。
     * 两张表先加锁再改：改名期间正在分配的新用户要么排在前面（跟着一起改），要么排在后面（看到的已经是新名字），不会落在旧名字上。
     * 路由副本缓存里的旧名字最多再用一个缓存周期（库连不上时更久），所以改名前后路由组件的实例地址要新旧名字都认得。
     */
    renameInstance(from: string, to: string): Promise<{
        result: 'renamed';
        users: number;
    } | {
        result: 'missing' | 'exists';
    }>;
    /**
     * 迁移第一步：置为 moving。返回原来的路由，以及这次迁移的标记（置 moving 的时刻）。
     * 后面几步都凭标记：被 cancel-move 撤销、或者又被另一个 move 接手之后，这一次就不能再改路由。
     */
    beginMove(user: string): Promise<{
        route: Route;
        token: string;
    } | undefined>;
    /** 这次迁移还在不在 */
    moveActive(user: string, token: string): Promise<boolean>;
    /** 迁移最后一步：改实例、置回 active。返回 false 表示这次迁移已经不在了，什么都没改 */
    finishMove(user: string, from: string, to: string, token: string): Promise<boolean>;
    /** 撤销迁移：置回 active，实例不变。给了 token 就只撤销那一次。返回 false 表示没有可撤销的 */
    cancelMove(user: string, token?: string): Promise<boolean>;
    /** 正在迁移的用户和已持续的秒数，最久的在前 */
    movingUsers(): Promise<{
        user: string;
        instance: string;
        seconds: number;
    }[]>;
    /** 首次上线前回填：client_api_conversations 里已有的用户全部登记到 instance，已有路由的不动。返回新登记的人数 */
    backfill(instance: string): Promise<{
        added: number;
        skipped: number;
    }>;
}
