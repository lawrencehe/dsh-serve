import { type AttachmentKind, type StoredFile } from './files.ts';
import type { AnswerEvent } from './protocol.ts';
export interface MessageRecord {
    id: string;
    query: string;
    /** 模型输出的原文（没迁移的插件拼的 <COMPONENT> 也在里面） */
    answer: string;
    /** 按顺序的正文 / 组件事件。只在该轮有插件用 dsh-serve/component 直接发组件时才存，否则读出时从 answer 解析 */
    events?: AnswerEvent[];
    inputs: Record<string, unknown>;
    /** 随这一问发来的附件 */
    files?: StoredFile[];
    created_at: number;
    status: 'normal' | 'error';
    error: string | null;
    feedback?: 'like' | 'dislike' | null;
    feedbackContent?: string | null;
}
export interface ConversationRecord {
    id: string;
    user: string;
    name: string;
    inputs: Record<string, unknown>;
    status: 'normal' | 'deleted';
    created_at: number;
    updated_at: number;
    messages: MessageRecord[];
}
export interface UserData {
    user: string;
    conversations: Record<string, ConversationRecord>;
}
/**
 * 用户 id → 目录名 / 文件名。只含字母、数字、`_`、`-` 且不超过 64 位的原样使用（方便在工作台和盘上辨认）；
 * 其余的换掉特殊字符再加哈希：不会跳出目录，也不会两个用户撞到一起（原样使用的名字里不会有 `.`）。
 */
export declare function userKey(user: string): string;
export declare class ConversationStore {
    protected readonly users: Map<string, UserData>;
    protected readonly loading: Map<string, Promise<void>>;
    protected readonly chains: Map<string, Promise<void>>;
    readonly dir: string;
    readonly legacyFile: string;
    constructor(dir: string);
    fileOf(user: string): string;
    putFile(user: string, file: StoredFile): Promise<void>;
    /** 按 id 取这个用户自己上传的文件；别人的、不存在的都返回 undefined */
    getFile(user: string, id: string): Promise<StoredFile | undefined>;
    /** 按内容找这个用户自己上传的文件，同样内容传过多次时取最近一次 */
    findFile(user: string, kind: AttachmentKind, sha256: string): Promise<StoredFile | undefined>;
    /**
     * 启动时调用：建目录；有旧的 conversations.json 就按用户拆开，全部写完再把它改名为 .migrated 留作备份。
     * 中途失败时旧文件原样保留，下次启动重来；已经拆过的会话以用户文件为准，不覆盖。返回拆出的会话数。
     */
    init(): Promise<number>;
    /** 把 user 的文件读进内存（已读过就直接返回）。下面按 user 取数据的方法都要先调用它 */
    loadUser(user: string): Promise<void>;
    protected dataOf(user: string): UserData;
    /**
     * 同一用户串行落盘；返回这一次写入完成的 Promise。上一次写失败不影响这一次。
     * changed 是这次改动的会话：文件版总是写整个用户，PG 版只写这一条。
     */
    save(user: string, _changed?: ConversationRecord): Promise<void>;
    /** 属于 user 且未删除的会话；不存在或不属于该用户时返回 undefined（调用方一律按「不存在」处理，不泄露存在性） */
    get(id: string, user: string): ConversationRecord | undefined;
    put(c: ConversationRecord): void;
    /** 文件里的会话 id，第一次用到时读一遍；之后新建的都在内存里 */
    private filed;
    /** 这些 id 里有没有经本接口建的会话，不管是谁的、删没删。读不了就抛错，不当作「没有」 */
    ownsAny(ids: string[]): Promise<boolean>;
    protected holdsAny(ids: string[]): boolean;
    private readIds;
    /** user 的会话，按更新时间倒序；lastId 之后的那一页 */
    list(user: string, limit: number, lastId?: string | null): {
        data: ConversationRecord[];
        hasMore: boolean;
    };
    /** 会话里的消息，正序；firstId 之前的最后 limit 条（Dify 的向前翻页语义） */
    messages(c: ConversationRecord, limit: number, firstId?: string | null): {
        data: MessageRecord[];
        hasMore: boolean;
    };
    findMessage(messageId: string, user: string): {
        conversation: ConversationRecord;
        message: MessageRecord;
    } | undefined;
    close(): Promise<void>;
}
