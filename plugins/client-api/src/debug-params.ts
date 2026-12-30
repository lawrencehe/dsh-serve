/**
 * 调试参数：研发在 dsh 自带网页（工作台）上给自己的会话指定请求参数，效果和网关带着同样的 inputs 进来一样。
 *
 *   GET  {path}                 字段清单和可用的用户
 *   GET  {path}?sessionId=…     这个会话的参数、是否已锁定
 *   POST {path}                 {sessionId, inputs}；发出首条消息后不能再改
 *
 * 默认关闭。只有登录了工作台的人能调；user_id 默认只能选配置里列出的（anyUser 放开），经 client-api 进来的用户会话不能设。
 * 参数在首条消息进入对话前拼上（agent/pre-step），用的是和正式请求同一个 contextBlock。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { contextBlock } from './protocol.ts'

/** dsh 的会话标题服务，只用到这两个方法；没装时标题照 dsh 默认的来 */
interface TitleService {
  get(session: Session): unknown
  rename(session: Session, title: string): unknown
}

export interface DebugField {
  key: string
  label?: string
  options?: { value: string; label?: string }[]
}

export interface DebugParamsConfig {
  enabled: boolean
  users: string[]
  anyUser: boolean
  fields: DebugField[]
  allowCustom: boolean
}

export interface DebugParams {
  sessionId: string
  inputs: Record<string, string>
  /** 工作台账号，只用来查是谁设的 */
  by: string
  updatedAt: number
  /** 首条消息已经发出。会话不在内存里时靠它判断 */
  locked?: boolean
}

export const DEBUG_PARAMS_PATH = '/dsh-serve/debug-params'
const USER_FIELD = 'user_id'
const MAX_BODY = 64 * 1024
const MAX_VALUE = 500
const MAX_FIELDS = 50
const CUSTOM_KEY = /^[A-Za-z][\w.-]{0,63}$/

export const userAllowed = (user: string, config: DebugParamsConfig): boolean => config.anyUser || config.users.includes(user)

class Rejected extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 只收配置里有的字段（allowCustom 时另收自定义的）；下拉字段只收列出的取值；空值等于没填 */
export function checkInputs(raw: unknown, config: DebugParamsConfig): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Rejected(400, 'invalid_param', 'inputs 必须是对象')
  const out: Record<string, string> = {}
  if (Object.keys(raw).length > MAX_FIELDS) throw new Rejected(400, 'invalid_param', '参数太多')
  for (const [key, value] of Object.entries(raw)) {
    const field = config.fields.find(f => f.key === key)
    if (!field && !(config.allowCustom && CUSTOM_KEY.test(key))) throw new Rejected(400, 'invalid_param', '没有这个调试参数：' + key.slice(0, 50))
    if (typeof value !== 'string') throw new Rejected(400, 'invalid_param', key + ' 必须是文字')
    const text = value.trim()
    if (!text) continue
    // 换行会让一个值冒充成别的字段
    if (text.length > MAX_VALUE || /[\r\n]/.test(text)) throw new Rejected(400, 'invalid_param', key + ' 太长或含换行')
    if (key === USER_FIELD) {
      if (!userAllowed(text, config)) throw new Rejected(403, 'user_not_allowed', '这个用户不在调试白名单里')
    } else if (field?.options?.length && !field.options.some(o => o.value === text)) {
      throw new Rejected(400, 'invalid_param', key + ' 不是可选的值')
    }
    out[key] = text
  }
  return out
}

export interface DebugParamsHost {
  dir: string
  config: DebugParamsConfig
  /** 能在配置页上改，每次现取 */
  contextKeys(): readonly string[]
  /** 是不是经 client-api 建的用户会话；查不了就抛错 */
  isClientSession(id: string): Promise<boolean>
}

export interface DebugParamsService {
  /** 这个会话正在回答时的调试参数 */
  active(sessionId: string): { user?: string; inputs: Record<string, string> } | undefined
}

export function installDebugParams(ctx: Context, host: DebugParamsHost): DebugParamsService {
  const { config } = host
  const entries = new Map<string, DebugParams>()
  const hidden = config.fields.filter(f => !host.contextKeys().includes(f.key)).map(f => f.key)
  if (hidden.length) ctx.logger.warn('client-api: 调试参数 %s 不在 contextKeys 里，只有插件读得到，模型看不到', hidden.join(','))

  const fileOf = (id: string): string => join(host.dir, id + '.json')
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)

  async function load(id: string): Promise<DebugParams | undefined> {
    const known = entries.get(id)
    if (known) return known
    let text: string
    try { text = await readFile(fileOf(id), 'utf8') } catch (e) {
      if ((e as { code?: unknown }).code === 'ENOENT') return undefined
      throw e
    }
    const entry = JSON.parse(text) as DebugParams
    // 读文件期间可能刚保存过，以内存里的为准
    if (!entries.has(id)) entries.set(id, entry)
    return entries.get(id)
  }

  async function save(entry: DebugParams): Promise<void> {
    await mkdir(host.dir, { recursive: true })
    const temp = fileOf(entry.sessionId) + '.' + process.pid + '.tmp'
    await writeFile(temp, JSON.stringify(entry), { mode: 0o600 })
    await rename(temp, fileOf(entry.sessionId))
    entries.set(entry.sessionId, entry)
  }

  const sessionOf = (id: string) => ctx.get('sessions')?.get(id as SessionId)
  /** 已经有过用户消息（分叉带过来的也算） */
  const started = (id: string): boolean => sessionOf(id)?.snapshotEvents()
    .some(e => e.type === 'user/message' && e.data.source.kind === 'user') ?? false

  const isLocked = (id: string): boolean => entries.get(id)?.locked === true || started(id)
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const entry = entries.get(session.id)
    if (!entry || entry.locked) return
    save({ ...entry, locked: true }).catch((e: unknown) => {
      ctx.logger.warn('client-api: 调试参数锁定状态没存下 session=%s: %s', session.id, e instanceof Error ? e.message : String(e))
    })
  })

  /** 标题默认取首条消息开头，会全是「[请求上下文]…」；起好名，在会话列表里也能认出是调试会话 */
  function nameSession(id: string, text: string): void {
    const titles = ctx.get('sessionTitle' as never) as TitleService | undefined
    const session = sessionOf(id)
    if (!titles || !session) return
    try {
      if (!titles.get(session)) titles.rename(session, '调试：' + (Array.from(text.trim()).slice(0, 30).join('') || '无文字'))
    } catch (e) {
      ctx.logger.warn('client-api: 调试会话没起上标题 session=%s: %s', id, e instanceof Error ? e.message : String(e))
    }
  }

  // prepend：包在最外层，改的是最终要写进会话的消息
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const id = agent.session.id
    const entry = await load(id)
    const decision = await next()
    if (!entry || !Object.keys(entry.inputs).length || decision.kind === 'reject' || started(id)) return decision
    const first = messages.find(m => m.source.kind === 'user')
    if (!first) return decision
    nameSession(id, first.content.map(part => (part.type === 'text' ? part.text : '')).join(' '))
    const block = contextBlock(entry.inputs, host.contextKeys())
    if (!block) return decision
    let done = false
    return {
      ...decision,
      messages: decision.messages.map((message) => {
        if (done || message.source.kind !== 'user') return message
        done = true
        const at = message.content.findIndex(part => part.type === 'text')
        const content = at < 0
          ? [{ type: 'text' as const, text: block }, ...message.content]
          : message.content.map((part, i) => (i === at && part.type === 'text' ? { ...part, text: block + part.text } : part))
        return { ...message, content }
      }),
    }
  }, { prepend: true })

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    // 只收 JSON：别的网站用表单发不出这个类型
    if (String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      throw new Rejected(415, 'unsupported_media_type', 'content-type 必须是 application/json')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > MAX_BODY) throw new Rejected(413, 'request_too_large', '请求太大')
      chunks.push(chunk)
    }
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
    } catch { /* 不是 JSON，下面统一报错 */ }
    throw new Rejected(400, 'invalid_param', '请求体不是 JSON 对象')
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      const id = new URL(req.url ?? '/', 'http://placeholder').searchParams.get('sessionId')
      if (id === null) {
        return send(res, 200, {
          enabled: true, users: config.users, anyUser: config.anyUser, fields: config.fields, allowCustom: config.allowCustom, contextKeys: host.contextKeys(),
        })
      }
      if (!validId(id)) throw new Rejected(400, 'invalid_param', 'sessionId 不合法')
      const inputs = (await load(id))?.inputs ?? {}
      return send(res, 200, { inputs, locked: isLocked(id) })
    }
    if (req.method !== 'POST') throw new Rejected(405, 'method_not_allowed', '只支持 GET 和 POST')
    const body = await readBody(req)
    const id = body.sessionId
    if (!validId(id)) throw new Rejected(400, 'invalid_param', 'sessionId 不合法')
    const inputs = checkInputs(body.inputs, config)
    if (await host.isClientSession(id)) throw new Rejected(403, 'client_session', '这是用户的会话，不能设置调试参数')
    if (!sessionOf(id)) throw new Rejected(404, 'not_found', '会话不存在或还没打开')
    if (isLocked(id)) throw new Rejected(409, 'locked', '已经发过消息，参数不能再改；请新建会话')
    const by = String(req.headers['x-dsh-serve-user'] ?? '')
    await save({ sessionId: id, inputs, by, updatedAt: Date.now() })
    ctx.logger.info('client-api: 调试参数 session=%s by=%s user_id=%s', id, by || '未知', inputs[USER_FIELD] ?? '未填')
    send(res, 200, { inputs, locked: false })
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: DEBUG_PARAMS_PATH, auth: 'required',
    handler: async (req, res, peer) => {
      try {
        if (peer?.principal.kind !== 'owner') throw new Rejected(403, 'forbidden', '需要登录工作台')
        await handle(req, res)
      } catch (e) {
        if (e instanceof Rejected) return send(res, e.status, { code: e.code, message: e.message })
        ctx.logger.warn('client-api: 调试参数请求失败：%s', e instanceof Error ? e.stack : String(e))
        send(res, 500, { code: 'internal', message: '调试参数服务出错' })
      }
    },
  }), 'client-api.debug-params')

  return {
    active(sessionId) {
      const entry = entries.get(sessionId)
      if (!entry || ctx.agents.get(sessionId as SessionId)?.status !== 'running') return undefined
      const user = entry.inputs[USER_FIELD]
      // 白名单可能在保存之后改过，每次现查
      return { ...(user && userAllowed(user, config) ? { user } : {}), inputs: { ...entry.inputs } }
    },
  }
}
