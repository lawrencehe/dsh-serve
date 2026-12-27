/** 测试公共部分：每个用例一个独立 schema；可注入故障的 TCP 代理 */
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import pg from 'pg'
import * as plugin from '../src/index.ts'
import { PgStore } from '../src/store.ts'

const raw = process.env.DSH_SERVE_TEST_PG_URL
/** 没配测试库时跳过要连库的用例；CI 里必须配 */
export const hasPg = Boolean(raw)
if (!raw) {
  if (process.env.CI) throw new Error('CI 里必须设置 DSH_SERVE_TEST_PG_URL')
  console.warn('未设置 DSH_SERVE_TEST_PG_URL，跳过 session-postgres 的连库用例')
}
export const url = new URL(raw ?? 'postgres://u:p@127.0.0.1:1/none')
export const PASSWORD_ENV = 'DSH_SERVE_TEST_PG_PASSWORD'
process.env[PASSWORD_ENV] = decodeURIComponent(url.password)

export const admin = new pg.Pool({ connectionString: url.href, max: 4 })
export const freshSchema = (): string => 't_' + randomUUID().replaceAll('-', '')
const used = new Set<string>()

export function config(schema: string, overrides: Partial<plugin.Config> = {}): plugin.Config {
  used.add(schema)
  return plugin.Config({
    host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: url.username, passwordEnv: PASSWORD_ENV, schema, ...overrides,
  } as plugin.Config)
}

/** 连同提供方自己的 fiber 一起返回：上游契约要求只卸提供方、上下文还在（直接销毁根上下文不保证先后） */
export async function mountProvider(schema: string, overrides: Partial<plugin.Config> = {}) {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  const provider = await ctx.plugin(plugin, config(schema, overrides))
  return { ctx, provider }
}

export async function mount(schema: string, overrides: Partial<plugin.Config> = {}): Promise<Context> {
  return (await mountProvider(schema, overrides)).ctx
}

export function rawStore(schema: string): PgStore {
  used.add(schema)
  return new PgStore({
    host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: url.username, password: () => process.env[PASSWORD_ENV] ?? '',
    schema, ssl: false, instance: 'raw', turnLeaseMs: 300_000, poolMax: 4, connectTimeoutMs: 2000, statementTimeoutMs: 5000, onIdleError: () => {},
  })
}

export async function dropSchemas(): Promise<void> {
  for (const schema of used) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
  used.clear()
}

/** 转发到测试库的代理：down 时拒绝连接；loseNextCommitReply 把 COMMIT 交给库，但不让客户端收到结果 */
export class FaultProxy {
  port = 0
  commitsLost = 0
  private mode: 'up' | 'down' | 'lose-commit' = 'up'
  private readonly sockets = new Set<net.Socket>()
  private readonly server = net.createServer((client) => {
    if (this.mode === 'down') { client.destroy(); return }
    const upstream = net.connect(Number(url.port), url.hostname)
    let swallow = false
    for (const s of [client, upstream]) {
      this.sockets.add(s)
      s.on('error', () => {})
      s.on('close', () => { this.sockets.delete(s) })
    }
    client.on('data', (chunk) => {
      if (this.mode === 'lose-commit' && chunk.includes('COMMIT')) {
        this.mode = 'up'
        swallow = true
        this.commitsLost += 1
      }
      upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      // 库已经回了 COMMIT 的结果，说明提交成功；这时断开客户端
      if (swallow) { client.destroy(); upstream.destroy(); return }
      client.write(chunk)
    })
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
  })

  async start(): Promise<this> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as net.AddressInfo).port
    return this
  }
  loseNextCommitReply(): void { this.mode = 'lose-commit' }
  /** 断开现有连接，返回断了几个；新连接照常接受 */
  dropConnections(): number {
    const count = this.sockets.size
    for (const s of this.sockets) s.destroy()
    return count
  }
  down(): void { this.mode = 'down'; this.dropConnections() }
  up(): void { this.mode = 'up' }
  async stop(): Promise<void> {
    this.dropConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}
