/**
 * 路由组件的配置：全部来自环境变量，不读文件。前缀 DSH_SERVE_ROUTER_；库和 Bearer key 沿用 dsh 容器那一组变量名（同一个库、同一个 key）。
 */
function num(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '')
        return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max)
        throw new Error(`环境变量 ${name} 不合法：${raw}（应在 ${min}～${max} 之间）`);
    return value;
}
function bool(env, name, fallback) {
    const raw = env[name]?.trim();
    if (!raw)
        return fallback;
    if (['1', 'true', 'yes'].includes(raw))
        return true;
    if (['0', 'false', 'no'].includes(raw))
        return false;
    throw new Error(`环境变量 ${name} 不合法：${raw}（应为 0 或 1）`);
}
export function parseInstanceUrls(raw) {
    if (!raw || !raw.trim())
        return {};
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 不是合法的 JSON：' + raw);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 应为 {"实例名": "http://…"}');
    const out = {};
    for (const [name, url] of Object.entries(parsed)) {
        if (typeof url !== 'string' || !/^https?:\/\//.test(url))
            throw new Error('DSH_SERVE_ROUTER_INSTANCE_URLS 里 ' + name + ' 的地址不合法：' + String(url));
        out[name] = url.replace(/\/+$/, '');
    }
    return out;
}
/** 只读管理脚本（route.sh）用得到的部分时，不要求 Bearer key 和实例地址 */
export function loadConfig(env, { forAdmin = false } = {}) {
    const missing = [];
    const need = (name) => { const v = env[name]?.trim() ?? ''; if (!v)
        missing.push(name); return v; };
    const apiKey = forAdmin ? (env.DSH_SERVE_CLIENT_API_KEY?.trim() ?? '') : need('DSH_SERVE_CLIENT_API_KEY');
    if (/[\r\n]/.test(apiKey))
        throw new Error('DSH_SERVE_CLIENT_API_KEY 中间带换行');
    const pg = {
        host: need('DSH_SERVE_SESSION_PG_HOST'),
        port: num(env, 'DSH_SERVE_SESSION_PG_PORT', 5432, { min: 1, max: 65535 }),
        database: env.DSH_SERVE_SESSION_PG_DATABASE?.trim() || 'dsh_serve',
        user: need('DSH_SERVE_SESSION_PG_USER'),
        password: need('DSH_SERVE_SESSION_PG_PASSWORD'),
    };
    const instanceUrl = env.DSH_SERVE_ROUTER_INSTANCE_URL?.trim() ?? '';
    const instanceUrls = parseInstanceUrls(env.DSH_SERVE_ROUTER_INSTANCE_URLS);
    if (instanceUrl && !instanceUrl.includes('{instance}'))
        throw new Error('DSH_SERVE_ROUTER_INSTANCE_URL 里要有 {instance} 占位：' + instanceUrl);
    if (!forAdmin && !instanceUrl && Object.keys(instanceUrls).length === 0)
        missing.push('DSH_SERVE_ROUTER_INSTANCE_URL 或 DSH_SERVE_ROUTER_INSTANCE_URLS');
    if (missing.length)
        throw new Error('缺少环境变量：' + missing.join('、'));
    return {
        host: env.DSH_SERVE_ROUTER_HOST?.trim() || '0.0.0.0',
        port: num(env, 'DSH_SERVE_ROUTER_PORT', 8080, { min: 0, max: 65535 }),
        apiKey,
        pg,
        instanceUrl: instanceUrl.replace(/\/+$/, ''),
        instanceUrls,
        cacheSeconds: num(env, 'DSH_SERVE_ROUTER_CACHE_SECONDS', 10, { min: 0, max: 3600 }),
        alertRatio: num(env, 'DSH_SERVE_ROUTER_ALERT_RATIO', 0.2, { min: 0, max: 1 }),
        activeDays: num(env, 'DSH_SERVE_ROUTER_ACTIVE_DAYS', 30, { min: 1, max: 3650 }),
        reassignInactive: bool(env, 'DSH_SERVE_ROUTER_REASSIGN_INACTIVE', false),
        seenSeconds: num(env, 'DSH_SERVE_ROUTER_SEEN_SECONDS', 3600, { min: 0 }),
        checkSeconds: num(env, 'DSH_SERVE_ROUTER_CHECK_SECONDS', 300, { min: 1 }),
        probeSeconds: num(env, 'DSH_SERVE_ROUTER_PROBE_SECONDS', 5, { min: 1, max: 3600 }),
        probeTimeoutMs: num(env, 'DSH_SERVE_ROUTER_PROBE_TIMEOUT_MS', 2000, { min: 100, max: 60000 }),
        retryAfterSeconds: num(env, 'DSH_SERVE_ROUTER_RETRY_AFTER', 5, { min: 1 }),
        connectTimeoutMs: num(env, 'DSH_SERVE_ROUTER_CONNECT_TIMEOUT_MS', 5000, { min: 100 }),
        requestTimeoutMs: num(env, 'DSH_SERVE_ROUTER_REQUEST_TIMEOUT_MS', 0),
        headersTimeoutMs: num(env, 'DSH_SERVE_ROUTER_HEADERS_TIMEOUT_MS', 60000, { min: 1000 }),
        keepAliveTimeoutMs: num(env, 'DSH_SERVE_ROUTER_KEEPALIVE_TIMEOUT_MS', 75000),
        shutdownSeconds: num(env, 'DSH_SERVE_ROUTER_SHUTDOWN_SECONDS', 300, { min: 0 }),
        defaultCapacity: num(env, 'DSH_SERVE_ROUTER_DEFAULT_CAPACITY', 200, { min: 1 }),
    };
}
