export function errorBody(status, code, message) {
    return { code, message, status };
}
/**
 * 一条标准 SSE 帧：`event:` 行写事件名，`data:` 行的 JSON 里也保留 `event` 字段（Dify 的习惯），
 * 只读 data 行、从 JSON 取事件名的旧解析器照样能用。
 */
export function sseFrame(payload) {
    const name = typeof payload.event === 'string' ? payload.event : '';
    return (name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(payload) + '\n\n';
}
/** Dify 流式接口自己的事件名：组件 type 不能用它们当事件名 */
export const RESERVED_EVENTS = new Set([
    'message', 'message_end', 'message_replace', 'message_file', 'agent_message', 'agent_thought', 'agent_log',
    'error', 'ping', 'tts_message', 'tts_message_end', 'workflow_started', 'workflow_finished', 'workflow_paused',
    'node_started', 'node_finished', 'human_input_required',
]);
const EVENT_NAME = /^[a-z][a-z0-9_]*$/;
/**
 * 整段原文转成按顺序的事件列表：相邻正文合并成一条 message，组件转成 {event: type, scene, data}，坏组件丢弃。
 * answer 只含正文。blocking 返回和历史消息都用它，保证与流式拿到的内容一致。
 */
export function answerEvents(raw) {
    const s = new ComponentSplitter();
    return partsToEvents([...s.push(raw), ...s.end()]);
}
/** 按顺序的切分结果转成事件列表，规则见 answerEvents */
export function partsToEvents(parts) {
    const events = [];
    const invalid = [];
    let answer = '';
    for (const p of parts) {
        if (p.kind === 'text') {
            answer += p.text;
            const prev = events.at(-1);
            if (prev?.event === 'message')
                prev.answer += p.text;
            else
                events.push({ event: 'message', answer: p.text });
        }
        else if (p.kind === 'component') {
            events.push({ event: p.type, ...(p.scene ? { scene: p.scene } : {}), data: p.data });
        }
        else
            invalid.push(p);
    }
    return { answer, events, invalid };
}
/** 业务插件直接发组件用的 cordis 事件名：ctx.emit('dsh-serve/component', { sessionId, type, scene, data }) */
export const COMPONENT_EVENT = 'dsh-serve/component';
/** 插件直接发来的组件：先转一遍 JSON（插件之后再改对象不影响已收下的内容），再按同一套规则校验。不抛错 */
export function emittedComponent(payload) {
    let raw;
    try {
        raw = JSON.stringify({ type: payload.type, scene: payload.scene, data: payload.data });
    }
    catch {
        return { kind: 'invalid', raw: String(payload.type), reason: 'data 不能转成 JSON' };
    }
    return parseComponent(raw);
}
const isMessage = (e) => e.event === 'message';
/** 事件列表里的正文 */
export function proseOf(events) {
    return events.map(e => (isMessage(e) ? e.answer : '')).join('');
}
/** 组件写成旧格式原文，只给 legacyComponentChannels 用；转义尖括号，内容里的标签不会截断组件 */
export function componentText(c) {
    const json = JSON.stringify({ ...(c.scene ? { scene: c.scene } : {}), type: c.type, data: c.data });
    return OPEN + json.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + CLOSE;
}
/** 事件列表写成旧格式原文 */
export function legacyText(events) {
    return events.map(e => (isMessage(e) ? e.answer : componentText({ type: e.event, scene: e.scene, data: e.data }))).join('');
}
/** 解析一个 `<COMPONENT>` 标签里的内容 */
export function parseComponent(raw) {
    let value;
    try {
        value = JSON.parse(raw.trim());
    }
    catch {
        return { kind: 'invalid', raw, reason: 'JSON 解析失败' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return { kind: 'invalid', raw, reason: '不是 JSON 对象' };
    const v = value;
    const type = typeof v.type === 'string' ? v.type : '';
    if (!EVENT_NAME.test(type))
        return { kind: 'invalid', raw, reason: 'type 不合法：' + JSON.stringify(v.type) };
    if (RESERVED_EVENTS.has(type))
        return { kind: 'invalid', raw, reason: 'type 与保留事件名冲突：' + type };
    const part = { kind: 'component', type, data: v.data === undefined ? {} : v.data };
    if (typeof v.scene === 'string' && v.scene)
        part.scene = v.scene;
    return part;
}
const OPEN = '<COMPONENT>';
const CLOSE = '</COMPONENT>';
const TAG_RE = { [OPEN]: /<COMPONENT>/i, [CLOSE]: /<\/COMPONENT>/i };
/** 不分大小写找标签（不对整串转大写：个别字符转大写会变长，下标就错位了） */
function findTag(s, tag) {
    return s.search(TAG_RE[tag]);
}
/** s 末尾最长的、是 tag 真前缀的那一段长度（标签可能被切在两个 delta 之间） */
function partialTagSuffix(s, tag) {
    for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) {
        if (s.slice(-n).toUpperCase() === tag.slice(0, n))
            return n;
    }
    return 0;
}
/**
 * 流式切分器：把模型逐字吐出的正文切成「正文 / 组件」，组件在 `</COMPONENT>` 到齐后整个交出。
 * 正文尽量立即交出，只扣住末尾可能是半个 `<COMPONENT>` 的几个字符。
 */
export class ComponentSplitter {
    buf = '';
    inBlock = false;
    /** 正在组件内部，或扣着可能是半个开标签的尾巴：此时插入别的组件会打乱顺序 */
    get pending() { return this.inBlock || this.buf !== ''; }
    push(delta) {
        this.buf += delta;
        const out = [];
        for (;;) {
            if (!this.inBlock) {
                const i = findTag(this.buf, OPEN);
                if (i >= 0) {
                    if (i > 0)
                        out.push({ kind: 'text', text: this.buf.slice(0, i) });
                    this.buf = this.buf.slice(i + OPEN.length);
                    this.inBlock = true;
                    continue;
                }
                const keep = partialTagSuffix(this.buf, OPEN);
                const ready = this.buf.slice(0, this.buf.length - keep);
                if (ready)
                    out.push({ kind: 'text', text: ready });
                this.buf = this.buf.slice(ready.length);
                return out;
            }
            const j = findTag(this.buf, CLOSE);
            if (j < 0)
                return out;
            out.push(parseComponent(this.buf.slice(0, j)));
            this.buf = this.buf.slice(j + CLOSE.length);
            this.inBlock = false;
        }
    }
    /** 一轮结束：交出剩下的正文；没闭合的组件作为坏组件交出 */
    end() {
        const rest = this.buf;
        const inBlock = this.inBlock;
        this.buf = '';
        this.inBlock = false;
        if (!rest && !inBlock)
            return [];
        return inBlock ? [{ kind: 'invalid', raw: rest, reason: '组件没有闭合' }] : [{ kind: 'text', text: rest }];
    }
}
/** Dify 的保活帧 */
export const SSE_PING = 'event: ping\n\n';
/** message / message_end 等帧共有的标识字段 */
export function refs(r) {
    return { task_id: r.taskId, message_id: r.messageId, id: r.messageId, conversation_id: r.conversationId, created_at: r.createdAt };
}
export function usageMetadata(latencySeconds) {
    return { usage: { latency: latencySeconds }, retriever_resources: [] };
}
export function conversationItem(c) {
    return { id: c.id, name: c.name, inputs: c.inputs, status: 'normal', introduction: '', created_at: c.created_at, updated_at: c.updated_at };
}
/**
 * 消息列表项。默认 answer 只含正文、events 是按顺序的正文 / 组件事件；
 * legacy（该轮请求来自 legacyComponentChannels 里的渠道）时 answer 为带 <COMPONENT> 的原文、不带 events。
 * 记录里有 events（该轮有插件直接发来的组件）就用它，没有则从原文解析，旧会话因此不用迁移。
 */
export function messageItem(c, m, legacy = false, files = []) {
    const converted = legacy ? undefined : m.events ? { answer: proseOf(m.events), events: m.events } : answerEvents(m.answer);
    return {
        id: m.id,
        conversation_id: c.id,
        parent_message_id: null,
        inputs: m.inputs,
        query: m.query,
        answer: converted ? converted.answer : m.events ? legacyText(m.events) : m.answer,
        ...(converted ? { events: converted.events } : {}),
        message_files: files,
        feedback: m.feedback ? { rating: m.feedback, content: m.feedbackContent ?? null } : null,
        retriever_resources: [],
        created_at: m.created_at,
        status: m.status,
        error: m.error,
    };
}
/**
 * 网关注入的可信上下文拼成一段说明，放在会话第一条消息前面给模型看。
 * 只取 keys 里列出的字段；非字符串值转 JSON；每个值截断到 maxValueChars，防止大字段塞爆上下文。
 * turnFields（pickTurnFields 的结果）每一轮都放，不截断；和 keys 重名时只放一次。
 * 业务插件会按这段的开头和结尾把它从用户原话里去掉，所以每轮字段也放在同一段里，不另起格式。
 */
export function contextBlock(inputs, keys, maxValueChars = 500, turnFields = {}) {
    const lines = [];
    for (const k of keys) {
        if (Object.hasOwn(turnFields, k))
            continue;
        const v = inputs?.[k];
        if (v === undefined || v === null || v === '')
            continue;
        const text = typeof v === 'string' ? v : JSON.stringify(v);
        lines.push(k + ': ' + text.slice(0, maxValueChars));
    }
    for (const [k, v] of Object.entries(turnFields))
        lines.push(k + ': ' + turnFieldText(v));
    return lines.length ? '[请求上下文]\n' + lines.join('\n') + '\n[/请求上下文]\n\n' : '';
}
/** 对话请求体里由本插件自己处理的顶层字段 */
const REQUEST_FIELDS = new Set(['query', 'user', 'conversation_id', 'files', 'inputs', 'response_mode', 'auto_generate_name']);
/** 每轮字段单个值的上限。只拒绝、不截断：截断的 JSON 会让模型按残缺的数据办事 */
export const MAX_TURN_FIELD_CHARS = 64 * 1024;
/** 写成一行：带换行的文字转成 JSON，免得一个值冒充成别的字段或提前结束这段上下文 */
const turnFieldText = (v) => typeof v === 'string' && !/[\r\n]/.test(v) ? v : JSON.stringify(v);
/**
 * 取出每一轮都要给模型的字段。先看 inputs、再看请求体顶层：网关注入的值在 inputs 里，客户端不能用同名的顶层字段盖掉它。
 * null、空文字等于没传。内容的格式由业务约定，这里不检查；tooLong 是超过上限的字段名。
 */
export function pickTurnFields(body, inputs, keys) {
    const fields = {};
    for (const k of keys) {
        if (REQUEST_FIELDS.has(k))
            continue;
        const v = (Object.hasOwn(inputs, k) ? inputs[k] : undefined) ?? (Object.hasOwn(body, k) ? body[k] : undefined);
        if (v === undefined || v === null || v === '')
            continue;
        if (turnFieldText(v).length > MAX_TURN_FIELD_CHARS)
            return { fields, tooLong: k };
        fields[k] = v;
    }
    return { fields };
}
/** 请求体顶层里没人处理、会被丢掉的字段名（值为 null 的不算） */
export function ignoredFields(body, turnKeys) {
    return Object.keys(body).filter(k => body[k] !== null && !REQUEST_FIELDS.has(k) && !turnKeys.includes(k));
}
/** 会话名：Dify 默认取首问开头；这里取前 maxChars 个字符 */
export function conversationName(query, maxChars = 20) {
    return Array.from(query.trim()).slice(0, maxChars).join('');
}
/** 从 Authorization 头取 Bearer key，与期望值做常量时间比较 */
export function bearerMatches(header, expected, equal) {
    const h = String(header ?? '');
    const got = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!expected || !got)
        return false;
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    return a.length === b.length && equal(a, b);
}
/**
 * 请求头 X-User-Id 和请求里的 user 是不是同一个人。没带头（不经过路由组件的调用方）算一致。
 * Node 按 latin1 读请求头，非 ASCII 的用户 id 再按 UTF-8 解一次。同名的头出现多次时 Node 会拼成一个，自然对不上。
 */
export function userHeaderMatches(header, user) {
    const value = String(header ?? '').trim();
    return !value || value === user || Buffer.from(value, 'latin1').toString('utf8') === user;
}
/** 分页参数：limit 夹在 [1, max]，非法值取默认 */
export function clampLimit(raw, fallback = 20, max = 100) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1)
        return fallback;
    return Math.min(Math.floor(n), max);
}
