/** 用真的 cordis 和会话存储装上插件：记录写进会话、嵌套写入、找不到会话、不影响发送方。网页端显示见 README「验证」。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, type SessionEvent, type SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionStore, { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import * as plugin from '../src/index.ts'
import { RECORD_TYPE, type ComponentRecord } from '../src/record.ts'

class MemoryData extends SessionDataService {
  protected override createData(header: any, options: any): Promise<any> {
    return Promise.resolve(new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this))
  }
  open(): Promise<never> { return Promise.reject(new Error('not used')) }
}

async function setup() {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemoryData)
  await ctx.plugin(plugin, { maxDataChars: 10_000 })
  const id = 's1' as SessionId
  const session = ctx.sessions.prepare(await ctx.sessionData.create(buildSessionHeader(id, {}), {}), { mode: 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  const records = () => session.snapshotEvents().map((e: SessionEvent) => pluginRecordOf(e))
    .filter(r => r?.type === RECORD_TYPE).map(r => r!.data as ComponentRecord)
  return { ctx, session, records }
}

test('组件写进所在会话，带 ignorable 标记，坏组件也记录并写明原因', async () => {
  const { ctx, session, records } = await setup()
  ctx.emit('dsh-serve/component', { sessionId: 's1', scene: 'ask', type: 'table', data: { content: '| a |' } })
  ctx.emit('dsh-serve/component', { sessionId: 's1', scene: 'task', type: 'multi-question', data: {} })
  assert.deepEqual(records()[0], { type: 'table', scene: 'ask', data: { content: '| a |' } })
  assert.match(records()[1]!.problem!, /type 不合法/)
  assert.ok(session.snapshotEvents().every((e: SessionEvent) => e.ignorable === true))
  await ctx.fiber.dispose()
})

test('在会话事件的监听里发组件（dsh 不允许嵌套写入）：稍后补记，不丢', async () => {
  const { ctx, session, records } = await setup()
  ctx.on('session/event', (_s, e) => {
    if (e.type === 'turn/start') ctx.emit('dsh-serve/component', { sessionId: 's1', scene: 'ask', type: 'card', data: { n: 1 } })
  })
  session.append('turn/start', { turn: 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(records(), [{ type: 'card', scene: 'ask', data: { n: 1 } }])
  await ctx.fiber.dispose()
})

test('会话不存在、缺字段、空 payload：不抛错，不影响发送方', async () => {
  const { ctx, records } = await setup()
  for (const bad of [{ sessionId: 'nope', type: 'table' }, { type: 'table' }, undefined, null]) {
    assert.doesNotThrow(() => ctx.emit('dsh-serve/component', bad as never))
  }
  assert.deepEqual(records(), [])
  await ctx.fiber.dispose()
})

test('本地进度记录顺序在用户问题之后，同批收到的提示保持顺序', async () => {
  const { ctx, session, records } = await setup()
  session.append('turn/start', { turn: 1 })
  const data = { stage: 'received', text: '收到。' }
  ctx.emit('dsh-serve/component', { sessionId: 's1', scene: 'ask', type: 'tips', data })
  assert.deepEqual(records(), [])
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: crypto.randomUUID() as UserMessage['id'], role: 'user',
    source: { kind: 'user' }, content: [{ type: 'text', text: '请查工时。' }],
  }, { surfaceOp: 'append' })
  const next = { stage: 'understood', text: '这次查看作业工时。' }
  ctx.emit('dsh-serve/component', { sessionId: 's1', scene: 'ask', type: 'tips', data: next })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(records(), [
    { type: 'tips', scene: 'ask', turn: 1, data },
    { type: 'tips', scene: 'ask', turn: 1, data: next },
  ])
  assert.deepEqual(session.snapshotEvents().map(event => event.type).slice(-3),
    ['user/message', RECORD_TYPE, RECORD_TYPE])
  await ctx.fiber.dispose()
})
