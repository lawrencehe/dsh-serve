/**
 * 客户端接入配置页：在工作台上看和改本插件的配置，保存后对下一次提问生效，不用重启。
 *
 *   GET  {route}/             页面
 *   GET  {route}/api/config   配置项清单、当前值、可选的预设、告警、最近的修改
 *   POST {route}/api/config   {patch, revision}；要带请求头 x-client-config: 1（别的网站的页面带不上）
 *
 * 只能改 FIELDS 里列的。保存走 dsh 自带的设置服务，写进 profile 的 cordis.patch.yml，和手工改的是同一份。
 * 要加一项：在 Config 里给它加 .volatile()、用的地方每次 .get() 现取，再在 FIELDS 里加一行；页面不用改。
 * 分级（admins）只防误操作，不是安全边界：能登录工作台的人还有别的途径改配置。
 */
import { timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { PAGE } from './client-config-page.ts'
import { COMPONENT_EVENT } from './protocol.ts'

export type FieldValue = string | readonly string[]

export interface ConfigField {
  key: string
  /** preset：从已有的预设里选一个；list：一组名字，一行一个 */
  kind: 'preset' | 'list'
  title: string
  help: string
  /** list 用：每一项的格式和说明、最多几项 */
  pattern?: RegExp
  format?: string
  max?: number
}

export const FIELDS: readonly ConfigField[] = [
  {
    key: 'agentPreset', kind: 'preset', title: '预设模式',
    help: '从客户端进来的会话由哪个预设回答。和工作台「设置」里的默认预设互不影响。已经打开的会话要等空闲释放后再续聊才会换。',
  },
  {
    key: 'componentEventAliases', kind: 'list', title: '组件事件名',
    help: '业务插件发卡片、播报等组件时用的事件名。' + COMPONENT_EVENT + ' 始终接收，不用填；业务插件用别的名字时填在这里，漏填的话那些组件会被丢掉，客户端可能收到空白回答。',
    pattern: /^[A-Za-z][\w.-]*(\/[\w.-]+)+$/, format: '形如 my-app/component，要带斜杠', max: 20,
  },
  {
    key: 'contextKeys', kind: 'list', title: '传给模型的上下文字段',
    help: '客户端请求的 inputs 里，哪些字段拼进会话第一条消息给模型看。没列出的字段模型看不到。只影响之后新建的会话。',
    pattern: /^[A-Za-z_][\w.-]{0,63}$/, format: '字母或下划线开头，只能有字母、数字、点、横线、下划线', max: 50,
  },
  {
    key: 'turnKeys', kind: 'list', title: '每轮都传给模型的字段',
    help: '客户端每次提问都可能不同的字段，如组件操作数据 interaction。放在 inputs 里或请求体顶层都行，对已有会话的下一次提问也生效。客户端新加了字段、又没列在这里时，模型看不到。',
    pattern: /^[A-Za-z_][\w.-]{0,63}$/, format: '字母或下划线开头，只能有字母、数字、点、横线、下划线', max: 50,
  },
]

export interface PresetRow { id: string; name?: string; broken?: string }

export class Rejected extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

/** 检查并整理要改的值；只返回传了的项。presets 为 null 表示没有预设服务，不核对 */
export function checkPatch(raw: unknown, presets: readonly PresetRow[] | null): Record<string, FieldValue> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Rejected(400, 'patch 必须是对象')
  const out: Record<string, FieldValue> = {}
  for (const [key, value] of Object.entries(raw)) {
    const field = FIELDS.find(f => f.key === key)
    if (!field) throw new Rejected(400, '不能在这里改：' + key.slice(0, 50))
    if (field.kind === 'preset') {
      if (typeof value !== 'string') throw new Rejected(400, field.title + '必须是文字')
      const id = value.trim()
      const row = presets?.find(p => p.id === id)
      if (id && presets && !row) throw new Rejected(400, '没有这个预设：' + id.slice(0, 100))
      if (row?.broken) throw new Rejected(400, '预设 ' + id + ' 现在不可用：' + row.broken)
      out[key] = id
      continue
    }
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new Rejected(400, field.title + '必须是一组文字')
    // 组件事件名里再写一遍自带的那个，会让同一个组件发两次
    const items = [...new Set((value as string[]).map(v => v.trim()).filter(Boolean))].filter(v => key !== 'componentEventAliases' || v !== COMPONENT_EVENT)
    const bad = items.find(v => !field.pattern!.test(v))
    if (bad !== undefined) throw new Rejected(400, field.title + '格式不对：' + bad.slice(0, 100) + '（' + field.format + '）')
    if (items.length > field.max!) throw new Rejected(400, field.title + '最多 ' + field.max + ' 项')
    out[key] = items
  }
  if (!Object.keys(out).length) throw new Rejected(400, '没有要改的内容')
  return out
}

/** 页面顶部的告警：这些情况下客户端多半用不了 */
export function warningsOf(preset: string, presets: readonly PresetRow[] | null): string[] {
  if (!presets) return ['这个环境没有预设服务，「预设模式」不起作用。']
  if (!preset) return ['没有选预设模式：从客户端进来的会话用的是 dsh 自带的提示词，不是业务智能体，答不了业务问题。']
  const row = presets.find(p => p.id === preset)
  if (!row) return ['预设 ' + preset + ' 不存在（提供它的插件可能没装或被停用），新会话会失败。']
  if (row.broken) return ['预设 ' + preset + ' 现在不可用，新会话会失败：' + row.broken]
  return []
}

interface SettingsService {
  describe(): { ns: string; revision: number }[]
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
  configure?(presentation: { auto?: boolean }, owner?: unknown): () => void
}
interface PagesService { register(page: Record<string, unknown>): () => void }

export interface ConfigPageHost {
  route: string
  admins: readonly string[]
  /** 修改记录文件，一行一条 */
  historyFile: string
  current(): Record<string, FieldValue>
}

export interface ConfigChange { ts: string; by: string | null; changes: Record<string, { from: FieldValue; to: FieldValue }> }

const HEADER = 'x-client-config'
const MAX_BODY = 64 * 1024
const HISTORY_SHOWN = 20

/** 登录代理带过来的账号名；不是经登录代理进来的（比如启动 token）就是 null */
function accountOf(req: IncomingMessage): string | null {
  const expected = Buffer.from(process.env.DSH_SERVE_PROXY_KEY ?? '')
  const key = req.headers['x-dsh-serve-proxy-auth'], user = req.headers['x-dsh-serve-user']
  if (typeof key !== 'string' || typeof user !== 'string' || !user || expected.length < 32) return null
  const got = Buffer.from(key)
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null
  try { return decodeURIComponent(user) } catch { return user }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new Rejected(413, '请求太大')
    chunks.push(chunk)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* 不是 JSON，下面统一报错 */ }
  throw new Rejected(400, '请求体不是 JSON 对象')
}

export function installConfigPage(ctx: Context, host: ConfigPageHost): void {
  const route = host.route.replace(/\/+$/, '')
  if (!route) return
  const fiber = ctx.fiber as unknown as { entry?: { options: { id?: string } } }
  // 没有设置服务的组合里没法保存，整个页面不出现；接入层照常
  ctx.inject(['settings' as never, 'webServer'], (scope: Context) => {
    const settings = scope.get('settings' as never) as unknown as SettingsService
    if (settings.configure) scope.effect(() => settings.configure!({ auto: false }, ctx.fiber), 'client-api.config-presentation')
    const ns = (): string => fiber.entry?.options.id ?? 'dsh-serve-client-api'
    const isAdmin = (who: string | null): boolean => !host.admins.length || (who !== null && host.admins.includes(who))
    const revision = (): number | undefined => settings.describe().find(d => d.ns === ns())?.revision

    async function presets(): Promise<PresetRow[] | null> {
      const service = ctx.get('agentPresets')
      if (!service) return null
      return (await service.list()).map(p => ({ id: p.id, ...(p.name ? { name: p.name } : {}), ...(p.broken ? { broken: p.broken } : {}) }))
    }
    async function history(): Promise<ConfigChange[]> {
      try {
        const lines = (await readFile(host.historyFile, 'utf8')).trim().split('\n').slice(-HISTORY_SHOWN)
        return lines.flatMap((line) => { try { return [JSON.parse(line) as ConfigChange] } catch { return [] } }).reverse()
      } catch { return [] }
    }
    async function view(who: string | null): Promise<unknown> {
      const [rows, changes] = await Promise.all([presets(), history()])
      const values = host.current()
      return {
        account: who, editable: isAdmin(who), adminsConfigured: host.admins.length > 0, revision: revision(),
        fields: FIELDS.map(({ key, kind, title, help, format }) => ({ key, kind, title, help, format, value: values[key] })),
        presets: rows, warnings: warningsOf(String(values.agentPreset ?? ''), rows), history: changes,
      }
    }

    // 一次只存一个：两个人同时保存时，后一个要看到前一个的结果
    let queue: Promise<unknown> = Promise.resolve()
    async function save(who: string | null, body: Record<string, unknown>): Promise<void> {
      if (typeof body.revision !== 'number') throw new Rejected(400, '缺 revision，请刷新页面')
      if (body.revision !== revision()) throw new Rejected(409, '配置刚被别人改过，请刷新页面后再改')
      const before = host.current()
      const patch = checkPatch(body.patch, await presets())
      const changed = Object.entries(patch).filter(([key, to]) => JSON.stringify(before[key]) !== JSON.stringify(to))
      if (!changed.length) return
      try {
        await settings.update(ns(), Object.fromEntries(changed), body.revision)
      } catch (e) {
        if ((e as { code?: unknown }).code === 'SETTINGS_CONFLICT') throw new Rejected(409, '配置刚被别人改过，请刷新页面后再改')
        throw e
      }
      const record: ConfigChange = { ts: new Date().toISOString(), by: who, changes: Object.fromEntries(changed.map(([key, to]) => [key, { from: before[key] ?? '', to }])) }
      ctx.logger.info('client-api: 配置已修改 by=%s %s', who ?? '未知', JSON.stringify(record.changes))
      try {
        await mkdir(dirname(host.historyFile), { recursive: true })
        await appendFile(host.historyFile, JSON.stringify(record) + '\n', { mode: 0o640 })
      } catch (e) { ctx.logger.warn('client-api: 配置修改记录没写下：%s', e instanceof Error ? e.message : String(e)) }
    }

    const send = (res: ServerResponse, status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    scope.effect(() => scope.webServer.register({
      kind: 'prefix', path: route, auth: 'required',
      handler: async (req, res, peer) => {
        try {
          if (peer?.principal.kind !== 'owner') throw new Rejected(403, '需要登录工作台')
          const path = new URL(req.url ?? '/', 'http://placeholder').pathname.slice(route.length).replace(/\/+$/, '') || '/'
          const who = accountOf(req)
          if (path === '/' && req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' })
            return void res.end(PAGE)
          }
          if (path !== '/api/config') throw new Rejected(404, '没有这个地址')
          if (req.method === 'GET') return send(res, 200, await view(who))
          if (req.method !== 'POST') throw new Rejected(405, '只支持 GET 和 POST')
          if (req.headers[HEADER] !== '1') throw new Rejected(403, '写操作要带请求头 ' + HEADER + ': 1')
          if (!isAdmin(who)) throw new Rejected(403, '只有管理员能改（当前账号：' + (who ?? '认不出') + '）')
          const body = await readBody(req)
          const job = queue.then(() => save(who, body))
          queue = job.catch(() => {})
          await job
          return send(res, 200, await view(who))
        } catch (e) {
          if (e instanceof Rejected) return send(res, e.status, { error: e.message })
          ctx.logger.warn('client-api: 配置页请求失败：%s', e instanceof Error ? e.stack : String(e))
          return send(res, 500, { error: '没有保存成功：' + (e instanceof Error ? e.message : String(e)) })
        }
      },
    }), 'client-api.config-page')
  })
  ctx.inject(['settings' as never, 'dshServePages' as never], (scope: Context) => {
    const pages = scope.get('dshServePages' as never) as unknown as PagesService
    scope.effect(() => pages.register({
      path: route + '/', title: '客户端接入配置', group: 'other', order: 10,
      description: '从客户端进来的会话用哪个预设、接收哪些组件、把哪些字段传给模型；改完立即生效',
    }), 'client-api.portal-entry')
  })
}
