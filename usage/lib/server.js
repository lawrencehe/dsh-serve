#!/usr/bin/env node
/** 统计服务入口：node lib/server.js。启动时跑一次统计，之后定时跑；同一个进程提供看板页。配置见 src/config.ts。 */
import { loadConfig } from "./config.js";
import { createHttp } from "./http.js";
import { runJob } from "./job.js";
import { UsageStore } from "./store.js";
const log = (o) => { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); };
const errText = (e) => (e instanceof Error ? e.message : String(e));
const config = (() => {
    try {
        return loadConfig(process.env);
    }
    catch (e) {
        log({ level: 'error', event: 'config_invalid', error: errText(e) });
        return process.exit(2);
    }
})();
const store = new UsageStore(config.pg, config.schema, (e) => log({ level: 'warn', event: 'pg_idle_error', error: e.message }));
const http = createHttp(config, store, (e) => log({ level: 'error', event: 'http_error', error: errText(e) }));
let ready = false, running;
async function tick() {
    const t0 = Date.now();
    try {
        if (!ready) {
            await store.init();
            ready = true;
        }
        const r = await runJob(config, store);
        log(r ? { event: 'job_done', ms: Date.now() - t0, ...r } : { event: 'job_skipped', reason: '另一个统计任务正在跑' });
    }
    catch (e) {
        log({ level: 'error', event: 'job_failed', ms: Date.now() - t0, error: errText(e) });
        if (ready)
            await store.recordRun(false, { error: errText(e) }).catch(() => { });
    }
}
const start = () => { running ??= tick().finally(() => { running = undefined; }); };
http.listen(config.port, config.host, () => log({ event: 'listening', port: http.address().port, route: config.route }));
start();
const timer = setInterval(start, config.intervalMinutes * 60_000);
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
        clearInterval(timer);
        http.close();
        http.closeIdleConnections();
        // 统计在一个事务里，被打断也不会写一半；最多等 20 秒
        Promise.race([running ?? Promise.resolve(), new Promise((r) => setTimeout(r, 20_000))]).then(() => process.exit(0));
    });
}
