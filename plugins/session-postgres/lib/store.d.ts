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
    /** 本实例的名字，写进 sessions.writer_instance */
    instance: string;
    /** 正在回答的会话，每次写入后写入权再保留多久 */
    turnLeaseMs: number;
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
/** 会话正在另一个实例上回答，现在不能接管 */
export declare class WriterBusyError extends StoreError {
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
    private readonly instance;
    private readonly turnLeaseMs;
    constructor(options: StoreOptions);
    /** 连上库并建表；多个容器同时启动时用 advisory lock 排队 */
    init(): Promise<void>;
    get(id: string): Promise<SessionRow | undefined>;
    list(): Promise<SessionRow[]>;
    /**
     * 取得写入权，返回当前的会话行；不存在返回 undefined，正在别的实例上回答抛 WriterBusyError。
     * 取得时会话算空闲：只是打开（比如在工作台里点开看）不挡别的实例，真正开始回答才用 renew 占住。
     */
    claim(id: string, writer: string): Promise<SessionRow | undefined>;
    /** 确认写入权还是自己的，同时占住 turnLeaseMs；已经不是了返回 false。查和占是同一条语句，中间不会被抢 */
    renew(id: string, writer: string): Promise<boolean>;
    /** 不再占住；写入权仍是自己的，直到别人接管 */
    release(id: string, writer: string): Promise<void>;
    /** 读 [offset, offset+length) 的事件和当时的总条数，两者来自同一个快照；会话不存在返回 undefined */
    read(id: string, offset: number, length: number): Promise<{
        eventCount: number;
        events: StoredEvent[];
    } | undefined>;
    /**
     * 从 cursor 起追加一批事件；create 非空表示会话行可能还没建。整批在一个事务里。
     * 同一个 writer 用同样的 cursor 重试是安全的。
     * answering：写完这一批后是否仍在回答中。是就续期，不是就在同一个事务里释放。
     */
    append(id: string, writer: string, cursor: number, events: readonly string[], create?: NewSession, answering?: boolean): Promise<void>;
    close(): Promise<void>;
    /** 从现在起若干毫秒之后的时刻；参数为 null 时结果也是 null */
    private leaseEnd;
    private assertSame;
    private transaction;
}
export {};
