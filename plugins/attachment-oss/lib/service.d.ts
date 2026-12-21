import type { Context } from '@deepseek-ai/cordis';
import type { FileAttachmentRef, ImageAttachmentRef, SaveFileAttachment, SaveFileStreamAttachment, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment';
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import { type ObjectStore, type SignOptions } from './object-store.ts';
export type Kind = 'image' | 'file';
export interface ServiceOptions {
    dshHome?: string;
    /** 对象路径前缀，不带首尾斜杠 */
    prefix: string;
}
export interface ImportResult {
    uploaded: number;
    skipped: number;
    failed: {
        path: string;
        error: string;
    }[];
}
export declare class OssAttachmentStore extends LocalAttachmentStore {
    private readonly objects;
    private readonly prefix;
    private readonly inflight;
    constructor(ctx: Context, objects: ObjectStore, options: ServiceOptions);
    saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef>;
    saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]>;
    saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef>;
    saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef>;
    readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>;
    readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array>;
    /** 保证文件在本地；fileHostPath() 是同步的，给模型路径之前要先调它 */
    ensureFile(ref: FileAttachmentRef, signal?: AbortSignal): Promise<void>;
    /** 浏览器可直接访问的临时地址 */
    publicUrl(kind: Kind, ref: ImageAttachmentRef | FileAttachmentRef, options: SignOptions): Promise<string>;
    /** 从 publicUrl 给出的地址认出是哪个附件；不是本桶附件的地址返回 undefined。只解析，不联网，也不代表有权访问 */
    identifyUrl(url: string): {
        kind: Kind;
        sha256: string;
    } | undefined;
    /** 把本地已有、OSS 还没有的附件传上去。只读本地文件，可以重复跑 */
    importLocal(): Promise<ImportResult>;
    private key;
    private upload;
    /** 同一附件同时只下载一次；某个等待者取消不影响其他等待者 */
    private once;
    private fetchImage;
    private fetchFile;
    private cached;
    /** 带文件名的路径和按哈希命名的文件是同一份内容的两个硬链接，要一起删 */
    private dropFile;
}
