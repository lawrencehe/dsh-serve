/**
 * @dsh-serve/dsh-plugin-client-api：客户端接入层，在 dsh 进程里提供对话、会话、消息接口（报文格式沿用 Dify Service API）。
 * 0.4.0 及以前名为 dify-compat，0.4.1 起改名，行为不变。
 *
 * Java 网关的 /proxy/** 是字节级透传：去掉前缀后拼到 DIFY_BASE_URL，并注入 Authorization、user、inputs。
 * 把 DIFY_BASE_URL 指到装了本插件的 dsh，网关和前端不改代码就能接 dsh。
 *
 *   POST   {prefix}/chat-messages               streaming / blocking；conversation_id 即 dsh 会话 id
 *   POST   {prefix}/chat-messages/:task_id/stop
 *   POST   {prefix}/files/upload                multipart，不限类型和大小；用户只认网关带的 X-User-Id 头
 *   GET    {prefix}/conversations               按 user 过滤
 *   DELETE {prefix}/conversations/:id
 *   POST   {prefix}/conversations/:id/name
 *   GET    {prefix}/messages
 *   POST   {prefix}/messages/:id/feedbacks
 *   GET    {prefix}/parameters、{prefix}/info
 *
 * 回答里的 `<COMPONENT>{scene,type,data}</COMPONENT>` 组件改成事件：streaming 是独立 SSE 事件（事件名 = type），
 * blocking 返回和历史消息里 answer 只含正文、另带按顺序的 events。
 * 组件有两个来源，规则和下发格式相同：业务插件 ctx.emit('dsh-serve/component', …) 直接发（推荐）；
 * 还没迁移的插件在正文里拼 <COMPONENT>，由这里兜底转换。
 * legacyComponentChannels 里的渠道（默认空）保持旧格式：组件以原文留在正文里，用于客户端来不及适配时临时回退。
 *
 * 新会话挂配置里的 agentPreset（业务入口插件声明的那个 agent；默认留空、不挂），所以网关进来的请求
 * 用的是和网页端选同一个 agent 时相同的一套能力。每个用户一个工作目录 {cwd}/users/{userKey}，并登记成 dsh 工作区，
 * 在工作台左侧按用户分组；它只管归类，能不能看某个会话始终以会话记录里的 user 为准。路由用 auth: 'anonymous' 绕开 dsh 自己的登录，由本插件校验 Bearer key。
 */
import { timingSafeEqual, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { symbols, type Context, type Volatile } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import {
  bearerMatches, clampLimit, COMPONENT_EVENT, ComponentSplitter, componentText, contextBlock, conversationItem, conversationName, ignoredFields,
  emittedComponent, errorBody, messageItem, partsToEvents, pickTurnFields, refs, SSE_PING, sseFrame, usageMetadata, userHeaderMatches,
  type ComponentPayload, type StreamPart, type TurnRefs,
} from './protocol.ts'
import { BadFile, messageFileItem, receiveUpload, Slots, uploadItem, type Attachments, type StoredFile } from './files.ts'
import { PgConversationStore, pgFromEnv } from './pg-store.ts'
import { ConversationStore, userKey, type ConversationRecord, type MessageRecord } from './store.ts'
import { installConfigPage } from './client-config.ts'
import { installDebugParams, type DebugParamsConfig } from './debug-params.ts'
import { guardWorkbench } from './workbench-readonly.ts'
import { installGzipRequest } from './gzip-request.ts'
import { startChatLog, type ChatLog } from './chat-log.ts'

export * from './protocol.ts'
export { ConversationStore, userKey } from './store.ts'
export type { ConversationRecord, MessageRecord } from './store.ts'

/** 当前这一轮是谁在问。业务插件在工具执行时现取，不要在启动时取、不要缓存 */
export interface TurnUserService {
  /**
   * sessionId：会话 id，工具里是 exec.agent.id。返回网关认定的 user 原文。
   * 没有正在进行的网关请求（已结束、已停止、网页工作台里的对话、子 agent 的会话）时返回 undefined，调用方必须拒绝，不能退回固定账号。
   */
  getUser(sessionId: string): string | undefined
  /** 这一轮的 inputs（机型、语种等）。来自网关请求，或研发在工作台上设的调试参数；没有时返回 undefined */
  getInputs(sessionId: string): Readonly<Record<string, unknown>> | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 用 ctx.get('dshServeTurnUser') 取：没装本插件时是 undefined */
    dshServeTurnUser: TurnUserService
  }
  interface Events {
    /** 业务插件直接发一个组件。没有网关请求在等这个会话时（如网页端聊天）没人接收，等于空操作 */
    'dsh-serve/component'(payload: ComponentPayload): void
  }
}

export const name = 'dsh-serve-client-api'
/** agentPresets、credentials、sessions、workspaceRegistry 都是可选的：没有就退回（不挂 preset / 读环境变量 / 不显式 flush / 不登记工作区） */
export const inject = ['webServer', 'agents', 'agentDefaultModel']

export interface Config {
  apiKeyEnv: string
  routePrefix: string
  dataDir?: string
  cwd?: string
  registerUserWorkspaces: boolean
  /** Volatile 的几项能在配置页上改，用的时候每次 .get() 现取，不要存起来 */
  agentPreset: Volatile<string>
  appName: string
  componentEventAliases: Volatile<string[]>
  contextKeys: Volatile<string[]>
  turnKeys: Volatile<string[]>
  pingIntervalMs: number
  maxBodyBytes: number
  legacyComponentChannels: string[]
  idleReleaseMs: number
  maxConcurrentTurns: number
  maxConcurrentUploads: number
  fileUrlSeconds: number
  clientSessionsReadonly: boolean
  debugParams: DebugParamsConfig
  gzipRequestUrls: string[]
  configPage: { route: string; admins: string[] }
}

/** 写在配置文件里的样子：全部可以省略 */
export type ConfigInput = Partial<Omit<Config, 'agentPreset' | 'componentEventAliases' | 'contextKeys' | 'turnKeys'>> & { agentPreset?: string; componentEventAliases?: string[]; contextKeys?: string[]; turnKeys?: string[] }

export const DEFAULT_CONTEXT_KEYS = ['scene', 'channel', 'user_id', 'role_id', 'reference_time', 'language']
/** interaction：用户在组件（选项、表单、上传）上的操作数据 */
export const DEFAULT_TURN_KEYS = ['interaction']

export const Config: z<ConfigInput, Config> = z.object({
  apiKeyEnv: z.string().role('credential-ref').default('DSH_SERVE_CLIENT_API_KEY')
    .description('接口 key 的凭据名：网关的 DIFY_API_KEY 要等于它的值。没配时所有请求返回 401'),
  routePrefix: z.string().default('/v1').description('路由前缀，对应 Dify 的 /v1'),
  dataDir: z.string().description('会话索引存放目录，默认 $DSH_HOME/client-api'),
  cwd: z.string().description('工作目录的根，默认进程当前目录；每个用户的会话建在 {cwd}/users/{userKey} 下'),
  registerUserWorkspaces: z.boolean().default(true)
    .description('把用户目录登记成 dsh 工作区（工作台左侧按用户分组）。用户太多时可关掉，目录和会话不受影响'),
  agentPreset: z.string().default('').volatile().description('新会话挂的 Agent preset，填业务入口插件声明的那个；留空则不挂（用 profile 顶层的提示词和工具）'),
  appName: z.string().default('DSH Serve').description('GET /info 返回的应用名'),
  componentEventAliases: z.array(z.string()).default([]).volatile()
    .description('除 dsh-serve/component 外，还当作组件事件接收的 cordis 事件名（业务插件沿用旧事件名时填）'),
  contextKeys: z.array(z.string()).default(DEFAULT_CONTEXT_KEYS).volatile().description('网关注入的 inputs 里，拼进首条消息给模型看的字段'),
  turnKeys: z.array(z.string()).default(DEFAULT_TURN_KEYS).volatile().description('每一轮都给模型看的请求字段，inputs 里或请求体顶层的都行'),
  pingIntervalMs: z.natural().default(10000).description('流式响应的保活间隔'),
  maxBodyBytes: z.natural().default(4 * 1024 * 1024).description('请求体上限'),
  legacyComponentChannels: z.array(z.string()).default([])
    .description('保持旧格式的渠道（inputs.channel 取值）：组件以 <COMPONENT> 原文留在正文里、不拆事件。只用于客户端来不及适配时临时回退'),
  idleReleaseMs: z.natural().default(10 * 60 * 1000)
    .description('会话空闲多久后从内存释放；下次续聊时从会话日志恢复，内容不丢。0 表示不释放（内存只增不减，直到重启）'),
  maxConcurrentTurns: z.natural().default(50)
    .description('同时进行的回答数上限，超过时返回 429 too_many_requests。0 表示不限'),
  maxConcurrentUploads: z.natural().min(1).default(8).description('同时处理的上传数，超出的排队'),
  fileUrlSeconds: z.natural().min(60).default(24 * 3600).description('附件地址的有效期；历史消息每次读取都重新生成'),
  clientSessionsReadonly: z.boolean().default(true)
    .description('工作台上只能查看经本接口建的用户会话，不能发消息、停止、改名、归档等；分叉出来的新会话不受限'),
  debugParams: z.object({
    enabled: z.boolean().default(false).description('允许研发在工作台上给自己的会话指定请求参数'),
    users: z.array(z.string()).default([]).description('user_id 能选的用户，只放测试账号；没列的拒绝，除非开了 anyUser'),
    anyUser: z.boolean().default(false).description('user_id 可以填任何用户。登录了工作台的人都能以任意用户的身份查数、办事，慎开'),
    fields: z.array(z.object({
      key: z.string().required(),
      label: z.string(),
      options: z.array(z.object({ value: z.string().required(), label: z.string() })).default([]),
    })).default([]).description('表单里的字段；要让模型看到，还得在 contextKeys 里'),
    allowCustom: z.boolean().default(false).description('表单里可以再加任意名字的参数'),
  }).description('调试参数，默认关闭'),
  gzipRequestUrls: z.array(z.string()).default([])
    .description('发往这些地址（及其下级路径）的请求，JSON 正文用 gzip 压缩。模型接口前的防火墙把正常提示词误判成注入时填；对端必须支持 Content-Encoding: gzip 的请求'),
  configPage: z.object({
    route: z.string().default('/client-config').description('配置页的路径；留空则没有这个页面'),
    admins: z.array(z.string()).default([]).description('能改配置的工作台账号，其他账号只能看；留空则登录了的都能改'),
  }).description('客户端接入配置页'),
})

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const sendError = (res: ServerResponse, status: number, code: string, message: string): void =>
  sendJson(res, status, errorBody(status, code, message))

class BodyTooLarge extends Error {}

async function readJson(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > limit) throw new BodyTooLarge('request body too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed: unknown = JSON.parse(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
const obj = (v: unknown): Record<string, unknown> =>
  (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
/** dsh 一轮出错时给的是普通对象 LlmFailure，不是 Error，直接 String() 会变成 [object Object] */
function errText(e: unknown): string {
  if (typeof e !== 'object' || e === null) return String(e)
  const message = (e as { message?: unknown }).message
  if (typeof message === 'string' && message) return message
  if (e instanceof Error) return e.name
  try { return JSON.stringify(e) } catch { return '未知错误' }
}

const attachmentBlock = (f: StoredFile) => f.kind === 'image'
  ? { type: 'image' as const, attachment: f.ref as ImageAttachmentRef }
  : { type: 'file' as const, attachment: f.ref as FileAttachmentRef }

interface RunningTurn {
  agent: Agent
  user: string
  inputs: Record<string, unknown>
  stopped: boolean
}

interface LiveAgent {
  agent: Agent
  /** 只有本插件自己创建 / 恢复的 agent 才有；网页端打开的归网页端管，空闲时不释放（写入权丢了例外，见 agentForTurn） */
  dispose?: () => Promise<void>
  lastUsed: number
}

/** session-postgres 在 ctx.sessionPersistence 上多给的两个方法；别的会话后端没有，没有就当写入权一直在 */
interface TurnLease {
  holdForTurn?(id: SessionId): Promise<boolean>
  releaseTurn?(id: SessionId): Promise<void>
}

/** 会话正在别的实例上回答 */
class ConversationBusy extends Error {}

/**
 * 各个 Agent 的释放方法。dsh 只把它交给恢复会话的那一方，工作台拿到后就扔掉了，别处也没有接口能按 id 释放；
 * 所以在 ctx.agents.resume 上记一笔。放模块级：改配置重载本插件后，之前打开的仍找得到。
 */
const disposers = new WeakMap<Agent, () => Promise<void>>()

/** 只记录，不改 resume 的行为和归属；本插件加载之前恢复的记不到 */
function trackResumed(ctx: Context): void {
  type Registry = { resume(options: ResumeAgentOptions): Promise<AgentHandle> }
  const service = ctx.agents as unknown as Registry & { [symbols.original]?: Registry }
  const registry = service[symbols.original] ?? service
  const { resume } = registry
  if (typeof resume !== 'function') return
  ctx.effect(() => {
    const own = Object.hasOwn(registry, 'resume')
    // this 要原样传下去：dsh 靠它知道是谁在恢复，Agent 归谁
    const tracked = async function (this: Registry, options: ResumeAgentOptions): Promise<AgentHandle> {
      const handle = await resume.call(this, options)
      disposers.set(handle.agent, () => handle.dispose())
      return handle
    }
    registry.resume = tracked
    return () => {
      if (registry.resume !== tracked) return
      if (own) registry.resume = resume
      else delete (registry as Partial<Registry>).resume
    }
  }, 'client-api.track-resumed')
}

export function apply(ctx: Context, config: Config): void {
  trackResumed(ctx)
  // 地址写错只让这一项不生效，不能连累整个接入层
  try { installGzipRequest(ctx, config.gzipRequestUrls) } catch (error) { ctx.logger.error('client-api: gzipRequestUrls 没生效：%s', errText(error)) }
  const dataDir = config.dataDir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'client-api')
  // 存哪里由环境变量定，不放配置：部署方覆盖 config 时是整个替换，漏写一项就会悄悄退回文件
  const pgOptions = pgFromEnv(process.env)
  const store = pgOptions ? new PgConversationStore(dataDir, pgOptions, (message) => { ctx.logger.warn(message) }) : new ConversationStore(dataDir)
  let ready: Promise<void> | undefined
  /** 失败时这次请求报错，下次请求重试：库晚一点恢复也不用重启 */
  const ensureReady = (): Promise<void> => ready ??= store.init().then(
    (n) => { if (n) ctx.logger.info(pgOptions ? 'client-api: 会话索引已搬进 PG，共 %d 个会话' : 'client-api: 旧会话索引已按用户拆开，共 %d 个会话', n) },
    (error: unknown) => { ready = undefined; throw error },
  )
  ensureReady().catch((error: unknown) => { ctx.logger.warn('client-api: 会话索引没就绪，下次请求时重试：%s', errText(error)) })
  /** 正在处理的对话请求；停止时要等它们存完再关库 */
  const active = new Set<Promise<void>>()
  ctx.effect(() => async () => {
    await Promise.race([Promise.allSettled([...active]), new Promise(resolve => setTimeout(resolve, 5000).unref())])
    await store.close()
  }, 'client-api.store')
  const keyRef = credentialRef(config.apiKeyEnv)
  const cwd = config.cwd || process.cwd()
  const prefix = config.routePrefix.replace(/\/+$/, '')
  const live = new Map<string, LiveAgent>()
  /** 正在释放的会话：同一会话这时来新消息，要等释放完再恢复，否则会撞上会话写入锁 */
  const closing = new Map<string, Promise<void>>()
  const running = new Map<string, RunningTurn>()
  /** 本插件正在停：这之后的失败是停止造成的 */
  let stopping = false
  const busy = new Set<string>()
  /** 会话 id → 正在回答的那一轮；只在内存里，不落盘、不进会话日志。同一会话同时只有一轮（见 busy） */
  const answering = new Map<string, RunningTurn>()
  const debug = config.debugParams.enabled
    ? installDebugParams(ctx, {
      dir: join(dataDir, 'debug-params'), config: config.debugParams, contextKeys: () => config.contextKeys.get(),
      isClientSession: async (id) => {
        if (busy.has(id) || live.has(id)) return true
        await ensureReady()
        return store.ownsAny([id])
      },
    })
    : undefined
  installConfigPage(ctx, {
    route: config.configPage.route, admins: config.configPage.admins, historyFile: join(dataDir, 'config-history.jsonl'),
    current: () => ({ agentPreset: config.agentPreset.get(), componentEventAliases: config.componentEventAliases.get(), contextKeys: config.contextKeys.get(), turnKeys: config.turnKeys.get() }),
  })
  ctx.provide('dshServeTurnUser', {
    getUser(sessionId) {
      const turn = answering.get(sessionId)
      if (turn) return turn.stopped ? undefined : turn.user
      return debug?.active(sessionId)?.user
    },
    getInputs(sessionId) {
      const turn = answering.get(sessionId)
      if (turn) return turn.stopped ? undefined : turn.inputs
      return debug?.active(sessionId)?.inputs
    },
  })
  // busy / live：正在建、还没存进归属记录的会话也算
  if (config.clientSessionsReadonly) {
    ctx.inject(['typertGateway' as never], (scope: Context) => {
      guardWorkbench(scope, async (ids) => {
        if (ids.some(id => busy.has(id) || live.has(id))) return true
        await ensureReady()
        return store.ownsAny(ids)
      })
    })
  }

  /** dsh 不让已归档的会话调用模型，提问只会得到空白回答；工作区注册表没有或没就绪时当作没归档 */
  function isArchived(id: string): boolean {
    try { return ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(id as SessionId) ?? false } catch { return false }
  }
  const uploads = new Slots(config.maxConcurrentUploads)
  const attachments = (): Attachments | undefined => ctx.get('attachments') as Attachments | undefined

  /** 附件的临时地址；没有 OSS 时为 null。生成失败只告警，不影响历史消息的文字 */
  async function urlOf(file: StoredFile): Promise<string | null> {
    try {
      return await attachments()?.publicUrl?.(file.kind, file.ref, { expiresSeconds: config.fileUrlSeconds, ...(file.kind === 'file' ? { filename: file.name } : {}) }) ?? null
    } catch (e) {
      ctx.logger.warn('client-api: 生成附件地址失败 file=%s: %s', file.id, errText(e))
      return null
    }
  }

  async function upload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const user = str(req.headers['x-user-id']).trim()
    if (!user) { req.resume(); return sendError(res, 400, 'invalid_param', 'X-User-Id header is required') }
    const service = attachments()
    if (!service) { req.resume(); return sendError(res, 503, 'attachments_unavailable', '附件服务不可用') }
    const file = await uploads.run(() => receiveUpload(req, service))
    await store.putFile(user, file)
    sendJson(res, 201, uploadItem(file, user, await urlOf(file)))
  }

  /** files[] → 这个用户自己上传过的附件。外部地址、别人的附件一律拒绝；从不按客户端给的地址去下载 */
  async function resolveFiles(raw: unknown, user: string): Promise<StoredFile[]> {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) throw new BadFile('files must be an array')
    return Promise.all(raw.map(async (item) => {
      const f = obj(item)
      let found: StoredFile | undefined
      if (f.transfer_method === 'local_file') found = await store.getFile(user, str(f.upload_file_id))
      else if (f.transfer_method === 'remote_url') {
        const known = attachments()?.identifyUrl?.(str(f.url))
        found = known && await store.findFile(user, known.kind, known.sha256)
      } else throw new BadFile('files[].transfer_method must be local_file or remote_url')
      if (!found) throw new BadFile('附件不存在，请重新上传')
      return found
    }))
  }

  const legacyChannels = new Set(config.legacyComponentChannels)
  /** 这一轮的请求渠道是否保持旧格式（历史消息按该轮当时的 inputs 判断） */
  const isLegacy = (inputs: Record<string, unknown> | undefined): boolean => legacyChannels.has(str(inputs?.channel))
  const warnInvalid = (parts: { reason: string; raw: string }[], messageId: string): void => {
    for (const p of parts) ctx.logger.warn('client-api: 丢弃组件（%s）message_id=%s raw=%s', p.reason, messageId, p.raw.slice(0, 200))
  }

  /** 把新会话挂到用户的工作区；只影响工作台怎么显示，失败只记日志，不影响对话 */
  async function attachWorkspace(dir: string, user: string, id: SessionId): Promise<void> {
    const registry = config.registerUserWorkspaces ? ctx.get('workspaceRegistry') : undefined
    if (!registry) return
    try {
      const workspace = await registry.create(dir, user)
      await workspace.attachSession(id)
    } catch (e) {
      ctx.logger.warn('client-api: 登记用户工作区失败 dir=%s session=%s: %s', dir, id, errText(e))
    }
  }

  const lease = (): TurnLease | undefined => ctx.get('sessionPersistence') as TurnLease | undefined

  /** 从内存释放一个会话；期间同一会话来新消息要等它释放完 */
  function release(id: string, entry: LiveAgent): Promise<void> {
    live.delete(id)
    if (!entry.dispose || ctx.agents.get(id as SessionId) !== entry.agent) return Promise.resolve()
    const done = entry.dispose()
      .catch((e: unknown) => { ctx.logger.warn('client-api: 释放会话失败 session=%s: %s', id, errText(e)) })
      .finally(() => { closing.delete(id) })
    closing.set(id, done)
    return done
  }

  /**
   * 取得这个会话的 Agent，并占住写入权直到这一轮结束。
   * 内存里的 Agent 可能已经过时：用户被迁到别的实例聊过又迁回来，写入权早被那边拿走。这时释放它、从会话日志重新恢复。
   * 工作台打开的也一样：写入权没了，它再也写不进任何东西，留着只会让用户一直失败。工作台下次用到时会自己重新恢复。
   */
  async function agentForTurn(conversationId: string, isNew: boolean, user: string): Promise<Agent> {
    const id = conversationId as SessionId
    for (let attempt = 0; ; attempt += 1) {
      let agent: Agent
      try {
        agent = await agentFor(conversationId, isNew, user)
      } catch (e) {
        if (e instanceof Error && e.name === 'SessionAlreadyOwnedError') throw new ConversationBusy()
        throw e
      }
      if (await lease()?.holdForTurn?.(id) ?? true) return agent
      // 刚恢复就又被别处接管：说明那边正要回答
      if (attempt > 0) throw new ConversationBusy()
      // 工作台正用它回答（一次工具调用太久、租约到期才会走到这里）：不打断，等它结束
      if (agent.status === 'running') throw new ConversationBusy()
      const dispose = live.get(conversationId)?.dispose ?? disposers.get(agent)
      if (!dispose) throw new Error('会话的写入权已被别的实例取得，本实例上还有一个在 client-api 加载之前打开的 Agent 占着它，要重启 dsh 才能恢复')
      await release(conversationId, { agent, dispose, lastUsed: Date.now() })
    }
  }

  async function agentFor(conversationId: string, isNew: boolean, user: string): Promise<Agent> {
    const id = conversationId as SessionId
    await closing.get(conversationId)
    const cached = live.get(conversationId)
    const already = ctx.agents.get(id)
    if (already) {
      if (cached?.agent !== already) live.set(conversationId, { agent: already, lastUsed: Date.now() })
      return already
    }
    const selection = ctx.agentDefaultModel.currentSelection()
    // 只取一次：会话记录的和真正挂上的必须是同一个
    const preset = config.agentPreset.get()
    const setup = async (agentCtx: Context): Promise<void> => {
      const presets = ctx.get('agentPresets')
      if (preset && presets) await presets.mount(agentCtx, preset)
      installModelSelection(agentCtx)
    }
    let handle: { agent: Agent; dispose(): Promise<void> }
    let dir: string | undefined
    if (isNew) {
      dir = join(cwd, 'users', userKey(user))
      await mkdir(dir, { recursive: true })
      const meta = preset && ctx.get('agentPresets') ? { cwd: dir, agentPreset: preset } : { cwd: dir }
      handle = await ctx.agents.create({ sessionId: id, meta, agentOptions: { ...selection }, setup })
    } else {
      // 续聊沿用会话创建时的工作目录：0.4.x 的旧会话仍在 cwd 下
      handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { ...selection }, setup })
    }
    const opened = handle
    live.set(conversationId, { agent: opened.agent, dispose: () => opened.dispose(), lastUsed: Date.now() })
    if (dir) await attachWorkspace(dir, user, id)
    return opened.agent
  }

  /** 把空闲超时的会话从内存释放。逐个释放，避免同一时刻集中落盘卡住事件循环 */
  let sweeping = false
  async function releaseIdle(): Promise<void> {
    if (sweeping) return
    sweeping = true
    try {
      for (const [id, entry] of [...live]) {
        if (busy.has(id) || live.get(id) !== entry) continue
        // 本插件没在用、但网页端正在同一会话里对话：算作使用中
        if (entry.agent.status === 'running') { entry.lastUsed = Date.now(); continue }
        if (Date.now() - entry.lastUsed < config.idleReleaseMs) continue
        await release(id, entry)
      }
    } finally {
      sweeping = false
    }
  }

  /** 跑一轮：逐字回调 onDelta、插件直接发来的组件回调 onComponent；返回模型输出的原文和错误（如有） */
  async function runTurn(
    agent: Agent, text: string, files: StoredFile[], turn: RunningTurn, onDelta: (t: string) => void, onComponent: (p: StreamPart) => void,
  ): Promise<{ answer: string; error?: unknown; reason?: string }> {
    let answer = ''
    let error: unknown
    let reason: string | undefined
    const offStream = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent || frame.type !== 'chunk' || turn.stopped) return
      const chunk = frame.chunk
      if (chunk.type === 'text-delta' && chunk.text) {
        answer += chunk.text
        onDelta(chunk.text)
      }
    })
    const offComponents = [COMPONENT_EVENT, ...config.componentEventAliases.get()].map(event => ctx.on(event as typeof COMPONENT_EVENT, (payload) => {
      if (payload?.sessionId === agent.session.id && !turn.stopped) onComponent(emittedComponent(payload))
    }))
    const offComponent = (): void => { for (const off of offComponents) off() }
    const offErr = ctx.on('agent/error', ({ agent: subject, error: e }) => { if (subject === agent) error = e })
    const offEnd = ctx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      reason = event.data.reason.kind
      if (event.data.reason.kind === 'error') error = event.data.reason.error
    })
    try {
      await agent.whenIdle()
      // 等上一轮（可能是网页工作台发起的）结束后才绑定，免得它取到这一轮的用户
      answering.set(agent.session.id, turn)
      agent.followup(createUserMessage({ content: [{ type: 'text', text }, ...files.map(attachmentBlock)], source: { kind: 'user' } }))
      // followup 只是入队：让出一拍，等这一轮真正开始后再等空闲
      await new Promise(resolve => setTimeout(resolve, 0))
      await agent.whenIdle()
      await ctx.get('sessions')?.flush(agent.session)
    } finally {
      answering.delete(agent.session.id)
      offStream(); offComponent(); offErr(); offEnd()
    }
    return { answer, error, ...(reason ? { reason } : {}) }
  }

  /** 客户端加了字段、这里没配时，字段会悄悄丢掉。每个名字只提醒一次；名字是客户端给的，限制个数和长度，不记内容 */
  const ignoredSeen = new Set<string>()
  function warnIgnored(names: string[]): void {
    for (const name of names) {
      if (ignoredSeen.has(name) || ignoredSeen.size >= 50) continue
      ignoredSeen.add(name)
      ctx.logger.warn('client-api: 请求里的字段 %s 没有处理，模型和业务插件都看不到；要传给模型就加进配置 turnKeys', JSON.stringify(name.slice(0, 64)))
    }
  }

  async function chatMessages(res: ServerResponse, body: Record<string, unknown>, chatLog: ChatLog): Promise<void> {
    const reject = (status: number, code: string, message: string): void => { chatLog.rejected(status, code); sendError(res, status, code, message) }
    const query = str(body.query).trim()
    const user = str(body.user)
    const inputs = obj(body.inputs)
    if (!query) return reject(400, 'invalid_param', 'query is required')
    if (!user) return reject(400, 'invalid_param', 'user is required')
    const turnKeys = config.turnKeys.get()
    warnIgnored(ignoredFields(body, turnKeys))
    const { fields: turnFields, tooLong } = pickTurnFields(body, inputs, turnKeys)
    if (tooLong) return reject(400, 'invalid_param', tooLong + ' is too long')
    await store.loadUser(user)
    let conversationId = str(body.conversation_id)
    const isNew = !conversationId
    let conv: ConversationRecord | undefined
    if (isNew) {
      conversationId = randomUUID()
      conv = { id: conversationId, user, name: conversationName(query), inputs, status: 'normal', created_at: nowSeconds(), updated_at: nowSeconds(), messages: [] }
    } else {
      conv = store.get(conversationId, user)
      if (!conv) return reject(404, 'not_found', 'Conversation Not Exists.')
    }
    if (!isNew && isArchived(conversationId)) {
      ctx.logger.warn('client-api: 会话已被归档，拒绝提问 session=%s', conversationId)
      return reject(400, 'conversation_archived', '这个会话已被归档，不能继续提问，请新建会话')
    }
    const files = await resolveFiles(body.files, user)
    if (busy.has(conversationId)) return reject(400, 'conversation_busy', '上一条回复还没结束')
    // busy 里每项就是一轮正在进行的回答
    if (config.maxConcurrentTurns > 0 && busy.size >= config.maxConcurrentTurns) {
      ctx.logger.warn('client-api: 同时回答数已达上限 %d，拒绝新提问', config.maxConcurrentTurns)
      return reject(429, 'too_many_requests', '当前使用的人较多，请稍后再试')
    }
    busy.add(conversationId)
    const r: TurnRefs = { taskId: randomUUID(), messageId: randomUUID(), conversationId, createdAt: nowSeconds() }
    const streaming = body.response_mode === 'streaming'
    const t0 = Date.now()
    let closed = false
    let ping: ReturnType<typeof setInterval> | undefined
    const write = (s: string): void => { if (!closed) res.write(s) }
    try {
      const agent = await agentForTurn(conversationId, isNew, user)
      if (isNew) { store.put(conv); await store.save(user, conv) }
      const turn: RunningTurn = { agent, user, inputs, stopped: false }
      running.set(r.taskId, turn)
      if (streaming) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' })
        res.on('close', () => { closed = true })
        ping = setInterval(() => write(SSE_PING), config.pingIntervalMs)
      }
      const text = contextBlock(inputs, isNew ? config.contextKeys.get() : [], undefined, turnFields) + query
      const legacy = isLegacy(inputs)
      const splitter = new ComponentSplitter()
      const parts: StreamPart[] = []
      /** 插件直接发来、等正文里的半个标签或未闭合组件收完再下发的组件 */
      const waiting: StreamPart[] = []
      let emitted = false
      const message = (answer: string): void => { if (streaming) write(sseFrame({ event: 'message', ...refs(r), answer })) }
      const deliver = (batch: StreamPart[]): void => {
        for (const p of batch) {
          parts.push(p)
          if (p.kind === 'invalid') warnInvalid([p], r.messageId)
          else if (!streaming || legacy) continue
          else if (p.kind === 'text') message(p.text)
          else write(sseFrame({ event: p.type, ...refs(r), ...(p.scene ? { scene: p.scene } : {}), data: p.data }))
        }
      }
      const deliverWaiting = (): void => {
        for (const p of waiting.splice(0)) {
          deliver([p])
          if (legacy && p.kind === 'component') message(componentText(p))
        }
      }
      const onDelta = (delta: string): void => {
        if (legacy) message(delta)
        deliver(splitter.push(delta))
        if (!splitter.pending) deliverWaiting()
      }
      const onComponent = (p: StreamPart): void => {
        if (p.kind === 'component') emitted = true
        waiting.push(p)
        if (!splitter.pending) deliverWaiting()
      }
      const { answer, error, reason } = await runTurn(agent, text, files, turn, onDelta, onComponent)
      deliver(splitter.end())
      deliverWaiting()
      const converted = partsToEvents(parts)
      const failed = error !== undefined && !answer && !emitted && !turn.stopped
      const record: MessageRecord = {
        id: r.messageId, query, answer, ...(emitted ? { events: converted.events } : {}), inputs, ...(files.length ? { files } : {}), created_at: r.createdAt,
        status: failed ? 'error' : 'normal', error: failed ? errText(error) : null,
      }
      conv.messages.push(record)
      conv.updated_at = nowSeconds()
      await store.save(user, conv)
      const metadata = usageMetadata((Date.now() - t0) / 1000)
      if (streaming) {
        write(failed
          ? sseFrame({ event: 'error', ...refs(r), status: 500, code: 'dsh_error', message: errText(error) })
          : sseFrame({ event: 'message_end', ...refs(r), metadata, files: [] }))
        res.end()
      } else if (failed) {
        sendError(res, 500, 'dsh_error', errText(error))
      } else if (legacy) {
        sendJson(res, 200, { event: 'message', ...refs(r), mode: 'advanced-chat', answer: messageItem(conv, record, true).answer, metadata })
      } else {
        sendJson(res, 200, { event: 'message', ...refs(r), mode: 'advanced-chat', answer: converted.answer, events: converted.events, metadata })
      }
      chatLog.finished({
        sessionId: conversationId, messageId: r.messageId, chars: parts.reduce((n, p) => n + (p.kind === 'text' ? p.text.trim().length : 0), 0),
        components: parts.filter(p => p.kind === 'component').length, stopped: turn.stopped, error, ...(reason ? { reason } : {}),
      })
    } catch (e) {
      if (e instanceof ConversationBusy) return reject(400, 'conversation_busy', '这个会话正在别处回答，请稍后再试')
      chatLog.failed(e, 500, { sessionId: conversationId, stopping })
      ctx.logger.warn('client-api: chat failed: %s', e instanceof Error ? e.stack : e)
      if (streaming && res.headersSent) {
        write(sseFrame({ event: 'error', ...refs(r), status: 500, code: 'internal', message: errText(e) }))
        res.end()
      } else {
        sendError(res, 500, 'internal', errText(e))
      }
    } finally {
      if (ping) clearInterval(ping)
      // 正常结束的一轮已经随 turn/end 释放；这里管没走到那一步的（存会话失败等）。不用等：
      // 它和下一轮的 holdForTurn 在同一个队列里，先后不会乱；等了反而会让紧接着的下一问被当成「上一条还没结束」
      void lease()?.releaseTurn?.(conversationId as SessionId).catch((e: unknown) => {
        ctx.logger.warn('client-api: 释放写入权失败 session=%s: %s', conversationId, errText(e))
      })
      busy.delete(conversationId)
      const entry = live.get(conversationId)
      if (entry) entry.lastUsed = Date.now()
      running.delete(r.taskId)
    }
  }

  /** 对话请求多记一份收发记录；请求怎么处理、错误怎么返回都不变 */
  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0]!.slice(prefix.length).replace(/\/+$/, '')
    if (req.method !== 'POST' || path !== '/chat-messages') return dispatch(req, res)
    const chatLog = startChatLog(ctx, req, res)
    try {
      await dispatch(req, res, chatLog)
    } catch (e) {
      if (e instanceof BodyTooLarge) chatLog.rejected(413, 'request_too_large')
      else if (e instanceof BadFile || e instanceof SyntaxError) chatLog.rejected(400, 'invalid_param')
      else chatLog.failed(e, 500, { stopping })
      throw e
    }
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, chatLog?: ChatLog): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://placeholder')
    const path = url.pathname.slice(prefix.length).replace(/\/+$/, '') || '/'
    const method = req.method ?? 'GET'
    const q = url.searchParams
    if (method === 'POST' && path === '/files/upload') return upload(req, res)
    const body = method === 'POST' || method === 'DELETE' ? await readJson(req, config.maxBodyBytes) : {}
    const user = str(body.user) || q.get('user') || ''
    let m: RegExpMatchArray | null
    chatLog?.received({ user, sessionId: str(body.conversation_id), chars: str(body.query).trim().length, files: Array.isArray(body.files) ? body.files.length : 0, streaming: body.response_mode === 'streaming' })
    // 路由组件按请求头选实例，这里按 user 取数据：两个不是同一个人就不能往下走。只看真正用来取数据的那个 user；
    // 静态接口不用 user，查询参数里带什么都不管
    if (user && /^\/(chat-messages|conversations|messages)(\/|$)/.test(path) && !userHeaderMatches(req.headers['x-user-id'], user)) {
      ctx.logger.warn('client-api: X-User-Id 和 user 不一致，拒绝 %s %s', method, path)
      chatLog?.rejected(400, 'user_mismatch')
      return sendError(res, 400, 'user_mismatch', 'X-User-Id does not match user')
    }

    if (chatLog) {
      const turn = chatMessages(res, body, chatLog)
      active.add(turn)
      try { return await turn } finally { active.delete(turn) }
    }
    if (method === 'POST' && (m = path.match(/^\/chat-messages\/([^/]+)\/stop$/))) {
      const turn = running.get(m[1]!)
      if (turn && !turn.stopped) { turn.stopped = true; turn.agent.cancel({ kind: 'user' }) }
      return sendJson(res, 200, { result: 'success' })
    }
    if (user) await store.loadUser(user)
    if (method === 'GET' && path === '/conversations') {
      const limit = clampLimit(q.get('limit'))
      const page = store.list(user, limit, q.get('last_id'))
      return sendJson(res, 200, { limit, has_more: page.hasMore, data: page.data.map(conversationItem) })
    }
    if ((m = path.match(/^\/conversations\/([^/]+)$/)) && method === 'DELETE') {
      const c = store.get(m[1]!, user)
      if (!c) return sendError(res, 404, 'not_found', 'Conversation Not Exists.')
      c.status = 'deleted'
      await store.save(user, c)
      res.writeHead(204)
      res.end()
      return
    }
    if (method === 'POST' && (m = path.match(/^\/conversations\/([^/]+)\/name$/))) {
      const c = store.get(m[1]!, user)
      if (!c) return sendError(res, 404, 'not_found', 'Conversation Not Exists.')
      const nameValue = str(body.name).trim()
      if (nameValue) c.name = nameValue.slice(0, 100)
      await store.save(user, c)
      return sendJson(res, 200, conversationItem(c))
    }
    if (method === 'GET' && path === '/messages') {
      const c = store.get(q.get('conversation_id') ?? '', user)
      if (!c) return sendError(res, 404, 'not_found', 'Conversation Not Exists.')
      const limit = clampLimit(q.get('limit'))
      const page = store.messages(c, limit, q.get('first_id'))
      const data = await Promise.all(page.data.map(async x => messageItem(c, x, isLegacy(x.inputs),
        await Promise.all((x.files ?? []).map(async f => messageFileItem(f, await urlOf(f)))))))
      return sendJson(res, 200, { limit, has_more: page.hasMore, data })
    }
    if (method === 'POST' && (m = path.match(/^\/messages\/([^/]+)\/feedbacks$/))) {
      const found = store.findMessage(m[1]!, user)
      if (!found) return sendError(res, 404, 'not_found', 'Message Not Exists.')
      const rating = body.rating === 'like' || body.rating === 'dislike' ? body.rating : null
      found.message.feedback = rating
      found.message.feedbackContent = str(body.content) || null
      await store.save(user, found.conversation)
      return sendJson(res, 200, { result: 'success' })
    }
    if (method === 'GET' && path === '/parameters') {
      return sendJson(res, 200, { opening_statement: '', suggested_questions: [], user_input_form: [], file_upload: { enabled: true, image: { enabled: true, transfer_methods: ['local_file', 'remote_url'] } }, system_parameters: {} })
    }
    if (method === 'GET' && path === '/info') return sendJson(res, 200, { name: config.appName, description: '', tags: [], mode: 'advanced-chat' })
    return sendError(res, 404, 'not_found', 'client-api 未实现：' + method + ' ' + prefix + path)
  }

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await ensureReady()
      const expected = (await resolveCredentialRef(ctx, keyRef))?.trim() ?? ''
      if (!bearerMatches(req.headers.authorization, expected, timingSafeEqual)) {
        return sendError(res, 401, 'unauthorized', 'Access token is invalid')
      }
      await route(req, res)
    } catch (e) {
      if (e instanceof BodyTooLarge) return sendError(res, 413, 'request_too_large', e.message)
      if (e instanceof BadFile) return sendError(res, 400, 'invalid_param', e.message)
      if (e instanceof SyntaxError) return sendError(res, 400, 'invalid_param', 'request body is not valid JSON')
      ctx.logger.warn('client-api: request failed: %s', e instanceof Error ? e.stack : e)
      sendError(res, 500, 'internal', errText(e))
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'anonymous', handler }), 'client-api.routes')
  if (config.idleReleaseMs > 0) {
    ctx.effect(() => {
      const timer = setInterval(() => { void releaseIdle() }, Math.min(60_000, Math.max(10, config.idleReleaseMs / 4)))
      timer.unref()
      return () => { clearInterval(timer) }
    }, 'client-api.release-idle')
  }
  ctx.effect(() => () => { stopping = true; for (const turn of running.values()) turn.agent.cancel({ kind: 'user' }) }, 'client-api.cancel-running')
}
