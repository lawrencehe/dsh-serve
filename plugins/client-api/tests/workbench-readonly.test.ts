/** 工作台只读：假的网关和注册表，只测判断逻辑；真实 dsh 上的行为在 tests/e2e/workbench-readonly.mjs */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { guardWorkbench, READONLY_MESSAGE, sessionIdsOf, UNKNOWN_MESSAGE } from '../src/workbench-readonly.ts'

interface Setup { owned?: string[]; fail?: boolean; live?: string[]; headers?: Record<string, { origin?: string; parentSession?: string }>; workspaces?: Record<string, string[]>; gateway?: object }

function setup(o: Setup = {}) {
  const passed: { endpoint: string; args: any }[] = [], logs: string[] = [], undo: (() => void)[] = [], asked: string[][] = []
  class Gateway { async prepareInvocation(r: any): Promise<unknown> { passed.push({ endpoint: r.namespace + '/' + r.method, args: r.args }); return 'passed' } }
  const gateway = (o.gateway ?? new Gateway()) as Gateway
  const services: Record<string, unknown> = {
    typertGateway: gateway,
    typert: {
      local: { get: (e: string) => ({ endpoint: e, parameters: e === 'someFuture/write' ? [{ wire: 'targetSession', lookup: 'session' }] : [] }) },
      lookups: { get: (k: string) => k === 'session' ? { resource: 'session' } : undefined },
    },
    sessions: { get: () => undefined },
    sessionQuery: { observeSession: async (id: string) => {
      const header = o.headers?.[id]
      if (!header) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      return { header, [Symbol.dispose]() {} }
    } },
    workspaceRegistry: { get: (id: string) => o.workspaces?.[id] && { sessionIds: o.workspaces[id] } },
  }
  const ctx = {
    get: (name: string) => services[name], agents: { get: (id: string) => o.live?.includes(id) ? {} : undefined },
    logger: { warn: (...a: unknown[]) => { logs.push('warn ' + a.join(' ')) }, error: (...a: unknown[]) => { logs.push('error ' + a.join(' ')) } },
    effect: (fn: () => () => void) => { undo.push(fn()) },
  } as unknown as Context
  guardWorkbench(ctx, async (ids) => { asked.push(ids); if (o.fail) throw new Error('库断了'); return ids.some(id => o.owned?.includes(id)) })
  const call = (endpoint: string, args: object): Promise<any> => {
    const [namespace, method] = endpoint.split('/')
    return (gateway as any).prepareInvocation({ namespace, method, args }, new AbortController())
  }
  return { call, passed, logs, asked, gateway, dispose: () => { for (const f of undo) f() } }
}
const deny = (reason: string, message: string) => (e: any) => e.isDSHRemoteError === true && e.code === 'remote-access/denied' && e.details.reason === reason && e.message === message
const readonly = deny('client-session-readonly', READONLY_MESSAGE), unknown = deny('client-session-unknown', UNKNOWN_MESSAGE)

test('找得到调用指向的会话：直接参数、请求体、子 agent、定时任务的投递目标', () => {
  assert.deepEqual(sessionIdsOf({ agentId: 'a' }), ['a'])
  assert.deepEqual(sessionIdsOf({ request: { sessionId: 'b', content: [{ type: 'text', text: 'sessionId' }] } }), ['b'])
  assert.deepEqual(sessionIdsOf({ request: { address: { kind: 'subagent', childSessionId: 'c' } } }), ['c'])
  assert.deepEqual(sessionIdsOf({ request: { target: { kind: 'session', sessionId: 'd' } } }), ['d'])
  assert.deepEqual(sessionIdsOf({ request: { id: 't', patch: { target: { kind: 'session', sessionId: 'e' } } } }), ['e'])
  assert.deepEqual(sessionIdsOf({ request: { query: 'x' }, x: null, y: ['z'] }), [])
})

test('用户会话：没列出的方法一律拒绝，包括 dsh 以后新增的；不带会话的调用不查归属', async () => {
  const s = setup({ owned: ['u'] })
  for (const [e, args] of [['session/prompt', { request: { sessionId: 'u' } }], ['session/cancel', { request: { sessionId: 'u' } }], ['someFuture/write', { targetSession: 'u' }]] as const) await assert.rejects(s.call(e, args), readonly)
  assert.equal(s.passed.length, 0)
  assert.equal(s.logs.length, 3)
  const n = s.asked.length
  assert.equal(await s.call('settings/describe', {}), 'passed')
  assert.equal(await s.call('session/page', { request: { sessionId: 'u' } }), 'passed')
  assert.equal(await s.call('session/fork', { request: { sessionId: 'u' } }), 'passed')
  assert.equal(s.asked.length, n, '读和不带会话的调用不该查库')
  assert.equal(await s.call('session/prompt', { request: { sessionId: 'dev' } }), 'passed')
})

test('子 agent 沿父会话往上找，成环也会停；分叉出来的不算', async () => {
  const s = setup({ owned: ['u'], headers: { child: { origin: 'subagent', parentSession: 'u' }, grand: { origin: 'subagent', parentSession: 'child' }, fork: { parentSession: 'u' }, side: { origin: 'side', parentSession: 'u' }, l1: { origin: 'subagent', parentSession: 'l2' }, l2: { origin: 'subagent', parentSession: 'l1' } } })
  await assert.rejects(s.call('subagents/prompt', { request: { childSessionId: 'grand' } }), readonly)
  for (const id of ['fork', 'side', 'l1']) assert.equal(await s.call('session/prompt', { request: { sessionId: id } }), 'passed', id)
})

test('整个工作区的操作：里面有用户会话就拒绝；没有的、只调顺序的、在里面新建会话照常', async () => {
  const s = setup({ owned: ['u'], workspaces: { w1: ['x', 'u'], w2: ['x'] } })
  for (const e of ['workspace/archiveAllSessions', 'workspace/delete', 'workspace/rename']) await assert.rejects(s.call(e, { request: { workspaceId: 'w1' } }), readonly)
  assert.equal(await s.call('workspace/delete', { request: { workspaceId: 'w2' } }), 'passed')
  assert.equal(await s.call('workspace/insertBefore', { request: { workspaceId: 'w1' } }), 'passed')
  assert.equal(await s.call('session/create', { request: { workspaceId: 'w1' } }), 'passed')
})

test('点开用户会话不恢复：follow 去掉 activate；会恢复会话的读方法在它不在内存时给空结果', async () => {
  const s = setup({ owned: ['u', 'v'], live: ['v'] })
  await s.call('session/follow', { request: { address: { kind: 'session', sessionId: 'u' }, activate: true, maxMessages: 5 } })
  assert.deepEqual(s.passed.at(-1)!.args.request, { address: { kind: 'session', sessionId: 'u' }, activate: false, maxMessages: 5 })
  await s.call('session/follow', { request: { address: { kind: 'session', sessionId: 'dev' }, activate: true } })
  assert.equal(s.passed.at(-1)!.args.request.activate, true, '研发自己的会话照常恢复')
  const cold = await s.call('commands/list', { agentId: 'u' })
  assert.deepEqual(cold.method(), [])
  assert.equal(await s.call('commands/list', { agentId: 'v' }), 'passed')
  assert.equal(await s.call('commands/list', { agentId: 'dev' }), 'passed')
})

test('查不到归属：写操作拒绝并说明原因，读操作照常但不恢复会话', async () => {
  const s = setup({ fail: true })
  await assert.rejects(s.call('session/prompt', { request: { sessionId: 'x' } }), unknown)
  assert.equal(await s.call('session/page', { request: { sessionId: 'x' } }), 'passed')
  await s.call('session/follow', { request: { address: { kind: 'session', sessionId: 'x' }, activate: true } })
  assert.equal(s.passed.at(-1)!.args.request.activate, false)
})

test('dsh 没有 prepareInvocation：只记错误日志，不抛错；卸载后还原', () => {
  const missing = setup({ gateway: {} })
  assert.ok(missing.logs[0]?.startsWith('error') && missing.logs[0].includes('没有生效'))
  const s = setup()
  assert.ok(Object.hasOwn(s.gateway, 'prepareInvocation'))
  s.dispose()
  assert.ok(!Object.hasOwn(s.gateway, 'prepareInvocation'))
})
