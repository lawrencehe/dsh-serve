import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import z from '@deepseek-ai/schemastery';
import { RECORD_TYPE, toRecord } from "./record.js";
export const name = 'dsh-serve-component-debug';
export const inject = ['sessions'];
export const Config = z.object({
    maxDataChars: z.natural().min(1000).default(200_000).description('一个组件的 data 最多记录多少字符，超出只记开头，避免会话文件过大'),
    componentEventAliases: z.array(z.string()).default([]).description('除 dsh-serve/component 外，还当作组件事件记录的 cordis 事件名（与 client-api 的同名配置保持一致）'),
});
export function apply(ctx, config) {
    const turns = new WeakMap();
    const warn = (e) => { ctx.logger.warn('component-debug: 记录组件失败：%s', e instanceof Error ? e.message : String(e)); };
    function appendRecord(session, record) {
        try {
            appendPluginRecord(session, RECORD_TYPE, record);
        }
        catch {
            // 会话事件发布期间不能嵌套写入。
            queueMicrotask(() => { try {
                appendPluginRecord(session, RECORD_TYPE, record);
            }
            catch (e) {
                warn(e);
            } });
        }
    }
    ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start')
            turns.set(session, { turn: event.data.turn, hasQuestion: false, pending: [] });
        if (event.type === 'turn/end')
            turns.delete(session);
        if (event.type !== 'user/message' || event.surfaceOp !== 'append' || event.data.source.kind !== 'user')
            return;
        const current = turns.get(session);
        if (!current || current.hasQuestion)
            return;
        current.hasQuestion = true;
        if (current.pending.length) {
            // 接收提示可能在用户消息落盘前就已下发 SSE。本地记录排在用户问题后面。
            queueMicrotask(() => {
                if (turns.get(session) !== current)
                    return;
                for (const record of current.pending.splice(0))
                    appendRecord(session, record);
            });
        }
    });
    for (const eventName of ['dsh-serve/component', ...(config.componentEventAliases ?? [])])
        ctx.on(eventName, (payload) => {
            // 调试工具不能影响业务插件：emit 是同步的，这里抛错会传回发送方
            try {
                const fields = (payload ?? {});
                const session = typeof fields.sessionId === 'string' ? ctx.sessions.get(fields.sessionId) : undefined;
                if (!session) {
                    ctx.logger.warn('component-debug: 组件 %s 的 sessionId 找不到会话（%s），前端也收不到', String(fields.type), String(fields.sessionId));
                    return;
                }
                const record = toRecord(fields, config.maxDataChars);
                const current = record.type === 'tips' ? turns.get(session) : undefined;
                if (current) {
                    record.turn = current.turn;
                    if (!current.hasQuestion || current.pending.length) {
                        current.pending.push(record);
                        return;
                    }
                }
                appendRecord(session, record);
            }
            catch (e) {
                warn(e);
            }
        });
}
