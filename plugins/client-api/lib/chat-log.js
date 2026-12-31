/**
 * 对话请求的收发记录：每次提问记「收到」和一条结局（被拒绝 / 结束），用来判断问题出在 dsh 里还是它前面。
 * 写到业务日志（ops-log 0.5.0 起提供的服务 dshServeLog）；没装或版本旧时什么都不做。不记提问和回答的正文。
 * 站在回答流程上：任何一步都不抛错、不等待。
 */
import { randomUUID } from 'node:crypto';
const TRACE = /^[A-Za-z0-9-]{1,64}$/;
export function startChatLog(ctx, req, res) {
    const t0 = Date.now();
    const header = req.headers['x-trace-id'];
    let base = { reqId: randomUUID(), ...(typeof header === 'string' && TRACE.test(header) ? { traceId: header } : {}) };
    let done = false;
    let goneAt;
    res.once('close', () => { if (!res.writableFinished)
        goneAt = Date.now(); });
    const write = (level, event, fields) => {
        try {
            const service = ctx.get('dshServeLog');
            service?.logger('client-api', 'chat')[level](event, { ...base, ...fields });
        }
        catch { /* 日志不能影响回答 */ }
    };
    /** 每个请求只有一条结局 */
    const settle = (level, event, fields) => {
        if (done)
            return;
        done = true;
        write(level, event, { ms: Date.now() - t0, ...fields });
    };
    return {
        received({ user, sessionId, ...rest }) {
            base = { ...base, user };
            write('info', 'chat.received', { ...(sessionId ? { sessionId } : {}), ...rest });
        },
        rejected(status, code) { settle('warn', 'chat.rejected', { status, code }); },
        failed(error, status, { sessionId, stopping = false } = {}) {
            settle(stopping ? 'warn' : 'error', 'chat.finished', { outcome: stopping ? 'interrupted' : 'error', status, error, ...(sessionId ? { sessionId } : {}) });
        },
        finished({ error, stopped, reason, ...r }) {
            const conclude = () => {
                const empty = r.chars === 0 && r.components === 0;
                const gone = goneAt === undefined ? {} : { disconnectedMs: goneAt - t0 };
                const common = { ...r, ...(reason && reason !== 'completed' ? { reason } : {}), ...gone };
                if (stopped)
                    settle('info', 'chat.finished', { outcome: 'stopped', ...common });
                else if (error !== undefined)
                    settle('error', 'chat.finished', { outcome: 'error', ...common, partial: !empty, error });
                // 没人点停止却被取消：服务在停，或工作台那边打断的
                else if (reason === 'aborted')
                    settle('warn', 'chat.finished', { outcome: 'interrupted', ...common });
                else if (goneAt !== undefined)
                    settle('warn', 'chat.finished', { outcome: 'disconnected', ...common });
                else
                    settle(empty ? 'warn' : 'info', 'chat.finished', { outcome: 'completed', ...common, ...(empty ? { empty: true } : {}) });
            };
            // 发完了还是半路断了，要等响应有了结果才知道
            if (goneAt !== undefined || res.writableFinished || res.destroyed)
                conclude();
            else {
                res.once('finish', conclude);
                res.once('close', conclude);
            }
        },
    };
}
