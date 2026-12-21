/** 对象存储的最小接口和阿里云 OSS 实现。不依赖 dsh；换别的云只改这个文件 */
import type { Readable } from 'node:stream';
export interface SignOptions {
    expiresSeconds: number;
    /** 下载时显示的文件名 */
    filename?: string;
}
export interface ObjectStore {
    /** 上传本地文件；同名覆盖（对象按内容命名，覆盖的是同样的内容） */
    put(key: string, path: string, contentType: string): Promise<void>;
    /** 对象不存在时抛 ObjectNotFoundError */
    get(key: string): Promise<Readable>;
    exists(key: string): Promise<boolean>;
    /** 浏览器可直接访问的临时地址 */
    signedUrl(key: string, options: SignOptions): Promise<string>;
    /** 从本桶的地址取出对象路径；不是本桶的地址返回 undefined。只解析，不联网 */
    keyFromUrl(url: string): string | undefined;
}
export declare class ObjectNotFoundError extends Error {
}
export interface OssOptions {
    bucket: string;
    region: string;
    /** 服务端读写用的地址，集群里填内网地址 */
    endpoint: string;
    /** 签名地址用的公网地址 */
    publicEndpoint: string;
    timeoutMs: number;
    accessKeyId: () => string;
    accessKeySecret: () => string;
}
export declare class OssObjectStore implements ObjectStore {
    private readonly options;
    private readonly clients;
    constructor(options: OssOptions);
    put(key: string, path: string, contentType: string): Promise<void>;
    get(key: string): Promise<Readable>;
    exists(key: string): Promise<boolean>;
    signedUrl(key: string, { expiresSeconds, filename }: SignOptions): Promise<string>;
    keyFromUrl(url: string): string | undefined;
    private client;
}
