import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { SessionAccess, SessionDeletionReservation, SessionHandle, SessionPersistenceCapabilities, SessionPersistenceCreateOptions, SessionPersistenceListOptions, SessionPersistenceOpenOptions, SessionPersistenceSnapshot, SessionPersistenceStatOptions } from '@deepseek-ai/dsh-session-persistence';
import type { Gate } from './gate.ts';
import { Tracker } from './handle.ts';
import type { HandleState } from './handle.ts';
import type { PgStore } from './store.ts';
export declare class PgSessionPersistence extends SessionPersistence {
    private readonly store;
    private readonly gate;
    private readonly tracker;
    private readonly batchDelayMs;
    private readonly warn;
    private readonly warned;
    constructor(ctx: Context, store: PgStore, gate: Gate, tracker: Tracker, batchDelayMs: number, warn: (message: string) => void, storeRoot?: string);
    create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>;
    open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle>;
    flush(): Promise<void>;
    /** 不支持 dsh 0.4 新增的永久删除：工作台上没有删除入口，和之前一样只能归档 */
    capabilities(): SessionPersistenceCapabilities;
    reserveDeletion(id: SessionId): Promise<SessionDeletionReservation>;
    /**
     * 接入层在提问前调（不是上游接口，按方法名取用）：确认本实例仍持有这个会话的写入权，同时占住它，别的实例这期间接管不了。
     * 返回 false 表示写入权已经被接管，手里的 Agent 不能再用，要释放后重新恢复。
     */
    holdForTurn(id: SessionId): Promise<boolean>;
    /** 这一轮没有正常走完时调，不再占住；正常走完的已经随 turn/end 释放，调了也没有副作用 */
    releaseTurn(id: SessionId): Promise<void>;
    renewWrite(id: SessionId, writer: string): Promise<boolean>;
    releaseWrite(id: SessionId, writer: string): Promise<void>;
    stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined>;
    list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>;
    /** 句柄写入的唯一入口。events 为空表示只落会话头 */
    persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string, answering: boolean): Promise<void>;
    /** 子会话继承的前缀。父会话在本进程有写句柄时，先等它把收下的事件写完 */
    private forkPrefix;
    readEvents(header: SessionHeader, offset: number, length: number, signal?: AbortSignal): Promise<{
        eventCount: number;
        events: SessionEvent[];
    } | undefined>;
    private snapshot;
    private adopt;
}
