const PARALLEL = 4;
export function fileRefs(messages) {
    const found = new Map();
    for (const message of messages) {
        for (const block of message.content) {
            if (block.type === 'file')
                found.set(block.attachment.attachmentId + '/' + block.attachment.name, block.attachment);
        }
    }
    return [...found.values()];
}
/** 取不到只告警，不中断对话：模型读那个路径时会得到明确的失败 */
export function prepareFiles(options, next, ensure, warn) {
    const refs = fileRefs(options.messages);
    if (refs.length === 0)
        return next();
    return (async function* () {
        const queue = [...refs];
        await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
            for (let ref = queue.shift(); ref && !options.signal?.aborted; ref = queue.shift()) {
                try {
                    await ensure(ref, options.signal);
                }
                catch (error) {
                    if (!options.signal?.aborted)
                        warn('附件 ' + ref.attachmentId + ' 取不到：' + describe(error));
                }
            }
        }));
        yield* next();
    })();
}
export function describe(error) {
    if (!(error instanceof Error))
        return String(error);
    return error.cause instanceof Error ? error.message + '（' + error.cause.message + '）' : error.message;
}
