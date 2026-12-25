/** 统计服务的配置：全部来自环境变量。前缀 DSH_SERVE_USAGE_；库地址和信任头沿用 dsh 容器那一组变量名。 */
function num(env, name, fallback, min, max) {
    const raw = env[name]?.trim();
    if (!raw)
        return fallback;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < min || v > max)
        throw new Error(`环境变量 ${name} 不合法：${raw}（应在 ${min}～${max} 之间）`);
    return v;
}
export function parseBizRules(raw) {
    if (!raw?.trim())
        return [];
    let v;
    try {
        v = JSON.parse(raw);
    }
    catch {
        throw new Error('DSH_SERVE_USAGE_BIZ_RULES 不是合法的 JSON');
    }
    const ok = Array.isArray(v) && v.every((r) => r && typeof r.name === 'string' && r.name && Array.isArray(r.prefixes) && r.prefixes.length && r.prefixes.every((p) => typeof p === 'string' && p));
    if (!ok)
        throw new Error('DSH_SERVE_USAGE_BIZ_RULES 应为 [{"name": "业务名", "prefixes": ["工具名前缀"]}]');
    return v.map(({ name, prefixes }) => ({ name, prefixes }));
}
export function loadConfig(env, { forJob = false } = {}) {
    const missing = [];
    const need = (name) => { const v = env[name]?.trim() ?? ''; if (!v)
        missing.push(name); return v; };
    const pg = {
        host: need('DSH_SERVE_SESSION_PG_HOST'),
        port: num(env, 'DSH_SERVE_SESSION_PG_PORT', 5432, 1, 65535),
        database: env.DSH_SERVE_SESSION_PG_DATABASE?.trim() || 'dsh_serve',
        user: need('DSH_SERVE_USAGE_PG_USER'),
        password: need('DSH_SERVE_USAGE_PG_PASSWORD'),
    };
    const proxyKey = forJob ? '' : need('DSH_SERVE_PROXY_KEY');
    const logRoot = need('DSH_SERVE_USAGE_LOG_ROOT');
    if (missing.length)
        throw new Error('缺少环境变量：' + missing.join('、'));
    if (!forJob && proxyKey.length < 32)
        throw new Error('DSH_SERVE_PROXY_KEY 至少 32 字符');
    const schema = env.DSH_SERVE_USAGE_SCHEMA?.trim() || 'dsh_usage';
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema))
        throw new Error('DSH_SERVE_USAGE_SCHEMA 只能用小写字母、数字、下划线：' + schema);
    const route = '/' + (env.DSH_SERVE_USAGE_ROUTE?.trim() || '/usage').replace(/^\/+|\/+$/g, '');
    if (route === '/')
        throw new Error('DSH_SERVE_USAGE_ROUTE 不能是根路径');
    return {
        host: env.DSH_SERVE_USAGE_HOST?.trim() || '0.0.0.0',
        port: num(env, 'DSH_SERVE_USAGE_PORT', 8080, 0, 65535),
        route, proxyKey, pg, schema, logRoot,
        excludePrefixes: (env.DSH_SERVE_USAGE_EXCLUDE_PREFIXES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        bizRules: parseBizRules(env.DSH_SERVE_USAGE_BIZ_RULES),
        intervalMinutes: num(env, 'DSH_SERVE_USAGE_INTERVAL_MINUTES', 60, 1, 1440),
        recalcDays: num(env, 'DSH_SERVE_USAGE_RECALC_DAYS', 3, 1, 366),
        pairSeconds: num(env, 'DSH_SERVE_USAGE_PAIR_SECONDS', 10, 1, 600),
        pairWarnRatio: num(env, 'DSH_SERVE_USAGE_PAIR_WARN_RATIO', 0.9, 0, 1),
    };
}
