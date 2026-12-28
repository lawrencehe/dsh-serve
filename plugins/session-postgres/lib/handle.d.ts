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
    /** answering：写完这一批后是否仍在回答中 */
    persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string, answering: boolean): Promise<void>;
    renewWrite(id: SessionId, writer: string): Promise<boolean>;
    releaseWrite(id: SessionId, writer: string): Promise<void>;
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
    /** 实时事件里已写到 turn/start、还没写到 turn/end */
    private inTurn;
    /** 接入层要开始一轮了，turn/start 还没来 */
    private held;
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
    /**
     * 准备开始一轮回答：确认写入权还在，同时占住会话。返回 false 表示已被别的实例接管，这个句柄再也写不进去。
     * 恢复会话本身不占（工作台点开看也会恢复），所以由真正要提问的一方来调。
     */
    holdForTurn(): Promise<boolean>;
    /** 这一轮没走到 turn/end 就结束了：不再占住。正常结束的在写 turn/end 时已经释放，这里什么都不做 */
    releaseTurn(): Promise<void>;
    /** 收下一条实时事件，最多攒 batchDelayMs 写一批 */
    enqueueLive(event: SessionEvent, onBackgroundFailure: (error: unknown) => void): void;
    /** 立刻写完缓冲；失败时按原顺序保留，等下一次 flush 或 close 重试 */
    drainLive(): Promise<void>;
    private drain;
    /** live：实时事件。只有它们决定是否在回答中；恢复会话时补写的收尾事件、fork 复制的前缀都不算 */
    private persist;
    private write;
    private releaseLease;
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
    /** 登记了新会话、句柄还没建就失败了 */
    releaseCreated(id: SessionId): void;
    pendingOf(id: SessionId): PendingSession | undefined;
    pendingEntries(): [SessionId, PendingSession][];
    writerOf(id: SessionId): PgSessionHandle | undefined;
    materialized(id: SessionId): void;
    closeCompletion(id: SessionId): Promise<void> | undefined;
    adopt(handle: PgSessionHandle): PgSessionHandle;
    release(handle: PgSessionHandle, materialized: boolean): void;
    /** 等这个会话在本进程的写句柄把收下的事件写完；正在关闭的等它关完 */
    settleWriter(id: SessionId): Promise<void>;
    flushAll(): Promise<void>;
    closeAll(): Promise<void>;
    /** dsh 不会替后端调 append：会话事件要自己接。返回的清理函数先摘监听，再写完并关闭全部句柄 */
    install(ctx: Context): () => Promise<void>;
}
