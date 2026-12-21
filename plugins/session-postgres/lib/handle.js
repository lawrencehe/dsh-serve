/**
 * 会话句柄、实时事件缓冲和进程内的写者登记。
 * 行为照 dsh 自带 JSONL 后端的 storage.ts（dsh-v0.3.0-rc.1，MIT），去掉了文件锁和半截尾巴修复。
 */
import { randomUUID } from 'node:crypto';
import { assertContiguous, materializeAppendBatch, SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionHandleClosedError, SessionOwnershipLostError, SessionPersistenceNotFoundError, SessionReadOnlyError, } from '@deepseek-ai/dsh-session-persistence';
const toError = (e) => e instanceof Error ? e : new Error(String(e));
export class PgSessionHandle {
    id;
    header;
    access;
    writer;
    storage;
    tracker;
    state;
    batchDelayMs;
    chain = Promise.resolve();
    closing;
    observed = 0;
    buffered = [];
    timer;
    paused = false;
    draining;
    lost = false;
    constructor(init) {
        this.storage = init.storage;
        this.tracker = init.tracker;
        this.id = init.header.id;
        this.header = init.header;
        this.access = init.access;
        this.state = init.state;
        this.batchDelayMs = init.batchDelayMs;
        this.writer = init.writer ?? randomUUID();
    }
    get inheritedEventCount() { return this.state.inheritedEventCount; }
    get closeCompletion() { return this.closing; }
    async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
        this.assertOpen('read');
        for (const [label, value] of [['offset', offset], ['length', length]]) {
            if (!Number.isSafeInteger(value) || value < 0)
                throw new TypeError(`read ${label} must be a non-negative safe integer, got ${String(value)}`);
        }
        options?.signal?.throwIfAborted();
        const primed = this.state.primed;
        if (primed !== undefined && offset === 0 && length >= primed.length) {
            this.state.primed = undefined;
            this.observed = Math.max(this.observed, primed.length);
            return { eventState: 'detached', events: primed };
        }
        if (this.tracker.pendingOf(this.id) !== undefined)
            return { eventState: 'detached', events: [] };
        const stored = await this.storage.readEvents(this.header, offset, length, options?.signal);
        if (stored === undefined) {
            // 创建者已关闭、从未落库的会话等于不存在
            throw new SessionPersistenceNotFoundError(this.id);
        }
        if (stored.eventCount < this.observed) {
            throw new Error(`session "${this.id}": stored log shrank below a previously observed prefix (${stored.eventCount} < ${this.observed})`);
        }
        this.observed = stored.eventCount;
        return { eventState: 'detached', events: stored.events };
    }
    async append(events, options) {
        this.assertOpen('append');
        // 排队之前就校验并复制，保证校验过的就是写进去的
        const batch = materializeAppendBatch(events);
        return this.run('append', async () => {
            options?.signal?.throwIfAborted();
            await this.persist(batch);
        });
    }
    flush(options) {
        return this.run('flush', async () => {
            options?.signal?.throwIfAborted();
            if (this.access !== 'write')
                throw new SessionReadOnlyError(this.id, 'flush');
            // append 返回时已经提交，这里只需保证空会话也落库
            if (!this.state.materialized)
                await this.write([]);
        });
    }
    close() {
        return this.closing ??= (async () => {
            let failure;
            for (;;) {
                try {
                    await this.drainLive();
                }
                catch (error) {
                    failure = error;
                    break;
                }
                await this.chain;
                if (this.buffered.length === 0)
                    break;
            }
            await this.chain;
            this.tracker.release(this, this.state.materialized);
            if (failure !== undefined)
                throw toError(failure);
        })();
    }
    [Symbol.asyncDispose]() { return this.close(); }
    /** 收下一条实时事件，最多攒 batchDelayMs 写一批 */
    enqueueLive(event, onBackgroundFailure) {
        this.buffered.push(structuredClone(event));
        if (this.timer !== undefined || this.paused)
            return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.drainLive().catch(onBackgroundFailure);
        }, this.batchDelayMs);
    }
    /** 立刻写完缓冲；失败时按原顺序保留，等下一次 flush 或 close 重试 */
    drainLive() {
        return this.draining ??= this.drain().finally(() => { this.draining = undefined; });
    }
    async drain() {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.paused = false;
        while (this.buffered.length > 0) {
            await this.enqueueChain(async () => {
                const batch = this.buffered.splice(0);
                try {
                    await this.persist(materializeAppendBatch(batch));
                }
                catch (error) {
                    this.buffered = batch.concat(this.buffered);
                    this.paused = true;
                    throw error;
                }
            });
        }
    }
    async persist(batch) {
        if (this.access !== 'write')
            throw new SessionReadOnlyError(this.id, 'append');
        if (batch.length === 0)
            return;
        assertContiguous(this.id, batch, this.state.cursor);
        await this.write(batch);
    }
    async write(batch) {
        if (this.lost)
            throw new SessionOwnershipLostError(this.id);
        try {
            await this.storage.persistBatch(this.header, batch, this.state, this.writer);
        }
        catch (error) {
            if (error instanceof SessionOwnershipLostError)
                this.lost = true;
            throw error;
        }
        this.state.materialized = true;
        this.state.cursor += batch.length;
        this.state.primed = undefined;
        this.observed = this.state.cursor;
        this.tracker.materialized(this.id);
    }
    enqueueChain(op) {
        const next = this.chain.then(op);
        this.chain = next.catch(() => { });
        return next;
    }
    async run(operation, op) {
        this.assertOpen(operation);
        return this.enqueueChain(async () => {
            this.assertOpen(operation);
            return op();
        });
    }
    assertOpen(operation) {
        if (this.closing !== undefined)
            throw new SessionHandleClosedError(this.id, operation);
    }
}
/** 进程内登记：每个会话一个写者、全部打开的句柄、已创建但还没落库的会话 */
export class Tracker {
    open = new Set();
    /** null 表示已占位、句柄还在构造 */
    writers = new Map();
    pending = new Map();
    counter = 0;
    registerCreated(header, inheritedEventCount) {
        if (this.writers.has(header.id))
            throw new SessionAlreadyExistsError(header.id);
        this.writers.set(header.id, null);
        this.pending.set(header.id, { header, inheritedEventCount, revision: `memory:${++this.counter}` });
    }
    claimWrite(id) {
        if (this.writers.has(id))
            throw new SessionAlreadyOwnedError(id);
        this.writers.set(id, null);
    }
    releaseClaim(id) { this.writers.delete(id); }
    pendingOf(id) { return this.pending.get(id); }
    pendingEntries() { return [...this.pending.entries()]; }
    materialized(id) { this.pending.delete(id); }
    closeCompletion(id) { return this.writers.get(id)?.closeCompletion; }
    adopt(handle) {
        this.open.add(handle);
        if (handle.access === 'write')
            this.writers.set(handle.id, handle);
        return handle;
    }
    release(handle, materialized) {
        this.open.delete(handle);
        if (handle.access !== 'write')
            return;
        this.writers.delete(handle.id);
        if (!materialized)
            this.pending.delete(handle.id);
    }
    async flushAll() {
        const errors = [];
        await Promise.all([...this.writers.values()].map(async (writer) => {
            if (writer === null)
                return;
            try {
                await writer.drainLive();
                await writer.flush();
            }
            catch (error) {
                // 正在关闭的句柄自己会写完
                if (!(error instanceof SessionHandleClosedError))
                    errors.push(error);
            }
        }));
        if (errors.length > 0)
            throw new AggregateError(errors, 'session-postgres flush failed');
    }
    async closeAll() {
        const results = await Promise.allSettled([...this.open].map(handle => handle.close()));
        const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
        if (errors.length > 0)
            throw new AggregateError(errors, 'session-postgres dispose failed');
    }
    /** dsh 不会替后端调 append：会话事件要自己接。返回的清理函数先摘监听，再写完并关闭全部句柄 */
    install(ctx) {
        const { writers } = this;
        const closeAll = () => this.closeAll();
        return ctx.effect(function* () {
            yield closeAll;
            yield ctx.on('session/event', (session, event) => {
                writers.get(session.id)?.enqueueLive(event, (error) => {
                    ctx.logger.warn(`session-postgres: background write for session "${session.id}" failed (buffered events retained): ${String(error)}`);
                });
            });
            yield ctx.on('session/flush', (session) => {
                const writer = writers.get(session.id);
                if (!writer)
                    return undefined;
                return (async () => {
                    await writer.drainLive();
                    await writer.flush();
                })();
            });
            yield ctx.on('session/disposed', (session) => {
                writers.get(session.id)?.close().catch((error) => {
                    ctx.logger.warn(`session-postgres: final drain for session "${session.id}" failed: ${String(error)}`);
                });
            });
        }, 'session-postgres live routing and open handles');
    }
}
