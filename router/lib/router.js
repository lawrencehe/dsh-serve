/**
 * 用户路由：校验 Bearer key → 读 X-User-Id → 查路由（缓存 → 库，没有就分配）→ 把请求原样转给该用户所在的 dsh 实例。
 * 只看请求头，不解析请求体；请求体和响应都按流转发，SSE 不缓冲。设计见 docs/DSH-Serve.md「用户路由」。
 */
import http, {} from 'node:http';
import https from 'node:https';
import { RouteCache, bearerMatches, capacityStatus, errorBody, forwardHeaders, instanceBase, isClientApiPath, isInactive, isStaticPath, logPath, seenDue, userIdOf, } from "./logic.js";
/** 每行一个 JSON，写标准输出 */
export const jsonLog = (fields) => { process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...fields }) + '\n'); };
class Reject extends Error {
    status;
    code;
    headers;
    constructor(status, code, message, headers = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.headers = headers;
    }
}
export class Router {
    server;
    cache;
    agent = new http.Agent({ keepAlive: false });
    agentTls = new https.Agent({ keepAlive: false });
    initialized = false;
    shuttingDown = false;
    inflight = 0;
    lastLevel = 'ok';
    lastAlertAt = 0;
    /** 无用户的静态接口转给谁：实例列表的缓存，库连不上时用上一次的 */
    instances = [];
    rotate = 0;
    timers = [];
    /** 后台探库的结果：undefined 还没探过；/readyz 和取路由都只读它，不在请求里同步等库 */
    dbOk;
    probing = false;
    /** 上次核对缓存时库的时钟 */
    syncedAt;
    syncing = false;
    config;
    store;
    log;
    constructor(config, store, log = jsonLog) {
        this.config = config;
        this.store = store;
        this.log = log;
        this.cache = new RouteCache(config.cacheSeconds * 1000);
        this.server = http.createServer({
            requestTimeout: config.requestTimeoutMs,
            headersTimeout: config.headersTimeoutMs,
            keepAliveTimeout: config.keepAliveTimeoutMs,
        }, (req, res) => { void this.handle(req, res); });
        // 服务端不设空闲超时（Node 默认就是 0）：长回答中间可能很久没有字节
        this.server.timeout = 0;
    }
    async listen() {
        await new Promise((resolve) => this.server.listen(this.config.port, this.config.host, resolve));
        const address = this.server.address();
        const port = typeof address === 'object' && address ? address.port : this.config.port;
        this.log({ level: 'info', event: 'listening', host: this.config.host, port });
        void this.initLoop();
        void this.probeDb();
        this.timers.push(setInterval(() => { void this.periodic(); }, this.config.checkSeconds * 1000).unref());
        this.timers.push(setInterval(() => { void this.probeDb(); }, this.config.probeSeconds * 1000).unref());
        // move 至少等一个缓存周期，每个周期核对两次：迁完之前每个副本都已经知道
        this.timers.push(setInterval(() => { void this.syncCache(); }, Math.max(500, this.config.cacheSeconds * 500)).unref());
        return port;
    }
    /** 建表；库没起来就每 2 秒重试，期间新用户返回 503、/readyz 不就绪 */
    async initLoop() {
        for (let attempt = 1; !this.shuttingDown; attempt += 1) {
            try {
                await this.store.init();
                this.syncedAt = (await this.store.changedRoutes()).now; // 这时缓存还是空的，从现在开始核对就不会漏
                this.initialized = true;
                this.log({ level: 'info', event: 'store_ready' });
                await this.periodic();
                return;
            }
            catch (e) {
                if (attempt === 1 || attempt % 30 === 0)
                    this.log({ level: 'warn', event: 'store_init_failed', attempt, error: errText(e) });
                await new Promise((r) => setTimeout(r, 2000));
            }
        }
    }
    /**
     * 探库：SELECT 1，超过 probeTimeoutMs 就算不通。库「黑洞」（连得上但不回包、或建连一直挂着）时，
     * 不能让 /readyz 跟着等（就绪探针默认 1 秒超时，会把所有副本一起摘掉）。上一次还没结束就跳过这一轮。
     */
    async probeDb() {
        if (this.probing || this.shuttingDown)
            return;
        this.probing = true;
        let timer;
        try {
            const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('probe timeout')), this.config.probeTimeoutMs); });
            await Promise.race([this.store.ping(), timeout]);
            this.setDb(true);
        }
        catch (e) {
            this.setDb(false, e);
        }
        finally {
            clearTimeout(timer);
            this.probing = false;
        }
    }
    /**
     * 用库里的改动核对缓存。过期的条目要留到库断的时候用，可是用户迁走以后不一定再发请求，
     * 不核对的话，库一断就会把他转回旧实例。失败不要紧，下次从上次成功的时刻接着看。
     */
    async syncCache() {
        if (this.syncing || !this.initialized || this.dbOk === false)
            return;
        this.syncing = true;
        try {
            const { now, routes } = await this.store.changedRoutes(this.syncedAt);
            this.cache.reconcile(routes, Date.now());
            this.syncedAt = now;
        }
        catch { /* 库不通由探库记日志 */ }
        finally {
            this.syncing = false;
        }
    }
    setDb(ok, e) {
        if (ok !== this.dbOk)
            this.log(ok ? { level: 'info', event: 'store_up' } : { level: 'warn', event: 'store_down', error: errText(e) });
        this.dbOk = ok;
    }
    async periodic() {
        if (!this.initialized)
            return;
        try {
            this.instances = await this.store.instances();
            await this.checkCapacity('periodic');
        }
        catch (e) {
            this.log({ level: 'warn', event: 'periodic_failed', error: errText(e) });
        }
    }
    /** 容量告警：low 预警、full 升级；同一级别每分钟最多一条 */
    async checkCapacity(trigger, assigned) {
        const loads = await this.store.loads(this.config.activeDays);
        const status = capacityStatus(loads, this.config.alertRatio);
        if (assigned) {
            const target = loads.find((l) => l.instance === assigned.instance);
            // 分到的实例已超过容量：照分，不拒绝，升级告警
            if (target && target.active > target.capacity) {
                this.log({ level: 'error', event: 'capacity_exceeded', instance: target.instance, active: target.active, capacity: target.capacity, user: assigned.user, message: '新用户分到了已满的实例，要加实例或迁移用户' });
            }
        }
        const now = Date.now();
        if (status.level !== 'ok' && (status.level !== this.lastLevel || now - this.lastAlertAt > 60_000)) {
            const level = status.level === 'low' ? 'warn' : 'error';
            const event = status.level === 'low' ? 'capacity_low' : status.level === 'full' ? 'capacity_full' : 'no_open_instance';
            this.log({ level, event, trigger, remaining: status.remaining, capacity: status.capacity, active: status.active, alertRatio: this.config.alertRatio, activeDays: this.config.activeDays });
            this.lastAlertAt = now;
        }
        else if (status.level === 'ok' && this.lastLevel !== 'ok') {
            this.log({ level: 'info', event: 'capacity_ok', remaining: status.remaining, capacity: status.capacity });
        }
        this.lastLevel = status.level;
    }
    /** 关闭：不再接新连接、/readyz 返回 503，等在途请求结束（最多 shutdownSeconds） */
    async shutdown() {
        if (this.shuttingDown)
            return;
        this.shuttingDown = true;
        for (const t of this.timers)
            clearInterval(t);
        this.log({ level: 'info', event: 'shutting_down', inflight: this.inflight });
        const closed = new Promise((r) => this.server.close(() => r()));
        const deadline = Date.now() + this.config.shutdownSeconds * 1000;
        while (this.inflight > 0 && Date.now() < deadline) {
            this.server.closeIdleConnections();
            await new Promise((r) => setTimeout(r, 200));
        }
        if (this.inflight > 0)
            this.log({ level: 'warn', event: 'shutdown_timeout', inflight: this.inflight });
        this.server.closeAllConnections();
        await closed;
        await this.store.close().catch(() => { });
        this.log({ level: 'info', event: 'stopped' });
    }
    send(res, status, code, message, headers = {}) {
        if (res.headersSent) {
            res.destroy();
            return;
        }
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify(errorBody(status, code, message)));
    }
    async handle(req, res) {
        const t0 = Date.now();
        const path = logPath(req.url);
        if (path === '/healthz') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
        }
        if (path === '/readyz') {
            await this.ready(res);
            return;
        }
        const entry = { level: 'info', event: 'request', method: req.method, path, user: null, instance: null };
        this.inflight += 1;
        res.on('close', () => {
            this.inflight -= 1;
            entry.status = res.statusCode;
            entry.ms = Date.now() - t0;
            if (!res.writableFinished)
                entry.aborted = true;
            this.log(entry);
        });
        try {
            if (!isClientApiPath(req.url))
                throw new Reject(404, 'not_found', 'not found');
            if (!bearerMatches(req.headers.authorization, this.config.apiKey))
                throw new Reject(401, 'unauthorized', 'Access token is invalid');
            const parsed = userIdOf(req.headers);
            if ('invalid' in parsed)
                throw new Reject(400, 'invalid_user', parsed.invalid);
            const user = parsed.user;
            if (!user) {
                if (!isStaticPath(req.method, req.url))
                    throw new Reject(400, 'missing_user', 'X-User-Id is required');
                await this.forwardAny(req, res, entry);
                return;
            }
            entry.user = user;
            const instance = await this.resolve(user);
            entry.instance = instance;
            const base = instanceBase(instance, this.config.instanceUrl, this.config.instanceUrls);
            if (!base)
                throw new Reject(503, 'instance_unavailable', '实例没有配置地址：' + instance);
            await this.forward(req, res, base);
        }
        catch (e) {
            if (e instanceof Reject) {
                entry.code = e.code;
                if (e.status >= 500)
                    entry.level = 'warn';
                this.send(res, e.status, e.code, e.message, e.headers);
                req.resume();
            }
            else {
                entry.level = 'error';
                entry.error = errText(e);
                this.send(res, 500, 'internal', 'router error');
                req.resume();
            }
        }
    }
    /** 只读后台探库的结果，立即返回 */
    async ready(res) {
        const db = this.dbOk === true;
        const ok = !this.shuttingDown && ((db && this.initialized) || this.cache.size > 0);
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ready: ok, db, initialized: this.initialized, cached: this.cache.size, shuttingDown: this.shuttingDown }));
    }
    /** 用户 → 实例名。只有 active 的路由进缓存；库连不上时用缓存里过期的条目 */
    async resolve(user) {
        const now = Date.now();
        const cached = this.cache.get(user, now);
        if (cached?.fresh) {
            this.maybeTouch(user, cached.route.seenAt, now);
            return cached.route.instance;
        }
        // 后台探到库不通：有缓存就直接用，不再让每个请求等满连库超时
        if (cached && this.dbOk === false) {
            this.log({ level: 'warn', event: 'store_unavailable_using_cache', user, instance: cached.route.instance, error: 'probe: store down' });
            return cached.route.instance;
        }
        try {
            if (!this.initialized)
                throw new Error('路由表还没建好');
            let route = await this.store.lookup(user);
            if (route?.state === 'moving') {
                this.cache.delete(user);
                throw new Reject(503, 'user_migrating', '该用户正在迁移到别的实例，请稍后重试', { 'retry-after': String(this.config.retryAfterSeconds) });
            }
            if (route && this.config.reassignInactive && isInactive(route.lastSeenAt, now, this.config.activeDays)) {
                const from = route.instance;
                route = await this.store.reassignInactive(user, from, this.config.activeDays) ?? route;
                if (route.instance !== from)
                    this.log({ level: 'info', event: 'reassigned_inactive', user, from, to: route.instance });
            }
            if (!route) {
                const { route: assigned, created } = await this.store.assign(user, this.config.activeDays);
                if (!assigned) {
                    await this.checkCapacity('assign').catch(() => { });
                    throw new Reject(503, 'no_open_instance', '没有接新用户的实例（全部是 closed / draining），请先开一个实例');
                }
                if (assigned.state === 'moving')
                    throw new Reject(503, 'user_migrating', '该用户正在迁移到别的实例，请稍后重试', { 'retry-after': String(this.config.retryAfterSeconds) });
                route = assigned;
                if (created) {
                    this.log({ level: 'info', event: 'assigned', user, instance: route.instance });
                    void this.checkCapacity('assign', { instance: route.instance, user }).catch((e) => this.log({ level: 'warn', event: 'capacity_check_failed', error: errText(e) }));
                }
            }
            this.cache.set(user, route.instance, route.lastSeenAt, now);
            this.maybeTouch(user, route.lastSeenAt, now);
            return route.instance;
        }
        catch (e) {
            if (e instanceof Reject)
                throw e;
            const kept = this.cache.get(user, now); // 重新取：等库的时候可能刚核对过
            if (kept) {
                this.log({ level: 'warn', event: 'store_unavailable_using_cache', user, instance: kept.route.instance, error: errText(e) });
                return kept.route.instance;
            }
            this.log({ level: 'warn', event: 'store_unavailable', user, error: errText(e) });
            throw new Reject(503, 'route_unavailable', '路由表暂时不可用，请稍后重试', { 'retry-after': String(this.config.retryAfterSeconds) });
        }
    }
    /** last_seen_at 低频更新，失败不影响请求 */
    maybeTouch(user, seenAt, now) {
        if (!seenDue(seenAt, now, this.config.seenSeconds))
            return;
        const cached = this.cache.get(user, now);
        if (cached)
            cached.route.seenAt = now; // 先记上，免得同一用户的并发请求一起写
        this.store.touch(user, this.config.seenSeconds).catch((e) => {
            if (cached)
                cached.route.seenAt = seenAt;
            this.log({ level: 'warn', event: 'touch_failed', user, error: errText(e) });
        });
    }
    /** 静态接口：按顺序轮流试各个实例，连不上就换下一个（只用于没有请求体的 GET / HEAD） */
    async forwardAny(req, res, entry) {
        if (this.instances.length === 0) {
            try {
                this.instances = await this.store.instances();
            }
            catch { /* 用空列表 */ }
        }
        const names = [...this.instances].sort((a, b) => Number(a.state !== 'open') - Number(b.state !== 'open')).map((i) => i.instance);
        for (const name of Object.keys(this.config.instanceUrls))
            if (!names.includes(name))
                names.push(name);
        const start = this.rotate++ % Math.max(1, names.length);
        const order = [...names.slice(start), ...names.slice(0, start)];
        for (const instance of order) {
            const base = instanceBase(instance, this.config.instanceUrl, this.config.instanceUrls);
            if (!base)
                continue;
            entry.instance = instance;
            if (await this.forward(req, res, base, { quietConnectError: true }))
                return;
        }
        throw new Reject(503, 'instance_unavailable', '没有可用的实例');
    }
    /**
     * 转发。返回 false 表示没连上（还没向客户端写任何东西）；quietConnectError 为 false 时直接回 503。
     * 客户端断开时同时断开上游；上游中途断开时同时断开客户端。
     */
    forward(req, res, base, { quietConnectError = false } = {}) {
        return new Promise((resolve) => {
            const target = new URL(req.url ?? '/', base + '/');
            const upstreamPath = new URL(base).pathname.replace(/\/$/, '') + (req.url ?? '/');
            const tls = target.protocol === 'https:';
            const up = (tls ? https : http).request({
                protocol: target.protocol, hostname: target.hostname, port: target.port || (tls ? 443 : 80),
                method: req.method, path: upstreamPath, headers: forwardHeaders(req.rawHeaders, target.host),
                agent: tls ? this.agentTls : this.agent,
            });
            let connected = false, settled = false;
            const done = (v) => { if (!settled) {
                settled = true;
                resolve(v);
            } };
            const timer = setTimeout(() => { if (!connected)
                up.destroy(Object.assign(new Error('connect timeout'), { code: 'ECONNTIMEOUT' })); }, this.config.connectTimeoutMs);
            up.on('socket', (socket) => {
                if (!socket.connecting) {
                    connected = true;
                    clearTimeout(timer);
                    return;
                }
                socket.once(tls ? 'secureConnect' : 'connect', () => { connected = true; clearTimeout(timer); });
            });
            up.on('response', (upRes) => {
                clearTimeout(timer);
                const headers = forwardHeaders(upRes.rawHeaders);
                res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, headers);
                res.flushHeaders();
                upRes.pipe(res);
                upRes.on('error', () => res.destroy());
                upRes.on('aborted', () => res.destroy());
                upRes.on('end', () => done(true));
            });
            up.on('error', (e) => {
                clearTimeout(timer);
                if (res.headersSent) {
                    res.destroy();
                    done(true);
                    return;
                }
                // 客户端已经走了（res 关闭）才算没人要结果；req.destroyed 不能用：请求体读完后 Node 会自动把 req 标成 destroyed
                if (res.destroyed || res.writableEnded) {
                    done(true);
                    return;
                }
                // 请求体已经开始往上游送了就不能换实例重试
                if (quietConnectError && !connected) {
                    done(false);
                    return;
                }
                this.send(res, 503, 'instance_unavailable', '用户所在的实例暂时连不上：' + (e.code ?? e.message));
                req.resume();
                done(true);
            });
            // 客户端断开（回答没收完）：断开上游，和客户端直连 dsh 时 dsh 看到的一样
            res.on('close', () => { if (!res.writableFinished)
                up.destroy(); done(true); });
            // 没有请求体的请求直接结束（静态接口重试时 req 已经读完，不能再 pipe）
            const hasBody = req.headers['content-length'] !== undefined ? req.headers['content-length'] !== '0' : req.headers['transfer-encoding'] !== undefined;
            if (hasBody)
                req.pipe(up);
            else {
                up.end();
                req.resume();
            }
        });
    }
}
export const errText = (e) => e instanceof Error ? e.message : String(e);
