var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
/**
 * 工作台上的用户会话只读：dsh 自带网页（工作台）的调用都经过 typertGateway，client-api 自己直接用 ctx.agents，不经过。
 * 所以在网关入口 prepareInvocation 上拦：它在恢复会话、写入消息之前，一问一答和流式调用都走它，还能返回自己的错误，页面会直接弹出来。
 *
 * 允许的列在 READS 里，没列出的一律拒绝，dsh 以后新增的写方法默认就是拒绝。
 * 查不到归属（库断、超时）时：写操作拒绝，读操作照常但不恢复会话。
 *
 * prepareInvocation 是上游的内部方法，升级 dsh 时可能改名：不在就记错误日志、只读失效，不影响用户端接口。
 * 这防的是误操作，不是安全隔离：工作台账号有终端权限。
 */
import { symbols } from '@deepseek-ai/cordis';
export const READONLY_MESSAGE = '这是用户的会话，工作台只能查看；需要调试请分叉成新会话';
export const UNKNOWN_MESSAGE = '暂时无法确认会话归属，请稍后再试';
/** 对用户会话允许的方法 */
const READS = new Set([
    'fileReferences/list', 'goals/get', 'commands/list', 'sessionReferenceResolver/candidates', 'agentPresets/composed', 'agentPresets/label',
    'job/list', 'job/follow', 'messageFeedback/list', 'skills/list', 'toolResults/watch', 'terminal/list', 'terminal/watch',
    'officeKit/render', 'workspaceFiles/changes', 'workspaceFiles/list', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/search', 'workspaceFiles/stat',
    'session/attachment', 'session/events', 'session/follow', 'session/observeEvent', 'session/observeProjections', 'session/observeState',
    'session/page', 'session/projections', 'session/state', 'session/wait',
    // 不改原会话的写：分叉出独立的新会话、标记已读、把误归档的会话恢复
    'session/fork', 'sessionStatus/mark', 'workspace/unarchiveSession',
]);
/** 这几个读方法会把会话恢复到内存里；会话不在内存时直接给空结果，不往下调 */
const EMPTY = {
    'fileReferences/list': [], 'sessionReferenceResolver/candidates': [], 'commands/list': [], 'agentPresets/composed': null, 'agentPresets/label': null, 'goals/get': undefined,
};
/** 归属最多查这么久，查不完按查不到处理 */
const LOOKUP_TIMEOUT_MS = 5000;
/** 上游按字段认 RemoteError（isDSHRemoteError + code），不看类，所以不用为它多加一个依赖 */
class Denied extends Error {
    isDSHRemoteError = true;
    code = 'remote-access/denied';
    details;
    constructor(message, action, reason) {
        super(message);
        this.name = 'RemoteError';
        this.details = { action, reason };
    }
}
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** 这次调用指向哪些会话 */
export function sessionIdsOf(args, lookupWires = []) {
    const ids = new Set();
    const add = (v) => { if (typeof v === 'string' && v)
        ids.add(v); };
    for (const wire of ['sessionId', 'agentId', 'childSessionId', ...lookupWires])
        add(args[wire]);
    for (const request of Object.values(args)) {
        if (!isObject(request))
            continue;
        // target：定时任务投递到哪个会话；address：会话或它的子 agent
        for (const holder of [request, request.address, request.target, isObject(request.patch) ? request.patch.target : undefined]) {
            if (isObject(holder)) {
                add(holder.sessionId);
                add(holder.childSessionId);
                add(holder.parentSessionId);
            }
        }
    }
    return [...ids];
}
/**
 * ownsAny：这些会话里有没有经 client-api 建的（已删除的也算）；查不了就抛错。
 * 要在 typertGateway 可用之后调用。
 */
export function guardWorkbench(ctx, ownsAny) {
    const service = ctx.get('typertGateway');
    const gateway = service?.[symbols.original] ?? service;
    if (!gateway || typeof gateway.prepareInvocation !== 'function') {
        ctx.logger.error('client-api: 这个版本的 dsh 没有 typertGateway.prepareInvocation，工作台上的用户会话只读没有生效');
        return;
    }
    const original = gateway.prepareInvocation;
    /** 会话本身，或它往上的父会话（子 agent）是用户会话。分叉出来的不往上找，它是独立的 */
    async function belongsToClient(ids) {
        const seen = new Set();
        let next = ids;
        while (next.length) {
            if (await ownsAny(next))
                return true;
            for (const id of next)
                seen.add(id);
            const parents = await Promise.all(next.map(parentOf));
            next = [...new Set(parents.filter((id) => id !== undefined && !seen.has(id)))];
        }
        return false;
    }
    async function parentOf(id) {
        const header = ctx.get('sessions')?.get(id)?.header ?? await storedHeader(id);
        return header?.origin === 'subagent' ? header.parentSession : undefined;
    }
    async function storedHeader(id) {
        const query = ctx.get('sessionQuery');
        if (!query)
            throw new Error('会话查询服务不可用');
        try {
            const env_1 = { stack: [], error: void 0, hasError: false };
            try {
                const observation = __addDisposableResource(env_1, await query.observeSession(id), false);
                return { origin: observation.header.origin, parentSession: observation.header.parentSession };
            }
            catch (e_1) {
                env_1.error = e_1;
                env_1.hasError = true;
            }
            finally {
                __disposeResources(env_1);
            }
        }
        catch (e) {
            if (e.code === 'SESSION_QUERY_SESSION_NOT_FOUND')
                return undefined;
            throw e;
        }
    }
    async function verdict(ids) {
        let timer;
        try {
            const late = new Promise((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('查询超时')); }, LOOKUP_TIMEOUT_MS); });
            return await Promise.race([belongsToClient(ids), late]) ? 'client' : 'other';
        }
        catch (e) {
            ctx.logger.warn('client-api: 查不到会话归属 session=%s: %s', ids.slice(0, 3).join(','), e instanceof Error ? e.message : String(e));
            return 'unknown';
        }
        finally {
            clearTimeout(timer);
        }
    }
    function lookupWires(endpoint) {
        const typert = ctx.get('typert');
        return (typert?.local.get(endpoint)?.parameters ?? [])
            .filter(p => p.lookup !== undefined && typert?.lookups.get(p.lookup)?.resource === 'session').map(p => p.wire);
    }
    /** 按工作区操作的方法（整组归档、移除、改名）：里面有用户会话就算。只调整显示顺序的不管 */
    function workspaceSessions(endpoint, args) {
        const id = endpoint.startsWith('workspace/') && endpoint !== 'workspace/insertBefore' && isObject(args.request) ? args.request.workspaceId : undefined;
        if (typeof id !== 'string')
            return [];
        const registry = ctx.get('workspaceRegistry');
        return [...registry?.get(id)?.sessionIds ?? []];
    }
    const guarded = async function (request, control) {
        const pass = (r = request) => original.call(this, r, control);
        const args = request.args;
        if (!isObject(args))
            return pass();
        const endpoint = request.namespace + '/' + request.method;
        const direct = sessionIdsOf(args, lookupWires(endpoint));
        const ids = direct.length ? direct : workspaceSessions(endpoint, args);
        if (!ids.length)
            return pass();
        if (READS.has(endpoint)) {
            const activates = endpoint === 'session/follow' && isObject(args.request) && args.request.activate === true;
            const resumes = Object.hasOwn(EMPTY, endpoint) && ids.every(id => !ctx.agents.get(id));
            if (!activates && !resumes || await verdict(ids) === 'other')
                return pass();
            if (activates)
                return pass({ ...request, args: { ...args, request: { ...args.request, activate: false } } });
            const descriptor = ctx.get('typert')?.local.get(endpoint);
            if (!descriptor)
                return pass();
            return { endpoint, descriptor, receiver: {}, args: [], method: () => EMPTY[endpoint], invocation: { signal: control.signal, close: async () => { } } };
        }
        const owner = await verdict(ids);
        if (owner === 'other')
            return pass();
        ctx.logger.warn('client-api: 工作台对用户会话的写操作已拒绝（%s）%s session=%s', owner === 'client' ? '用户会话' : '归属未知', endpoint, ids.slice(0, 3).join(','));
        throw owner === 'client'
            ? new Denied(READONLY_MESSAGE, endpoint, 'client-session-readonly')
            : new Denied(UNKNOWN_MESSAGE, endpoint, 'client-session-unknown');
    };
    ctx.effect(() => {
        const own = Object.hasOwn(gateway, 'prepareInvocation');
        gateway.prepareInvocation = guarded;
        return () => {
            if (gateway.prepareInvocation !== guarded)
                return;
            if (own)
                gateway.prepareInvocation = original;
            else
                delete gateway.prepareInvocation;
        };
    }, 'client-api.workbench-readonly');
}
