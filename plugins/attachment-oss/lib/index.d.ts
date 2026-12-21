/**
 * 附件存阿里云 OSS：替换 dsh 自带的 attachment-local，提供同一个 ctx.attachments。
 * 密钥没配或 OSS 连不上时插件照常加载：纯文字对话不受影响，上传明确报错。
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export { OssAttachmentStore } from './service.ts';
export declare const name = "dsh-serve-attachment-oss";
export interface Config {
    bucket: string;
    region: string;
    endpoint: string;
    publicEndpoint: string;
    prefix: string;
    /** 密钥所在的环境变量名。要含 KEY / SECRET / TOKEN / PASSWORD，dsh 起 shell 等子进程时才会滤掉 */
    accessKeyIdEnv: string;
    accessKeySecretEnv: string;
    timeoutMs: number;
    dshHome?: string;
    importLocal: boolean;
}
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): Promise<void>;
