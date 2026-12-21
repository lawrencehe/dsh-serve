import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emittedComponent, RESERVED_EVENTS as CLIENT_API_RESERVED } from '../../client-api/src/protocol.ts'
import { RECORD_TYPE, RESERVED_EVENTS, toRecord } from '../src/record.ts'
import { matchTips, previewOption, summaryOf, updateTips, type TipsState } from '../src/view.ts'

const circular: Record<string, unknown> = {}
circular.self = circular
const CASES: Record<string, unknown>[] = [
  { type: 'table', scene: 'ask', data: { content: '| a |' } },
  { type: 'table' }, { type: 'table', scene: '', data: null }, { type: 'echarts', scene: 'ask', data: { f: () => 1, n: 1, u: undefined } },
  { type: 'multi-question', scene: 'task', data: {} }, { type: 'Table', data: {} }, { type: '1a' }, { type: '' }, { data: {} }, { type: 3 },
  { type: 'message' }, { type: 'message_end' }, { type: 'card', data: circular }, { type: 'card', data: 1n }, { type: 'voice', data: 'text' },
]

test('能不能下发、下发什么内容，与 client-api 一致', () => {
  for (const c of CASES) {
    const record = toRecord({ sessionId: 's', ...c }, 10_000)
    const part = emittedComponent({ sessionId: 's', ...c } as never)
    assert.equal(record.problem === undefined, part.kind === 'component', String(c.type))
    if (part.kind === 'component') assert.deepEqual([record.type, record.scene, record.data], [part.type, part.scene, part.data])
  }
  assert.deepEqual([...RESERVED_EVENTS].sort(), [...CLIENT_API_RESERVED].sort())
})

test('提示：多余字段、缺 scene、内容过长', () => {
  const extra = toRecord({ sessionId: 's', type: 'table', scene: 'ask', title: 'x', data: {} }, 10_000)
  assert.equal(extra.problem, undefined)
  assert.match(extra.notes!.join(), /title/)
  assert.match(toRecord({ type: 'table', data: {} }, 10_000).notes!.join(), /scene/)
  const long = toRecord({ type: 'table', scene: 'ask', data: { content: 'x'.repeat(2000) } }, 1000)
  assert.equal((long.data as string).length, 1000)
  assert.match(long.notes!.join(), /完整内容/)
  assert.equal(toRecord({ type: 'table', scene: 'ask', data: {} }, 1000).notes, undefined)
})

test('折叠行：正常、有注意、会被丢弃', () => {
  assert.equal(summaryOf({ type: 'table', scene: 'ask', data: {} }), '组件事件 table（ask）')
  assert.equal(summaryOf({ type: 'table', data: {}, notes: ['a'] }), '组件事件 table · 有 1 条注意')
  assert.match(summaryOf(toRecord({ type: 'multi-question', scene: 'task', data: {} }, 1000)), /multi-question（task） · 会被丢弃：type 不合法/)
})

test('图表预览保留零值、缺失值和设备标签，只把支持的字段交给渲染器', () => {
  const data = {
    title: { text: '设备对比', link: 'https://example.invalid' },
    tooltip: { renderMode: 'html', formatter: '<b>tooltip</b>' },
    xAxis: { type: 'value', name: 'L' },
    yAxis: { type: 'category', inverse: true, data: ['A', 'B', 'C'] },
    series: [{ name: '油耗', type: 'bar', data: [0, null, 18] }],
    graphic: [{ type: 'image' }],
  }
  const original = structuredClone(data)
  const option = previewOption(data)!
  assert.ok('data' in option.yAxis)

  assert.deepEqual(option.yAxis.data, ['A', 'B', 'C'])
  assert.deepEqual(option.series[0]!.data, [0, null, 18])
  assert.equal(option.tooltip.renderMode, 'richText')
  assert.equal('graphic' in option || 'link' in option.title, false)
  assert.deepEqual(data, original)
})

test('不预览不支持的图表、截断的记录或数据长度与横轴不符的记录', () => {
  assert.equal(previewOption('{"series":'), undefined)
  assert.equal(previewOption({ series: [{ type: 'pie', data: [2] }] }), undefined)
  assert.equal(previewOption({
    xAxis: { type: 'category', data: ['2026-12-18'] }, yAxis: { type: 'value' },
    series: [{ type: 'line', data: [1, 2] }],
  }), undefined)
})

test('进度逐条累积，工具步骤的文字保留进度，最终正文收起进度', () => {
  let state: TipsState = { items: [], done: false }
  assert.deepEqual(matchTips({ type: 'turn/start', data: { turn: 1 } }), { id: '1', role: 'start' })
  for (const stage of ['received', 'understood', 'querying']) {
    const event = { type: RECORD_TYPE, data: { turn: 1, type: 'tips', data: { stage, text: stage } } }
    assert.deepEqual(matchTips(event), { id: '1', role: 'update' })
    state = updateTips(updateTips(state, event), event)
  }
  assert.deepEqual(state.items.map(item => item.stage), ['received', 'understood', 'querying'])
  const assistantEvent = (content: object[]) => ({ type: 'assistant/message', data: { turn: 1, message: { content } } })
  const text = { type: 'text', text: '回答内容' }
  assert.equal(matchTips(assistantEvent([text, { type: 'tool-call' }])), null)
  const final = assistantEvent([text])
  assert.deepEqual(matchTips(final), { id: '1', role: 'update' })
  assert.equal(updateTips(state, final).done, true)
  assert.equal(updateTips(state, { type: 'turn/end', data: { turn: 1 } }).done, true)
})
