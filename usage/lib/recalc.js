#!/usr/bin/env node
/** 手动重算一段日期：node lib/recalc.js 2026-01-01 2026-01-31。改了业务归类或排除名单、补了流水之后用。 */
import { loadConfig } from "./config.js";
import { runJob } from "./job.js";
import { isDay } from "./logic.js";
import { UsageStore } from "./store.js";
const [from, to] = process.argv.slice(2);
if (!isDay(from) || !isDay(to) || from > to) {
    console.error('用法：node lib/recalc.js <起 YYYY-MM-DD> <止 YYYY-MM-DD>');
    process.exit(2);
}
const config = loadConfig(process.env, { forJob: true });
const store = new UsageStore(config.pg, config.schema);
try {
    await store.init();
    const r = await runJob(config, store, { from, to });
    console.log(r ? JSON.stringify(r) : '另一个统计任务正在跑，稍后再试');
    if (!r)
        process.exitCode = 1;
}
finally {
    await store.close();
}
