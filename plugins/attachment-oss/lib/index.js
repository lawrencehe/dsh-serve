import z from '@deepseek-ai/schemastery';
import { OssObjectStore } from "./object-store.js";
import { describe, prepareFiles } from "./prepare.js";
import { OssAttachmentStore } from "./service.js";
export { OssAttachmentStore } from "./service.js";
export const name = 'dsh-serve-attachment-oss';
export const Config = z.object({
    bucket: z.string().required(),
    region: z.string().required().description('如 oss-cn-hangzhou'),
    endpoint: z.string().required().description('服务端读写用的地址；和桶同地域的云上机器填内网地址，否则填公网地址'),
    publicEndpoint: z.string().required().description('给浏览器的签名地址用，填公网地址'),
    prefix: z.string().pattern(/^[^/]+(\/[^/]+)*$/).default('attachments/v1'),
    accessKeyIdEnv: z.string().default('DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID'),
    accessKeySecretEnv: z.string().default('DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET'),
    timeoutMs: z.natural().min(1).default(60000),
    dshHome: z.string().description('本地缓存所在的 DSH_HOME，默认跟随 dsh'),
    importLocal: z.boolean().default(false).description('启动后把本地已有、OSS 还没有的附件传上去'),
});
export async function apply(ctx, config) {
    for (const env of [config.accessKeyIdEnv, config.accessKeySecretEnv]) {
        if (!/KEY|PASSWORD|SECRET|TOKEN/i.test(env))
            ctx.logger.error('attachment-oss: 环境变量名「' + env + '」要含 KEY / SECRET，否则 dsh 会把它带进 shell 子进程');
        if (!process.env[env])
            ctx.logger.error('attachment-oss: 环境变量 ' + env + ' 没有设置，附件上传和取回都会失败');
    }
    const objects = new OssObjectStore({
        ...config, accessKeyId: () => process.env[config.accessKeyIdEnv] ?? '', accessKeySecret: () => process.env[config.accessKeySecretEnv] ?? '',
    });
    let store;
    const service = ctx.plugin({
        name: 'dsh-serve-attachment-oss-service',
        apply(inner) { store = new OssAttachmentStore(inner, objects, { dshHome: config.dshHome, prefix: config.prefix }); },
    });
    await service.await();
    ctx.on('llm/stream', (options, next) => prepareFiles(options, next, (ref, signal) => store.ensureFile(ref, signal), (message) => { ctx.logger.warn('attachment-oss: ' + message); }));
    if (config.importLocal) {
        // 后台跑，不耽误启动
        void store.importLocal().then((r) => {
            ctx.logger.info('attachment-oss: 搬迁本地附件，上传 ' + r.uploaded + ' 个，已存在跳过 ' + r.skipped + ' 个，失败 ' + r.failed.length + ' 个');
            for (const { path, error } of r.failed)
                ctx.logger.warn('attachment-oss: ' + path + ' 搬迁失败：' + error);
        }, (error) => { ctx.logger.error('attachment-oss: 搬迁本地附件失败：' + describe(error)); });
    }
}
