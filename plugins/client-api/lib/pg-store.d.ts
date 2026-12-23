import { type AttachmentKind, type StoredFile } from './files.ts';
import { ConversationStore, type ConversationRecord } from './store.ts';
export interface PgOptions {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    /** 启动时把文件版索引里 PG 还没有的会话搬进来 */
    importFiles: boolean;
}
/** 没设 DSH_SERVE_SESSION_PG_HOST 时返回 undefined */
export declare function pgFromEnv(env: Record<string, string | undefined>): PgOptions | undefined;
export declare class PgConversationStore extends ConversationStore {
    private readonly pool;
    private readonly options;
    private readonly warn;
    /** 每个会话上次和库里一致时的版本和样子；版本和库里一样的行不用再解析 */
    private readonly synced;
    /** 内存里改了但没写成功的会话，下次请求先补写 */
    private readonly dirty;
    constructor(dir: string, options: PgOptions, warn: (message: string) => void);
    /** 建表，按需从文件导入；可以重复调用，失败了下次再来 */
    init(): Promise<number>;
    loadUser(user: string): Promise<void>;
    save(user: string, changed?: ConversationRecord): Promise<void>;
    close(): Promise<void>;
    putFile(user: string, file: StoredFile): Promise<void>;
    getFile(user: string, id: string): Promise<StoredFile | undefined>;
    findFile(user: string, kind: AttachmentKind, sha256: string): Promise<StoredFile | undefined>;
    /** 已确认是用户会话的 id。这个结论不会变，不用再查 */
    private readonly owned;
    /** 按主键查，所以别的容器建的也认得；删除只改状态、行还在 */
    ownsAny(ids: string[]): Promise<boolean>;
    private refresh;
    /** 写一次。库里的版本不是自己上次见到的，就并进对方的改动再写 */
    private swap;
    /** 同一会话串行写；写的是轮到它时的最新内容 */
    private enqueue;
    /** 把文件版索引搬进来：PG 里已有的会话不覆盖，文件不改不删，可以重复跑。返回新搬进来的会话数 */
    private importFiles;
}
