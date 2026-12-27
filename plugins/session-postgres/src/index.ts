/**
 * 会话（聊天记录）存 PostgreSQL：替换 dsh 自带的 session-persistence-jsonl，提供同一个 ctx.sessionPersistence。
 * 服务一加载就提供，连库在后台做并自动重试；连不上时新建、打开会话明确报错，绝不退化成只存内存（见 gate.ts）。
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { Gate } from './gate.ts'
import { Tracker } from './handle.ts'
import { importJsonl } from './import-jsonl.ts'
import { PgSessionPersistence } from './service.ts'
import { PgStore } from './store.ts'

export const name = 'dsh-serve-session-postgres'

export interface Config {
  host: string
  port: number
  database: string
  user: string
  /** 口令所在的环境变量名。名字要含 PASSWORD / SECRET / KEY / TOKEN，dsh 起 shell 等子进程时才会滤掉 */
  passwordEnv: string
  schema: string
  ssl: boolean
  poolMax: number
  connectTimeoutMs: number
  statementTimeoutMs: number
  /** 启动后这段时间内连不上库，操作先等着；超过后立刻报错（后台仍在重试） */
  startupGraceMs: number
  /** 实时事件最多攒多久写一批，与 dsh 自带后端一致 */
  batchDelayMs: number
  /** 本实例的名字，多实例时每个实例必须不同、重启后不变。留空读环境变量 DSH_SERVE_INSTANCE */
  instance?: string
  /** 正在回答的会话，每次写入后写入权再保留多久；期间别的实例接管不了。回答结束就释放，这个时长只兜底进程崩溃 */
  turnLeaseMs: number
  /** 填 JSONL 会话目录时，启动时把 PG 里还没有的会话搬进来 */
  importJsonlRoot?: string
}

export const Config: z<Config> = z.object({
  host: z.string().required(),
  port: z.natural().min(1).max(65535).default(5432),
  database: z.string().default('dsh_serve'),
  user: z.string().required(),
  passwordEnv: z.string().default('DSH_SERVE_SESSION_PG_PASSWORD'),
  schema: z.string().default('public'),
  ssl: z.boolean().default(false),
  poolMax: z.natural().min(1).default(10),
  connectTimeoutMs: z.natural().min(1).default(5000),
  statementTimeoutMs: z.natural().min(1).default(15000),
  startupGraceMs: z.natural().default(20000),
  batchDelayMs: z.natural().min(1).default(200),
  instance: z.string(),
  turnLeaseMs: z.natural().min(1).default(300_000),
  importJsonlRoot: z.string(),
}) as z<Config>

/** 没给实例名时大家都用这个名字：同名总能接管，等于没有租约（后打开的生效），单实例被强杀后重启不用等到期 */
const DEFAULT_INSTANCE = 'default'

export async function apply(ctx: Context, config: Config): Promise<void> {
  const store = new PgStore({
    ...config,
    // 和 client-api 的开关一样直接读环境变量：部署方覆盖 config 是整个替换，漏写会悄悄变成没有租约
    instance: config.instance || process.env.DSH_SERVE_INSTANCE || DEFAULT_INSTANCE,
    password: () => process.env[config.passwordEnv] ?? '',
    onIdleError: (error) => { ctx.logger.warn('session-postgres: 空闲连接断开：' + error.message) },
  })
  const init = async (): Promise<void> => {
    // 配置错误也走闸门：插件要是直接抛错退出，dsh 会在没有会话后端的情况下继续跑，聊天记录只存内存
    if (!/KEY|PASSWORD|SECRET|TOKEN/i.test(config.passwordEnv)) {
      throw new Error(`passwordEnv「${config.passwordEnv}」要含 PASSWORD / SECRET / KEY / TOKEN，否则 dsh 会把它带进 shell 子进程`)
    }
    if (!process.env[config.passwordEnv]) throw new Error(`环境变量 ${config.passwordEnv} 没有设置`)
    await store.init()
    if (config.importJsonlRoot) await runImport(ctx, store, config.importJsonlRoot)
  }
  let service!: Fiber
  ctx.effect(function* () {
    // 清理按相反顺序：先卸服务（等用它的插件退出），再写完并关闭句柄，最后停重试、关连接池
    yield () => store.close()
    const gate = new Gate(init, config.startupGraceMs, (error, next) => {
      ctx.logger.error(`session-postgres: 会话库没就绪，${next} ms 后重试；期间新建、打开会话会等待或报错：${error.message}`)
    })
    yield () => gate.stop()
    const tracker = new Tracker()
    let persistence: PgSessionPersistence | undefined
    // 句柄关闭时可能还有最后一批落库，要在它们之后把攒着的通知发出去
    yield () => { persistence?.drainFlushed() }
    yield tracker.install(ctx)
    service = ctx.plugin({
      name: 'dsh-serve-session-postgres-service',
      apply(serviceCtx: Context) {
        persistence = new PgSessionPersistence(serviceCtx, store, gate, tracker, config.batchDelayMs, (message) => { ctx.logger.warn(message) },
          `${config.host}:${config.port}/${config.database}/${config.schema}`)
      },
    })
    yield service.dispose
  }, 'session-postgres resources')
  await service.await()
}

async function runImport(ctx: Context, store: PgStore, root: string): Promise<void> {
  let source!: JsonlSessionPersistence
  // 隔离出来的上下文：旧后端只当读取器，不占用 ctx.sessionPersistence
  const reader = ctx.plugin({
    name: 'dsh-serve-session-postgres-import',
    apply(inner: Context) { source = new JsonlSessionPersistence(inner.isolate('sessionPersistence'), { root }) },
  })
  await reader.await()
  try {
    const result = await importJsonl(source, store)
    ctx.logger.info(`session-postgres: 导入 JSONL 会话 ${result.imported} 个，已存在跳过 ${result.skipped} 个，失败 ${result.failed.length} 个`)
    for (const { id, error } of result.failed) ctx.logger.warn(`session-postgres: 会话 ${id} 导入失败：${error}`)
  } finally {
    await reader.dispose()
  }
}
