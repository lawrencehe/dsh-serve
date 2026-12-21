import type { Context } from '@deepseek-ai/cordis';
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { SessionAccess, SessionHandle, SessionPersistenceCreateOptions, SessionPersistenceListOptions, SessionPersistenceOpenOptions, SessionPersistenceSnapshot, SessionPersistenceStatOptions } from '@deepseek-ai/dsh-session-persistence';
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
    constructor(ctx: Context, store: PgStore, gate: Gate, tracker: Tracker, batchDelayMs: number, warn: (message: string) => void);
    create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle>;
    open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle>;
    flush(): Promise<void>;
    stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined>;
    list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]>;
    /** 句柄写入的唯一入口。events 为空表示只落会话头 */
    persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string): Promise<void>;
    readEvents(header: SessionHeader, offset: number, length: number, signal?: AbortSignal): Promise<{
        eventCount: number;
        events: SessionEvent[];
    } | undefined>;
    private snapshot;
    private adopt;
}
