/** 业务日志接口的类型。实现在 app-log.js，说明见 README「业务日志」。接口只加不改，保持向后兼容。 */

export interface LogFields {
  /** 会话号，工具里是 exec.agent.id。不传的话这条日志进不了会话时间线 */
  sessionId?: string
  /** 给人看的一句话 */
  msg?: string
  /** Error 或任意值，自动取名称、信息、错误码、堆栈、cause */
  error?: unknown
  /** 平时不用传：按会话号自动查。只有还没有会话时才自己给 */
  user?: string
  /** 一次请求的编号，还没有会话号时用它串起来 */
  reqId?: string
  /** 上游传来的链路编号 */
  traceId?: string
  /** 其余的进 data。不要放对话全文、整份业务数据、口令和个人信息 */
  [key: string]: unknown
}

/** 任何方法都不抛错、不返回 Promise、不等写盘 */
export interface AppLogger {
  debug(event: string, fields?: LogFields): void
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
  /** 绑定公共字段，返回新的 logger */
  with(fields: LogFields): AppLogger
}

/** 用的时候 ctx.get('dshServeLog') 现取，不要写进插件顶层的 inject，也不要存起来 */
export interface DshServeLog {
  logger(plugin: string, module?: string): AppLogger
}

export declare const name: 'dsh-serve-ops-log'
export declare const ISSUES_PATH: string
export declare function apply(ctx: unknown, config?: Record<string, unknown>): void
