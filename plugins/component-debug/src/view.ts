import { RECORD_TYPE, type ComponentRecord } from './record.ts'

/** 折叠时显示的那一行 */
export function summaryOf(record: ComponentRecord): string {
  const head = '组件事件 ' + record.type + (record.scene ? '（' + record.scene + '）' : '')
  if (record.problem) return head + ' · 会被丢弃：' + record.problem
  return head + (record.notes?.length ? ' · 有 ' + record.notes.length + ' 条注意' : '')
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export type Tip = { stage: 'received' | 'understood' | 'querying'; text: string }
export type TipsState = { items: readonly Tip[]; done: boolean }
type ViewEvent = { type: string; data: unknown }

export function tipOf(record: unknown): Tip | undefined {
  const row = object(record)
  const data = object(row?.data)
  if (row?.type !== 'tips' || row.problem || typeof data?.text !== 'string') return undefined
  const { stage, text } = data
  if ((stage === 'received' || stage === 'understood' || stage === 'querying') && text.trim()) {
    return { stage, text: text.trim() }
  }
}

export function matchTips(event: ViewEvent) {
  const data = object(event.data)
  if (typeof data?.turn !== 'number') return null
  if (event.type === 'turn/start') return { id: String(data.turn), role: 'start' as const }
  if (event.type === 'turn/end' || (event.type === RECORD_TYPE && tipOf(data)) ||
      (event.type === 'assistant/message' && isFinalText(data))) {
    return { id: String(data.turn), role: 'update' as const }
  }
  return null
}

function isFinalText(data: Record<string, unknown>) {
  const content = object(data.message)?.content
  if (!Array.isArray(content)) return false
  const parts = content.map(object)
  return parts.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) &&
    !parts.some(part => part?.type === 'tool-call')
}

export function updateTips(state: TipsState, event: ViewEvent): TipsState {
  if (state.done) return state
  if (event.type === 'turn/end' || event.type === 'assistant/message') return { items: state.items, done: true }
  const item = tipOf(event.data)
  if (!item || state.items.some(previous => previous.stage === item.stage)) return state
  return { items: [...state.items, item], done: false }
}

/** 预览仅接收坐标轴折线图和柱状图，对外发送的原始配置保持原样。 */
export function previewOption(data: unknown) {
  const option = object(data)
  const xAxis = object(option?.xAxis)
  const yAxis = object(option?.yAxis)
  const horizontal = yAxis?.type === 'category'
  const category = horizontal ? yAxis : xAxis
  const value = horizontal ? xAxis : yAxis
  const categories: unknown = category?.data
  if (category?.type !== 'category' || value?.type !== 'value' ||
      !Array.isArray(categories) || categories.length === 0 || !categories.every(item => typeof item === 'string') ||
      !Array.isArray(option?.series) || option.series.length === 0) return undefined

  const series = []
  for (const entry of option.series) {
    const item = object(entry)
    if ((item?.type !== 'line' && item?.type !== 'bar') || !Array.isArray(item.data) ||
        item.data.length !== categories.length ||
        !item.data.every(part => part === null || (typeof part === 'number' && Number.isFinite(part)))) return undefined
    series.push({
      name: typeof item.name === 'string' ? item.name : '',
      type: item.type, data: [...item.data], connectNulls: false, barMaxWidth: 36,
    })
  }

  const title = object(option.title)?.text
  const dimension = { type: 'category', data: [...categories], inverse: horizontal && category.inverse === true,
    axisLabel: { color: 'currentColor', width: horizontal ? 140 : 90, overflow: 'truncate' } }
  const measure = {
    type: 'value', name: typeof value.name === 'string' ? value.name : '',
    nameTextStyle: { color: 'currentColor' }, axisLabel: { color: 'currentColor' },
    splitLine: { lineStyle: { color: 'currentColor', opacity: 0.22 } },
  }
  return {
    animation: false,
    backgroundColor: 'transparent',
    title: { text: typeof title === 'string' ? title : '', textStyle: { color: 'currentColor' } },
    grid: { left: horizontal ? 154 : 58, right: 36, top: 66, bottom: series.length > 1 ? 62 : 40 },
    tooltip: { trigger: 'axis', renderMode: 'richText', confine: true },
    ...(series.length > 1 ? { legend: { type: 'scroll', bottom: 0, textStyle: { color: 'currentColor' } } } : {}),
    xAxis: horizontal ? measure : dimension,
    yAxis: horizontal ? dimension : measure,
    series,
  }
}
