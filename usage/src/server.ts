#!/usr/bin/env node
/** 统计服务入口：node lib/server.js。启动时跑一次统计，之后定时跑；同一个进程提供看板页。配置见 src/config.ts。 */
import { loadConfig, type UsageConfig } from './config.ts'
import { createHttp } from './http.ts'
import { runJob } from './job.ts'
import { UsageStore } from './store.ts'

const log = (o: object): void => { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })) }
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const config: UsageConfig = (() => {
  try { return loadConfig(process.env) } catch (e) { log({ level: 'error', event: 'config_invalid', error: errText(e) }); return process.exit(2) }
})()
const store = new UsageStore(config.pg, config.schema, (e) => log({ level: 'warn', event: 'pg_idle_error', error: e.message }))
const http = createHttp(config, store, (e) => log({ level: 'error', event: 'http_error', error: errText(e) }))

let ready = false, running: Promise<void> | undefined
async function tick(): Promise<void> {
  const t0 = Date.now()
  try {
    if (!ready) { await store.init(); ready = true }
    const r = await runJob(config, store)
    log(r ? { event: 'job_done', ms: Date.now() - t0, ...r } : { event: 'job_skipped', reason: '另一个统计任务正在跑' })
  } catch (e) {
    log({ level: 'error', event: 'job_failed', ms: Date.now() - t0, error: errText(e) })
    if (ready) await store.recordRun(false, { error: errText(e) }).catch(() => {})
  }
}
const start = (): void => { running ??= tick().finally(() => { running = undefined }) }

http.listen(config.port, config.host, () => log({ event: 'listening', port: (http.address() as { port: number }).port, route: config.route }))
start()
const timer = setInterval(start, config.intervalMinutes * 60_000)
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    clearInterval(timer)
    http.close(); http.closeIdleConnections()
    // 统计在一个事务里，被打断也不会写一半；最多等 20 秒
    Promise.race([running ?? Promise.resolve(), new Promise((r) => setTimeout(r, 20_000))]).then(() => process.exit(0))
  })
}
