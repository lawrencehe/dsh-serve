import type { IncomingMessage } from 'node:http';
import { type AttachmentStore, type FileAttachmentRef, type ImageAttachmentRef, type ImageMediaType } from '@deepseek-ai/dsh-attachment';
export type AttachmentKind = 'image' | 'file';
export interface StoredFile {
    id: string;
    kind: AttachmentKind;
    ref: ImageAttachmentRef | FileAttachmentRef;
    name: string;
    mime: string;
    /** 用户上传的原始字节数；图片存的是规范化后的版本，大小可能不同 */
    bytes: number;
    created_at: number;
}
/** 附件服务。后两个方法只有 attachment-oss 插件提供，没有时不返回地址，前端改用 id 引用 */
export type Attachments = AttachmentStore & {
    publicUrl?(kind: AttachmentKind, ref: ImageAttachmentRef | FileAttachmentRef, options: {
        expiresSeconds: number;
        filename?: string;
    }): Promise<string>;
    identifyUrl?(url: string): {
        kind: AttachmentKind;
        sha256: string;
    } | undefined;
};
/** 客户端的错：返回 400 */
export declare class BadFile extends Error {
}
export declare const sha256Of: (file: Pick<StoredFile, "ref">) => string;
/** 读一个 multipart 请求，存下名为 file 的那个文件；其他字段（包括前端自填的 user）一律忽略 */
export declare function receiveUpload(req: IncomingMessage, attachments: Attachments): Promise<StoredFile>;
/** 按文件头认图片，不信扩展名和客户端声明的类型 */
export declare function imageType(head: Buffer): ImageMediaType | undefined;
/** Dify 的文件类型：image / audio / video / document */
export declare function fileCategory(mime: string): string;
/** 上传接口的返回，字段沿用 Dify */
export declare function uploadItem(file: StoredFile, user: string, url: string | null): Record<string, unknown>;
/** 历史消息 message_files 里的一项 */
export declare function messageFileItem(file: StoredFile, url: string | null): Record<string, unknown>;
/** 限制同时进行的上传数，超出的排队：图片要整张读进内存 */
export declare class Slots {
    private free;
    private readonly waiting;
    constructor(count: number);
    run<T>(task: () => Promise<T>): Promise<T>;
}
