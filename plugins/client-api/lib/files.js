/**
 * 用户上传的文件：收 multipart、存进 dsh 附件服务、认出 files[] 引用的是哪个附件。
 * 不限类型和大小（限制由前置环节做）。图片按图片存，模型能直接看；其余（含上游不接受的图片）原样存成文件。
 */
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { isImageAdmissionError } from '@deepseek-ai/dsh-attachment';
import busboy from 'busboy';
/** 客户端的错：返回 400 */
export class BadFile extends Error {
}
export const sha256Of = (file) => String(file.ref.attachmentId).slice('sha256:'.length);
/** 读一个 multipart 请求，存下名为 file 的那个文件；其他字段（包括前端自填的 user）一律忽略 */
export async function receiveUpload(req, attachments) {
    let parser;
    try {
        parser = busboy({ headers: req.headers, defParamCharset: 'utf8' });
    }
    catch (error) {
        throw new BadFile('请求不是合法的 multipart/form-data', { cause: error });
    }
    let saving;
    parser.on('file', (field, stream, info) => {
        if (field !== 'file' || saving) {
            stream.resume();
            return;
        }
        saving = save(stream, info.filename || 'file', info.mimeType || 'application/octet-stream', attachments);
        saving.catch(() => { }); // 结果在下面统一取，这里只防止未处理的拒绝
    });
    try {
        await pipeline(req, parser);
    }
    catch (error) {
        await saving?.catch(() => { });
        throw new BadFile('文件没有传完整', { cause: error });
    }
    if (!saving)
        throw new BadFile('缺少 file 字段');
    return saving;
}
async function save(stream, name, mime, attachments) {
    // 出错时不能销毁 stream，否则整个 multipart 停在半路，客户端收不到错误
    const source = stream.iterator({ destroyOnReturn: false });
    const head = [];
    let size = 0, ended = false;
    const pull = async () => {
        const next = await source.next();
        if (next.done) {
            ended = true;
            return undefined;
        }
        size += next.value.length;
        return next.value;
    };
    const fill = async (upTo) => {
        while (!ended && size < upTo) {
            const chunk = await pull();
            if (chunk)
                head.push(chunk);
        }
    };
    const all = async function* () {
        yield* head.splice(0);
        for (let chunk = await pull(); chunk; chunk = await pull())
            yield chunk;
    };
    const done = (kind, ref, type) => ({ id: randomUUID(), kind, ref, name, mime: type, bytes: size, created_at: Math.floor(Date.now() / 1000) });
    try {
        await fill(12);
        const mediaType = imageType(Buffer.concat(head));
        if (mediaType) {
            // 图片要整张解码，只能读进内存；超过上游单张上限的不再当图片
            await fill(attachments.imageLimits.maxImageBytes + 1);
            if (ended) {
                try {
                    return done('image', await attachments.saveImage({ data: Buffer.concat(head), mediaType, name }), mediaType);
                }
                catch (error) {
                    if (!isImageAdmissionError(error))
                        throw error;
                }
            }
        }
        return done('file', await attachments.saveFileStream({ data: all(), name }), mediaType ?? mime);
    }
    catch (error) {
        await source.return?.();
        stream.resume();
        throw error;
    }
}
/** 按文件头认图片，不信扩展名和客户端声明的类型 */
export function imageType(head) {
    if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return 'image/png';
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
        return 'image/jpeg';
    if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP')
        return 'image/webp';
    if (/^GIF8[79]a/.test(head.toString('latin1', 0, 6)))
        return 'image/gif';
    return undefined;
}
/** Dify 的文件类型：image / audio / video / document */
export function fileCategory(mime) {
    const top = mime.split('/')[0];
    return top === 'image' || top === 'audio' || top === 'video' ? top : 'document';
}
/** 上传接口的返回，字段沿用 Dify */
export function uploadItem(file, user, url) {
    const dot = file.name.lastIndexOf('.');
    return {
        id: file.id, name: file.name, size: file.bytes, extension: dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '', mime_type: file.mime,
        created_by: user, created_at: file.created_at, preview_url: null, source_url: url,
    };
}
/** 历史消息 message_files 里的一项 */
export function messageFileItem(file, url) {
    return {
        id: file.id, upload_file_id: file.id, type: fileCategory(file.mime), url: url ?? '', filename: file.name, name: file.name,
        mime_type: file.mime, size: file.bytes, transfer_method: 'local_file', belongs_to: 'user',
    };
}
/** 限制同时进行的上传数，超出的排队：图片要整张读进内存 */
export class Slots {
    free;
    waiting = [];
    constructor(count) { this.free = count; }
    async run(task) {
        if (this.free > 0)
            this.free -= 1;
        else
            await new Promise(resolve => this.waiting.push(resolve));
        try {
            return await task();
        }
        finally {
            const next = this.waiting.shift();
            if (next)
                next();
            else
                this.free += 1;
        }
    }
}
