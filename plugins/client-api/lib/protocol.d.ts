/**
 * Dify Service API 报文格式：错误体、SSE 帧、会话 / 消息列表项、首条消息的上下文块。只有纯函数，不依赖 dsh。
 *
 * 字段以 Dify 1.18.0 的 Service API 为准，只实现客户端和网关实际用到的部分；
 * 2026-12-09 与线上 Dify 逐接口对比过（见 README「与 Dify 的差异」）。
 */
import type { ConversationRecord, MessageRecord } from './store.ts';
export interface DifyErrorBody {
    code: string;
    message: string;
    status: number;
}
export declare function errorBody(status: number, code: string, message: string): DifyErrorBody;
/**
 * 一条标准 SSE 帧：`event:` 行写事件名，`data:` 行的 JSON 里也保留 `event` 字段（Dify 的习惯），
 * 只读 data 行、从 JSON 取事件名的旧解析器照样能用。
 */
export declare function sseFrame(payload: Record<string, unknown>): string;
/** Dify 流式接口自己的事件名：组件 type 不能用它们当事件名 */
export declare const RESERVED_EVENTS: ReadonlySet<string>;
/** 从正文切出的一段：正文、组件，或坏掉的组件（不下发，只记日志） */
export type StreamPart = {
    kind: 'text';
    text: string;
} | {
    kind: 'component';
    type: string;
    scene?: string;
    data: unknown;
} | {
    kind: 'invalid';
    raw: string;
    reason: string;
};
/** blocking 返回与历史消息里的一项：与流式帧同形（不含标识字段） */
export type AnswerEvent = {
    event: 'message';
    answer: string;
} | {
    event: string;
    scene?: string;
    data: unknown;
};
/**
 * 整段原文转成按顺序的事件列表：相邻正文合并成一条 message，组件转成 {event: type, scene, data}，坏组件丢弃。
 * answer 只含正文。blocking 返回和历史消息都用它，保证与流式拿到的内容一致。
 */
export declare function answerEvents(raw: string): ReturnType<typeof partsToEvents>;
/** 按顺序的切分结果转成事件列表，规则见 answerEvents */
export declare function partsToEvents(parts: StreamPart[]): {
    answer: string;
    events: AnswerEvent[];
    invalid: Extract<StreamPart, {
        kind: 'invalid';
    }>[];
};
/** 业务插件直接发组件用的 cordis 事件名：ctx.emit('dsh-serve/component', { sessionId, type, scene, data }) */
export declare const COMPONENT_EVENT = "dsh-serve/component";
export interface ComponentPayload {
    /** 这一轮所在的 dsh 会话 id：工具里取 exec.agent.id，llm/stream 里取 options.sessionId */
    sessionId: string;
    /** 下发给客户端的事件名，规则与 `<COMPONENT>` 的 type 相同 */
    type: string;
    scene?: string;
    data?: unknown;
}
/** 插件直接发来的组件：先转一遍 JSON（插件之后再改对象不影响已收下的内容），再按同一套规则校验。不抛错 */
export declare function emittedComponent(payload: ComponentPayload): StreamPart;
/** 事件列表里的正文 */
export declare function proseOf(events: AnswerEvent[]): string;
/** 组件写成旧格式原文，只给 legacyComponentChannels 用；转义尖括号，内容里的标签不会截断组件 */
export declare function componentText(c: {
    type: string;
    scene?: string;
    data: unknown;
}): string;
/** 事件列表写成旧格式原文 */
export declare function legacyText(events: AnswerEvent[]): string;
/** 解析一个 `<COMPONENT>` 标签里的内容 */
export declare function parseComponent(raw: string): StreamPart;
/**
 * 流式切分器：把模型逐字吐出的正文切成「正文 / 组件」，组件在 `</COMPONENT>` 到齐后整个交出。
 * 正文尽量立即交出，只扣住末尾可能是半个 `<COMPONENT>` 的几个字符。
 */
export declare class ComponentSplitter {
    private buf;
    private inBlock;
    /** 正在组件内部，或扣着可能是半个开标签的尾巴：此时插入别的组件会打乱顺序 */
    get pending(): boolean;
    push(delta: string): StreamPart[];
    /** 一轮结束：交出剩下的正文；没闭合的组件作为坏组件交出 */
    end(): StreamPart[];
}
/** Dify 的保活帧 */
export declare const SSE_PING = "event: ping\n\n";
export interface TurnRefs {
    taskId: string;
    messageId: string;
    conversationId: string;
    createdAt: number;
}
/** message / message_end 等帧共有的标识字段 */
export declare function refs(r: TurnRefs): Record<string, unknown>;
export declare function usageMetadata(latencySeconds: number): Record<string, unknown>;
export declare function conversationItem(c: ConversationRecord): Record<string, unknown>;
/**
 * 消息列表项。默认 answer 只含正文、events 是按顺序的正文 / 组件事件；
 * legacy（该轮请求来自 legacyComponentChannels 里的渠道）时 answer 为带 <COMPONENT> 的原文、不带 events。
 * 记录里有 events（该轮有插件直接发来的组件）就用它，没有则从原文解析，旧会话因此不用迁移。
 */
export declare function messageItem(c: ConversationRecord, m: MessageRecord, legacy?: boolean, files?: Record<string, unknown>[]): Record<string, unknown>;
/**
 * 网关注入的可信上下文拼成一段说明，放在会话第一条消息前面给模型看。
 * 只取 keys 里列出的字段；非字符串值转 JSON；每个值截断到 maxValueChars，防止大字段塞爆上下文。
 * turnFields（pickTurnFields 的结果）每一轮都放，不截断；和 keys 重名时只放一次。
 * 业务插件会按这段的开头和结尾把它从用户原话里去掉，所以每轮字段也放在同一段里，不另起格式。
 */
export declare function contextBlock(inputs: Record<string, unknown> | undefined, keys: readonly string[], maxValueChars?: number, turnFields?: Record<string, unknown>): string;
/** 每轮字段单个值的上限。只拒绝、不截断：截断的 JSON 会让模型按残缺的数据办事 */
export declare const MAX_TURN_FIELD_CHARS: number;
/**
 * 取出每一轮都要给模型的字段。先看 inputs、再看请求体顶层：网关注入的值在 inputs 里，客户端不能用同名的顶层字段盖掉它。
 * null、空文字等于没传。内容的格式由业务约定，这里不检查；tooLong 是超过上限的字段名。
 */
export declare function pickTurnFields(body: Record<string, unknown>, inputs: Record<string, unknown>, keys: readonly string[]): {
    fields: Record<string, unknown>;
    tooLong?: string;
};
/** 请求体顶层里没人处理、会被丢掉的字段名（值为 null 的不算） */
export declare function ignoredFields(body: Record<string, unknown>, turnKeys: readonly string[]): string[];
/** 会话名：Dify 默认取首问开头；这里取前 maxChars 个字符 */
export declare function conversationName(query: string, maxChars?: number): string;
/** 从 Authorization 头取 Bearer key，与期望值做常量时间比较 */
export declare function bearerMatches(header: string | undefined, expected: string, equal: (a: Buffer, b: Buffer) => boolean): boolean;
/**
 * 请求头 X-User-Id 和请求里的 user 是不是同一个人。没带头（不经过路由组件的调用方）算一致。
 * Node 按 latin1 读请求头，非 ASCII 的用户 id 再按 UTF-8 解一次。同名的头出现多次时 Node 会拼成一个，自然对不上。
 */
export declare function userHeaderMatches(header: string | string[] | undefined, user: string): boolean;
/** 分页参数：limit 夹在 [1, max]，非法值取默认 */
export declare function clampLimit(raw: string | null, fallback?: number, max?: number): number;
