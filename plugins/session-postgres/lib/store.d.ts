export interface StoreOptions {
    host: string;
    port: number;
    database: string;
    user: string;
    /** 建立新连接时现取 */
    password: () => string | Promise<string>;
    schema: string;
    ssl: boolean;
    poolMax: number;
    connectTimeoutMs: number;
    statementTimeoutMs: number;
    onIdleError: (error: Error) => void;
}
export interface SessionRow {
    id: string;
    header: string;
    inheritedEventCount: number;
    eventCount: number;
    /** 会话行的创建标识，区分「删掉后用同一个 id 重建」 */
    incarnation: string;
}
export interface StoredEvent {
    seq: number;
    data: string;
}
export interface NewSession {
    id: string;
    workspace: string | undefined;
    header: string;
    formatVersion: number;
    inheritedEventCount: number;
}
declare class StoreError extends Error {
}
/** 写入权已经被另一个写句柄拿走，或会话行已不存在 */
export declare class WriterReplacedError extends StoreError {
}
/** 新建时 id 已被占用 */
export declare class SessionExistsError extends StoreError {
}
/** 库里的数据和这个写句柄的认知对不上 */
export declare class StoreInconsistentError extends StoreError {
}
export declare class PgStore {
    private readonly pool;
    private readonly sessions;
    private readonly events;
    private readonly schema;
    constructor(options: StoreOptions);
    /** 连上库并建表；多个容器同时启动时用 advisory lock 排队 */
    init(): Promise<void>;
    get(id: string): Promise<SessionRow | undefined>;
    list(): Promise<SessionRow[]>;
    /** 取得写入权（后来者生效），返回当前的会话行；不存在返回 undefined */
    claim(id: string, writer: string): Promise<SessionRow | undefined>;
    /** 读 [offset, offset+length) 的事件和当时的总条数，两者来自同一个快照；会话不存在返回 undefined */
    read(id: string, offset: number, length: number): Promise<{
        eventCount: number;
        events: StoredEvent[];
    } | undefined>;
    /**
     * 从 cursor 起追加一批事件；create 非空表示会话行可能还没建。整批在一个事务里。
     * 同一个 writer 用同样的 cursor 重试是安全的。
     */
    append(id: string, writer: string, cursor: number, events: readonly string[], create?: NewSession): Promise<void>;
    close(): Promise<void>;
    private assertSame;
    private transaction;
}
export {};
