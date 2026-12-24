/** 浏览器端的组件记录、原始数据、可选图表预览和调试参数界面。 */
import { createDebugParams } from './debug-params.ts'
import { RECORD_TYPE, type ComponentRecord } from './record.ts'
import { matchTips, previewOption, summaryOf, tipOf, updateTips, type Tip, type TipsState } from './view.ts'

const PACKAGE = '@dsh-serve/dsh-plugin-component-debug'
const KIND = 'dsh-serve-component-debug'
const TIPS_KIND = 'dsh-serve-tips'
const CONFIG_SLOT = 'plugins.bundle.config'

function localSwitch(key: string) {
  function stored() {
    try { return window.localStorage.getItem(key) === 'true' } catch { return false }
  }
  let enabled = stored()
  const listeners = new Set<() => void>()
  return {
    read: () => enabled,
    subscribe(listener: () => void) {
      const sync = (event: StorageEvent) => {
        if (event.key !== null && event.key !== key) return
        enabled = stored()
        listener()
      }
      listeners.add(listener)
      window.addEventListener('storage', sync)
      return () => {
        listeners.delete(listener)
        window.removeEventListener('storage', sync)
      }
    },
    set(value: boolean) {
      enabled = value
      try { window.localStorage.setItem(key, String(value)) } catch { /* 当前页面仍可切换。 */ }
      for (const listener of listeners) listener()
    },
  }
}

const charts = localSwitch('dsh-serve.component-debug.preview-charts')
const tips = localSwitch('dsh-serve.component-debug.show-tips')

// dsh 的浏览器端类型包没有随 CLI 发布完整，这里只声明用到的部分
type Match = { event: { type: string; seq: number; data: unknown }; location: unknown }
type NodeContext = { key: string; id: string; start?: Match }
type BrowserContext = {
  uiConversation: { events: { register(definition: object): () => void } }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register<P>(options: { name: string; key?: string; id?: string; order?: number }, component: (props: P) => unknown): () => void
  }
}
type React = {
  createElement(tag: string | ((props: { data: unknown }) => unknown), props: object | null, ...children: unknown[]): unknown
  useEffect(effect: () => void | (() => void), deps: unknown[]): void
  useRef<T>(initial: T): { current: T }
  useState<T>(initial: T): [T, (value: T) => void]
  useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, snapshot: () => T): T
}
type Require = {
  (id: 'react'): React
  async(id: './client.echarts.js'): Promise<typeof import('./chart-renderer.ts')>
}

const definition = {
  kind: KIND,
  target: 'chat',
  match: (event: Match['event']) => (event.type === RECORD_TYPE && !tipOf(event.data)
    ? { id: String(event.seq), role: 'start' } : null),
  start: (_context: NodeContext, match: Match) => match.event.data,
  update: (context: { state: unknown }) => context.state,
  buildViewNode(context: NodeContext) {
    const { start } = context
    if (!start) return null
    return {
      key: context.key, kind: KIND, id: context.id, target: 'chat', anchorSeq: start.event.seq,
      // turn：回答结束后不随工具过程一起折叠
      location: start.location, visibility: 'visible', groupTree: 'turn', data: start.event.data,
    }
  },
}

const tipsDefinition = {
  kind: TIPS_KIND,
  target: 'chat',
  match: matchTips,
  start: (): TipsState => ({ items: [], done: false }),
  update: ({ state }: { state: TipsState }, match: Match) => updateTips(state, match.event),
  buildViewNode({ key, id, matches, state }: NodeContext & { matches: readonly Match[]; state: TipsState }) {
    const first = matches.find(match => match.event.type === RECORD_TYPE)
    return first ? {
      key, id, kind: TIPS_KIND, target: 'chat', anchorSeq: first.event.seq, location: first.location,
      visibility: state.done ? 'hidden' : 'visible', groupTree: 'turn', data: state.items,
    } : null
  },
}

const { __ModuleLoader__: loader } = window as typeof window & {
  __ModuleLoader__: { load(module: { id: string; factory: (require: Require) => unknown }): void }
}

loader.load({
  id: PACKAGE,
  factory(require) {
    const react = require('react')
    const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = react
    const debugParams = createDebugParams(react as Parameters<typeof createDebugParams>[0])

    function PreviewSettings() {
      const chartEnabled = useSyncExternalStore(charts.subscribe, charts.read)
      const tipsEnabled = useSyncExternalStore(tips.subscribe, tips.read)
      return h('section', null,
        h('h3', null, '本地组件预览'),
        ...([
          ['在本地对话中渲染图表', chartEnabled, charts.set],
          ['在本地对话中显示进度提示', tipsEnabled, tips.set],
        ] as const).map(([label, checked, set]) => h('label', { key: label,
          style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox', role: 'switch', checked,
            onChange: (event: Event) => set((event.target as HTMLInputElement).checked),
          }), label)),
        h('p', null, '设置保存在当前浏览器。进度提示逐行显示，最终正文出现后收起。'))
    }

    function ChartPreview({ data }: { data: unknown }) {
      const ref = useRef<HTMLDivElement | null>(null)
      const [status, setStatus] = useState<'loading' | 'ready' | 'unsupported' | 'failed'>('loading')
      useEffect(() => {
        const option = previewOption(data)
        const host = ref.current
        if (!option || !host) {
          setStatus('unsupported')
          return
        }
        let active = true
        let dispose: (() => void) | undefined
        setStatus('loading')
        void require.async('./client.echarts.js').then(({ mountChart }) => {
          if (!active) return
          dispose = mountChart(host, option)
          setStatus('ready')
        }).catch(() => {
          if (active) setStatus('failed')
        })
        return () => {
          active = false
          dispose?.()
        }
      }, [data])
      const message = {
        loading: '正在加载图表…', ready: '', unsupported: '这条图表无法预览，可展开组件事件查看原始数据。',
        failed: '图表加载失败，可展开组件事件查看原始数据。',
      }[status]
      return h('div', { style: { margin: '8px 0' } },
        message ? h('p', { role: 'status' }, message) : null,
        h('div', { ref, role: 'img', 'aria-label': '本地图表预览', 'data-dsh-serve-chart': '',
          hidden: status === 'unsupported' || status === 'failed',
          style: { width: '100%', height: '320px', visibility: status === 'ready' ? 'visible' : 'hidden' } }),
      )
    }

    function ComponentRow({ node }: { node: { data: ComponentRecord } }) {
      const record = node.data
      const enabled = useSyncExternalStore(charts.subscribe, charts.read)
      const color = record.problem ? 'var(--dsw-alias-state-error-primary, #d93026)' : 'var(--dsw-alias-label-secondary)'
      const details = h('details', { 'data-dsh-serve-component': record.type, style: { fontSize: '0.85em', lineHeight: 1.6, margin: '4px 0' } },
        h('summary', { style: { cursor: 'pointer', color } }, summaryOf(record)),
        ...(record.notes ?? []).map((note, i) => h('div', { key: i, style: { color: 'var(--dsw-alias-label-secondary)' } }, '注意：' + note)),
        h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '24em', overflow: 'auto', margin: '4px 0' } },
          typeof record.data === 'string' ? record.data : JSON.stringify(record.data, null, 2)))
      if (!enabled || record.type !== 'echarts' || record.problem) return details
      return h('div', null, h(ChartPreview, { data: record.data }), details)
    }
    function TipsRows({ node }: { node: { data: readonly Tip[] } }) {
      const enabled = useSyncExternalStore(tips.subscribe, tips.read)
      if (!enabled) return null
      return h('div', { role: 'log', 'aria-label': '处理进度', style: {
        display: 'grid', gap: '4px', margin: '8px 0', color: 'var(--dsw-alias-label-secondary)', fontSize: '0.9em',
      } }, ...node.data.map(({ stage, text }) => h('p', { key: stage, style: { margin: 0 } }, text)))
    }
    return {
      inject: ['slots', 'uiConversation'],
      apply(ctx: BrowserContext) {
        ctx.uiConversation.events.register(definition)
        ctx.uiConversation.events.register(tipsDefinition)
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: KIND }, ComponentRow))
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: TIPS_KIND }, TipsRows))
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({ name: 'conversation.hero.options', id: 'dsh-serve-debug-params', order: 100 }, debugParams.HeroOption))
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'dsh-serve-debug-params', order: 100 }, debugParams.Dock))
        ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({ name: CONFIG_SLOT, key: PACKAGE }, PreviewSettings))
      },
    }
  },
})
