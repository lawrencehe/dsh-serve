import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import type { SessionAccess, SessionHandle, SessionHandleAppendOptions, SessionHandleFlushOptions, SessionHandleReadOptions, SessionHandleReadResult, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence';
export interface HandleState {
    /** 下一条要写的 seq */
    cursor: number;
    /** 库里是否已有这个会话 */
    materialized: boolean;
    inheritedEventCount: SessionLogOffset;
    /** 打开写时已读出并校验过的完整日志，给紧接着的第一次整份读用，用完即丢 */
    primed?: SessionEvent[] | undefined;
}
/** 句柄用到的存储操作，由服务实现 */
export interface HandleStorage {
    persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string): Promise<void>;
    readEvents(header: SessionHeader, offset: number, length: number, signal?: AbortSignal): Promise<{
        eventCount: number;
        events: SessionEvent[];
    } | undefined>;
}
export declare class PgSessionHandle implements SessionHandle {
    readonly id: SessionId;
    readonly header: SessionHeader;
    readonly access: SessionAccess;
    readonly writer: string;
    private readonly storage;
    private readonly tracker;
    private readonly state;
    private readonly batchDelayMs;
    private chain;
    private closing;
    private observed;
    private buffered;
    private timer;
    private paused;
    private draining;
    private lost;
    constructor(init: {
        storage: HandleStorage;
        tracker: Tracker;
        header: SessionHeader;
        access: SessionAccess;
        state: HandleState;
        batchDelayMs: number;
        writer?: string;
    });
    get inheritedEventCount(): SessionLogOffset;
    get closeCompletion(): Promise<void> | undefined;
    read(offset?: number, length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult>;
    append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void>;
    flush(options?: SessionHandleFlushOptions): Promise<void>;
    close(): Promise<void>;
    [Symbol.asyncDispose](): Promise<void>;
    /** 收下一条实时事件，最多攒 batchDelayMs 写一批 */
    enqueueLive(event: SessionEvent, onBackgroundFailure: (error: unknown) => void): void;
    /** 立刻写完缓冲；失败时按原顺序保留，等下一次 flush 或 close 重试 */
    drainLive(): Promise<void>;
    private drain;
    private persist;
    private write;
    private enqueueChain;
    private run;
    private assertOpen;
}
export interface PendingSession {
    header: SessionHeader;
    revision: SessionPersistenceRevision;
    inheritedEventCount: SessionLogOffset;
}
/** 进程内登记：每个会话一个写者、全部打开的句柄、已创建但还没落库的会话 */
export declare class Tracker {
    private readonly open;
    /** null 表示已占位、句柄还在构造 */
    private readonly writers;
    private readonly pending;
    private counter;
    registerCreated(header: SessionHeader, inheritedEventCount: SessionLogOffset): void;
    claimWrite(id: SessionId): void;
    releaseClaim(id: SessionId): void;
    pendingOf(id: SessionId): PendingSession | undefined;
    pendingEntries(): [SessionId, PendingSession][];
    materialized(id: SessionId): void;
    closeCompletion(id: SessionId): Promise<void> | undefined;
    adopt(handle: PgSessionHandle): PgSessionHandle;
    release(handle: PgSessionHandle, materialized: boolean): void;
    flushAll(): Promise<void>;
    closeAll(): Promise<void>;
    /** dsh 不会替后端调 append：会话事件要自己接。返回的清理函数先摘监听，再写完并关闭全部句柄 */
    install(ctx: Context): () => Promise<void>;
}
