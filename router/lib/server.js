#!/usr/bin/env node
/** 路由组件入口：node lib/server.js。配置全部来自环境变量，见 src/config.ts 和 docs/DSH-Serve.md「用户路由」。 */
import { loadConfig } from "./config.js";
import { jsonLog, Router, errText } from "./router.js";
import { RouteStore } from "./store.js";
const config = (() => {
    try {
        return loadConfig(process.env);
    }
    catch (e) {
        jsonLog({ level: 'error', event: 'config_invalid', error: errText(e) });
        return process.exit(2);
    }
})();
const store = new RouteStore(config.pg, { onIdleError: (e) => jsonLog({ level: 'warn', event: 'pg_idle_error', error: e.message }) });
const router = new Router(config, store);
await router.listen();
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => { router.shutdown().then(() => process.exit(0), () => process.exit(1)); });
}
