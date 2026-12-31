/**
 * 对话请求的收发记录：每次提问记「收到」和一条结局（被拒绝 / 结束），用来判断问题出在 dsh 里还是它前面。
 * 写到业务日志（ops-log 0.5.0 起提供的服务 dshServeLog）；没装或版本旧时什么都不做。不记提问和回答的正文。
 * 站在回答流程上：任何一步都不抛错、不等待。
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

type Fields = Record<string, unknown>
type Level = 'info' | 'warn' | 'error'
interface AppLogger { info(event: string, fields?: Fields): void; warn(event: string, fields?: Fields): void; error(event: string, fields?: Fields): void }

export interface TurnResult {
  sessionId: string
  messageId: string
  /** 正文字数和组件数；都是 0 就是空白回答 */
  chars: number
  components: number
  /** 用户点了停止 */
  stopped: boolean
  /** 这一轮出的错。已经有部分内容时接口按正常结束返回，这里仍记成出错 */
  error?: unknown
  /** dsh 给的结束原因（completed / aborted / max-tokens 等） */
  reason?: string
}

export interface ChatLog {
  received(fields: { user: string; sessionId: string; chars: number; files: number; streaming: boolean }): void
  rejected(status: number, code: string): void
  finished(result: TurnResult): void
  /** 没走到正常结束就出错了（建会话失败、存储不通等）。stopping：服务正在停，这时的错误是停止造成的，不算故障 */
  failed(error: unknown, status: number, at?: { sessionId?: string; stopping?: boolean }): void
}

const TRACE = /^[A-Za-z0-9-]{1,64}$/

export function startChatLog(ctx: Context, req: IncomingMessage, res: ServerResponse): ChatLog {
  const t0 = Date.now()
  const header = req.headers['x-trace-id']
  let base: Fields = { reqId: randomUUID(), ...(typeof header === 'string' && TRACE.test(header) ? { traceId: header } : {}) }
  let done = false
  let goneAt: number | undefined
  res.once('close', () => { if (!res.writableFinished) goneAt = Date.now() })

  const write = (level: Level, event: string, fields: Fields): void => {
    try {
      const service = ctx.get('dshServeLog' as never) as { logger(plugin: string, module?: string): AppLogger } | undefined
      service?.logger('client-api', 'chat')[level](event, { ...base, ...fields })
    } catch { /* 日志不能影响回答 */ }
  }
  /** 每个请求只有一条结局 */
  const settle = (level: Level, event: string, fields: Fields): void => {
    if (done) return
    done = true
    write(level, event, { ms: Date.now() - t0, ...fields })
  }

  return {
    received({ user, sessionId, ...rest }) {
      base = { ...base, user }
      write('info', 'chat.received', { ...(sessionId ? { sessionId } : {}), ...rest })
    },
    rejected(status, code) { settle('warn', 'chat.rejected', { status, code }) },
    failed(error, status, { sessionId, stopping = false } = {}) {
      settle(stopping ? 'warn' : 'error', 'chat.finished', { outcome: stopping ? 'interrupted' : 'error', status, error, ...(sessionId ? { sessionId } : {}) })
    },
    finished({ error, stopped, reason, ...r }) {
      const conclude = (): void => {
        const empty = r.chars === 0 && r.components === 0
        const gone = goneAt === undefined ? {} : { disconnectedMs: goneAt - t0 }
        const common = { ...r, ...(reason && reason !== 'completed' ? { reason } : {}), ...gone }
        if (stopped) settle('info', 'chat.finished', { outcome: 'stopped', ...common })
        else if (error !== undefined) settle('error', 'chat.finished', { outcome: 'error', ...common, partial: !empty, error })
        // 没人点停止却被取消：服务在停，或工作台那边打断的
        else if (reason === 'aborted') settle('warn', 'chat.finished', { outcome: 'interrupted', ...common })
        else if (goneAt !== undefined) settle('warn', 'chat.finished', { outcome: 'disconnected', ...common })
        else settle(empty ? 'warn' : 'info', 'chat.finished', { outcome: 'completed', ...common, ...(empty ? { empty: true } : {}) })
      }
      // 发完了还是半路断了，要等响应有了结果才知道
      if (goneAt !== undefined || res.writableFinished || res.destroyed) conclude()
      else { res.once('finish', conclude); res.once('close', conclude) }
    },
  }
}
