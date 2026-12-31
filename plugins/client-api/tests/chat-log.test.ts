import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { startChatLog, type TurnResult } from '../src/chat-log.ts'

type Row = { level: string; event: string; fields: Record<string, any> }

function setup({ trace, service = true }: { trace?: string; service?: boolean | 'throws' } = {}) {
  const rows: Row[] = []
  const write = (level: string) => (event: string, fields: Record<string, any>) => { if (service === 'throws') throw new Error('日志坏了'); rows.push({ level, event, fields }) }
  const ctx = { get: (name: string) => name === 'dshServeLog' && service ? { logger: (p: string, m: string) => { assert.equal(p + '/' + m, 'client-api/chat'); return { info: write('info'), warn: write('warn'), error: write('error') } } } : undefined }
  const res = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false })
  const log = startChatLog(ctx as unknown as Context, { headers: trace ? { 'x-trace-id': trace } : {} } as unknown as IncomingMessage, res as unknown as ServerResponse)
  const sent = (): void => { res.writableFinished = true; res.emit('finish'); res.emit('close') }
  const gone = (): void => { res.destroyed = true; res.emit('close') }
  return { log, rows, sent, gone }
}
const RESULT: TurnResult = { sessionId: 's1', messageId: 'm1', chars: 5, components: 0, stopped: false, reason: 'completed' }
const ASK = { user: 'u1', sessionId: '', chars: 3, files: 0, streaming: true }

test('正常一问：收到、结束各一条，编号相同；响应发完才算 completed', () => {
  const { log, rows, sent } = setup({ trace: 'abc-123' })
  log.received(ASK)
  log.finished(RESULT)
  assert.equal(rows.length, 1, '响应还没发完，不能先记结束')
  sent()
  assert.deepEqual(rows.map(r => [r.level, r.event]), [['info', 'chat.received'], ['info', 'chat.finished']])
  assert.equal(rows[0]!.fields.reqId, rows[1]!.fields.reqId)
  assert.ok(!('sessionId' in rows[0]!.fields), '新会话还没有会话号')
  const { outcome, sessionId, user, traceId, empty, ms } = rows[1]!.fields
  assert.deepEqual([outcome, sessionId, user, traceId, empty, typeof ms], ['completed', 's1', 'u1', 'abc-123', undefined, 'number'])
})

test('看着正常其实有问题的：空白回答标 empty，答到一半出错仍是 error', () => {
  const a = setup(); a.log.finished({ ...RESULT, chars: 0 }); a.sent()
  assert.deepEqual([a.rows[0]!.level, a.rows[0]!.fields.outcome, a.rows[0]!.fields.empty], ['warn', 'completed', true])
  const onlyCard = setup(); onlyCard.log.finished({ ...RESULT, chars: 0, components: 1 }); onlyCard.sent()
  assert.deepEqual([onlyCard.rows[0]!.level, onlyCard.rows[0]!.fields.empty], ['info', undefined], '只有组件不算空白')
  const b = setup(); b.log.finished({ ...RESULT, error: { message: '断了' }, reason: 'error' }); b.sent()
  assert.deepEqual([b.rows[0]!.level, b.rows[0]!.fields.outcome, b.rows[0]!.fields.partial], ['error', 'error', true])
  const c = setup(); c.log.finished({ ...RESULT, chars: 0, error: new Error('x'), reason: 'error' }); c.sent()
  assert.equal(c.rows[0]!.fields.partial, false)
})

test('对方先断开、用户停止、被打断，分得清', () => {
  const during = setup(); during.gone(); during.log.finished(RESULT)
  assert.deepEqual([during.rows[0]!.level, during.rows[0]!.fields.outcome], ['warn', 'disconnected'])
  const atEnd = setup(); atEnd.log.finished(RESULT); atEnd.gone()
  assert.equal(atEnd.rows[0]!.fields.outcome, 'disconnected')
  const stop = setup(); stop.gone(); stop.log.finished({ ...RESULT, stopped: true, reason: 'aborted' })
  assert.deepEqual([stop.rows[0]!.level, stop.rows[0]!.fields.outcome], ['info', 'stopped'], '点停止通常也会断开连接，算停止')
  const cut = setup(); cut.log.finished({ ...RESULT, reason: 'aborted' }); cut.sent()
  assert.deepEqual([cut.rows[0]!.level, cut.rows[0]!.fields.outcome], ['warn', 'interrupted'])
  const down = setup(); down.log.failed(new Error('存储已关'), 500, { sessionId: 's1', stopping: true })
  assert.deepEqual([down.rows[0]!.level, down.rows[0]!.fields.outcome, down.rows[0]!.fields.sessionId], ['warn', 'interrupted', 's1'], '停服务时的失败不算故障')
  const broke = setup(); broke.log.failed(new Error('存储不通'), 500, { sessionId: 's1' })
  assert.deepEqual([broke.rows[0]!.level, broke.rows[0]!.fields.outcome], ['error', 'error'])
})

test('每个请求只有一条结局；不合规的 traceId 不收；没有日志服务或它坏了都不影响', () => {
  const a = setup({ trace: 'x\n注入' }); a.log.rejected(429, 'too_many_requests'); a.log.failed(new Error('x'), 500); a.log.finished(RESULT); a.sent()
  assert.deepEqual(a.rows.map(r => [r.level, r.event, r.fields.status]), [['warn', 'chat.rejected', 429]])
  assert.ok(!('traceId' in a.rows[0]!.fields))
  for (const service of [false, 'throws'] as const) { const b = setup({ service }); b.log.received(ASK); b.log.finished(RESULT); b.sent(); assert.equal(b.rows.length, 0) }
})
