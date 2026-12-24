/**
 * 「调试参数」的界面：新建会话处的表单、输入框上方的参数显示。只管界面，参数由 client-api 保存、校验和带进对话；
 * 没装 client-api、版本太低或没开这个功能时，接口取不到，什么都不显示。
 */
export const DEBUG_PARAMS_PATH = '/dsh-serve/debug-params'
const USER_FIELD = 'user_id'

export type Option = { value: string; label?: string }
export type Field = { key: string; label?: string; options?: Option[] }
export type Catalog = { enabled: true; users: string[]; anyUser?: boolean; fields: Field[]; allowCustom?: boolean; contextKeys?: string[] }
export type Inputs = Record<string, string>
export type Custom = { key: string; value: string }
type Entry = { inputs: Inputs; locked: boolean }

/** 有返回就是下拉，没有就是自己填 */
export const optionsOf = (field: Field, catalog: Catalog): Option[] | undefined =>
  field.key === USER_FIELD
    ? catalog.anyUser ? undefined : catalog.users.map(value => ({ value }))
    : field.options?.length ? field.options : undefined

/** 清单以外的参数，也就是自定义的 */
export const customOf = (inputs: Inputs, catalog: Catalog): Custom[] =>
  Object.entries(inputs).filter(([key]) => !catalog.fields.some(f => f.key === key)).map(([key, value]) => ({ key, value }))

/** 「机型：A · 语种：中文」，按字段清单的顺序，自定义的在后，只列填了的 */
export function summarize(inputs: Inputs, catalog: Catalog): string {
  return [
    ...catalog.fields.filter(f => inputs[f.key]).map((f) => {
      const value = inputs[f.key]!
      return (f.label || f.key) + '：' + (optionsOf(f, catalog)?.find(o => o.value === value)?.label || value)
    }),
    ...customOf(inputs, catalog).map(c => c.key + '：' + c.value),
  ].join(' · ')
}

/** 表单内容合成要保存的参数；有问题时返回给人看的原因 */
export function collect(values: Inputs, custom: Custom[], catalog: Catalog): Inputs | string {
  const out: Inputs = {}
  for (const field of catalog.fields) if (values[field.key]?.trim()) out[field.key] = values[field.key]!.trim()
  for (const { key: raw, value } of custom) {
    const key = raw.trim()
    if (!key && !value.trim()) continue
    if (!/^[A-Za-z][\w.-]{0,63}$/.test(key)) return '参数名要用字母开头，只含字母、数字、点、横线和下划线'
    if (key in out || catalog.fields.some(f => f.key === key)) return '参数 ' + key + ' 重复了'
    if (value.trim()) out[key] = value.trim()
  }
  return out
}

/** 上次的参数里现在还能用的：字段或选项可能已经改过 */
export function reusable(last: Inputs, catalog: Catalog): Inputs {
  return Object.fromEntries(Object.entries(last).filter(([key, value]) => {
    const field = catalog.fields.find(f => f.key === key)
    if (!field) return catalog.allowCustom === true
    const options = optionsOf(field, catalog)
    return !options || options.some(o => o.value === value)
  }))
}

/** 接口没有时，dsh 会用网页兜底回答，所以不能只看状态码 */
async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.headers.get('content-type')?.includes('application/json')) return undefined
  const value: unknown = await response.json().catch(() => undefined)
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

const LAST_KEY = 'dsh-serve:debug-params:last'
const readLast = (): Inputs => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}')
    return typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string'))
      : {}
  } catch { return {} }
}
const writeLast = (inputs: Inputs): void => {
  try { if (Object.keys(inputs).length) localStorage.setItem(LAST_KEY, JSON.stringify(inputs)) } catch { /* 存不了只是下次要重填 */ }
}

export function createStore(request: typeof fetch = (...args) => fetch(...args)) {
  let catalog: Catalog | undefined
  let loading: Promise<void> | undefined
  const entries = new Map<string, Entry>()
  const listeners = new Set<() => void>()
  const changed = (): void => { for (const listener of listeners) listener() }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    catalog: () => catalog,
    entry: (id: string) => entries.get(id),
    loadCatalog(): Promise<void> {
      return loading ??= request(DEBUG_PARAMS_PATH).then(async (response) => {
        const body = await readJson(response)
        if (response.ok && body?.enabled === true) { catalog = body as Catalog; changed() }
      }).catch(() => { loading = undefined })
    },
    async load(id: string): Promise<void> {
      const response = await request(DEBUG_PARAMS_PATH + '?sessionId=' + encodeURIComponent(id)).catch(() => undefined)
      const body = response?.ok ? await readJson(response) : undefined
      if (body) { entries.set(id, body as Entry); changed() }
    },
    /** 成功返回 undefined，失败返回给人看的原因 */
    async save(id: string, inputs: Inputs): Promise<string | undefined> {
      try {
        const response = await request(DEBUG_PARAMS_PATH, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: id, inputs }),
        })
        const body = await readJson(response)
        if (!response.ok || !body) return typeof body?.message === 'string' ? body.message : '保存失败（' + response.status + '）'
        entries.set(id, body as Entry)
        writeLast((body as Entry).inputs)
        changed()
        return undefined
      } catch { return '连不上 dsh，参数没有保存' }
    },
  }
}

type Element = unknown
type React = {
  createElement(tag: string | ((props: never) => Element), props: object | null, ...children: unknown[]): Element
  useEffect(effect: () => void | (() => void), deps: unknown[]): void
  useState<T>(initial: T): [T, (value: T) => void]
  useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, snapshot: () => T): T
}

export function createDebugParams({ createElement: h, useEffect, useState, useSyncExternalStore }: React) {
  const store = createStore()
  const control = {
    padding: '6px 8px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', width: '100%', boxSizing: 'border-box',
    color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)', font: 'inherit',
  }
  const button = { padding: '4px 10px', border: 'none', borderRadius: '6px', cursor: 'pointer', font: 'inherit', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)', background: 'transparent' }

  function useDebug(sessionId: string, blank: boolean) {
    const catalog = useSyncExternalStore(store.subscribe, store.catalog)
    const entry = useSyncExternalStore(store.subscribe, () => store.entry(sessionId))
    useEffect(() => { void store.loadCatalog() }, [])
    // blank 变化说明首条消息发出去了，重新取一次看有没有锁定
    useEffect(() => { if (catalog) void store.load(sessionId) }, [catalog, sessionId, blank])
    // 页面知道「已发送」可能早于消息写进会话，那时取到的还是没锁定：隔一会儿再取，直到锁定
    const waiting = !blank && entry !== undefined && !entry.locked && Object.keys(entry.inputs).length > 0
    useEffect(() => {
      if (!waiting) return
      const timer = setTimeout(() => { void store.load(sessionId) }, 1000)
      return () => clearTimeout(timer)
    }, [waiting, entry, sessionId])
    return { catalog, entry }
  }

  function Form({ sessionId, catalog, initial, maxHeight, close }: { sessionId: string; catalog: Catalog; initial: Inputs; maxHeight: number; close: () => void }) {
    const [values, setValues] = useState<Inputs>(initial)
    const [custom, setCustom] = useState<Custom[]>(customOf(initial, catalog))
    const last = reusable(readLast(), catalog)
    const empty = !custom.length && !Object.values(values).some(Boolean)
    const modelSees = (key: string): boolean => !catalog.contextKeys || catalog.contextKeys.includes(key)
    const note = (key: string) => key.trim() && !modelSees(key.trim())
      ? h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, '只有插件读得到，模型看不到')
      : null
    const [error, setError] = useState('')
    const [saving, setSaving] = useState(false)
    const submit = async (inputs: Inputs | string): Promise<void> => {
      if (typeof inputs === 'string') return setError(inputs)
      setSaving(true)
      const problem = await store.save(sessionId, inputs)
      setSaving(false)
      if (problem) setError(problem); else close()
    }
    const set = (key: string) => (event: Event) => setValues({ ...values, [key]: (event.target as HTMLInputElement).value })
    return h('form', {
      'data-dsh-serve-debug-form': '', 'aria-label': '调试参数',
      onSubmit: (event: Event) => { event.preventDefault(); void submit(collect(values, custom, catalog)) },
      onKeyDown: (event: KeyboardEvent) => { if (event.key === 'Escape') close() },
      style: {
        position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 20, width: '300px', maxHeight: maxHeight + 'px', overflowY: 'auto', boxSizing: 'border-box', display: 'grid', gap: '10px', padding: '14px 14px 0', textAlign: 'left',
        borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, .16)', fontSize: '13px',
      },
    },
    empty && Object.keys(last).length
      ? h('button', {
        type: 'button', 'data-dsh-serve-debug-last': '', style: { ...button, padding: '6px 8px', textAlign: 'left', border: '1px dashed var(--dsw-alias-border-l2)', overflowWrap: 'anywhere' },
        onClick: () => { setValues(last); setCustom(customOf(last, catalog)) },
      }, '填入上次的：' + summarize(last, catalog))
      : null,
    ...catalog.fields.map((field) => {
      const options = optionsOf(field, catalog)
      const props = { name: field.key, value: values[field.key] ?? '', onChange: set(field.key), style: control }
      return h('label', { key: field.key, style: { display: 'grid', gap: '4px' } }, field.label || field.key,
        options
          ? h('select', props, h('option', { value: '' }, '不指定'), ...options.map(o => h('option', { key: o.value, value: o.value }, o.label || o.value)))
          : h('input', { ...props, placeholder: '不指定', autoComplete: 'off' }),
        note(field.key))
    }),
    ...custom.map((row, i) => {
      const change = (part: Partial<Custom>): void => setCustom(custom.map((r, j) => (j === i ? { ...r, ...part } : r)))
      return h('div', { key: 'custom-' + i, 'data-dsh-serve-debug-custom': '', style: { display: 'grid', gap: '4px' } },
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: '6px' } },
          h('input', { 'aria-label': '参数名', placeholder: '参数名', value: row.key, autoComplete: 'off', style: control, onChange: (e: Event) => change({ key: (e.target as HTMLInputElement).value }) }),
          h('input', { 'aria-label': '参数值', placeholder: '值', value: row.value, autoComplete: 'off', style: control, onChange: (e: Event) => change({ value: (e.target as HTMLInputElement).value }) }),
          h('button', { type: 'button', 'aria-label': '删除参数 ' + row.key, style: { ...button, padding: '4px 6px' }, onClick: () => setCustom(custom.filter((_, j) => j !== i)) }, '×')),
        note(row.key))
    }),
    catalog.allowCustom
      ? h('button', { type: 'button', 'data-dsh-serve-debug-add': '', style: { ...button, justifySelf: 'start', padding: '4px 0' }, onClick: () => setCustom([...custom, { key: '', value: '' }]) }, '＋ 添加参数')
      : null,
    h('div', { role: 'alert', hidden: !error, style: { color: 'var(--dsw-alias-state-error-primary)' } }, error),
    h('div', { style: { position: 'sticky', bottom: 0, display: 'flex', justifyContent: 'flex-end', gap: '6px', padding: '10px 0 14px', background: 'var(--dsw-alias-bg-layer-1)' } },
      h('button', { type: 'button', disabled: saving, style: button, onClick: () => { void submit({}) } }, '清空'),
      h('button', { type: 'submit', disabled: saving, style: { ...button, color: 'var(--dsw-alias-label-primary-inverted)', background: 'var(--dsw-alias-label-primary)' } }, saving ? '保存中…' : '保存')))
  }

  /** 新建会话处的按钮 */
  function HeroOption({ sessionId }: { sessionId: string }) {
    const { catalog, entry } = useDebug(sessionId, true)
    const [open, setOpen] = useState(false)
    const [maxHeight, setMaxHeight] = useState(0)
    // 表单在按钮下面展开，高度只用到屏幕底，免得保存按钮掉到外面
    const toggle = (event: MouseEvent): void => {
      setMaxHeight(Math.max(200, window.innerHeight - (event.currentTarget as HTMLElement).getBoundingClientRect().bottom - 20))
      setOpen(!open)
    }
    if (!catalog || !entry || entry.locked) return null
    const count = Object.keys(entry.inputs).length
    return h('div', { style: { position: 'relative' } },
      h('button', { type: 'button', 'aria-expanded': open, 'data-dsh-serve-debug-open': '', style: button, onClick: toggle },
        '调试参数' + (count ? '（' + count + '）' : '')),
      open ? h(Form as never, { key: sessionId, sessionId, catalog, initial: entry.inputs, maxHeight, close: () => setOpen(false) }) : null)
  }

  /** 输入框上方的一行，只读 */
  function Dock({ sessionId, session }: { sessionId: string; session?: { blank?: boolean } }) {
    const { catalog, entry } = useDebug(sessionId, session?.blank === true)
    const text = catalog && entry ? summarize(entry.inputs, catalog) : ''
    if (!text) return null
    return h('div', { 'data-dsh-serve-debug-params': entry!.locked ? 'locked' : 'pending', style: { width: '100%', maxWidth: '712px', margin: '0 auto', boxSizing: 'border-box', padding: '6px 14px', fontSize: '13px', lineHeight: 1.5, overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-secondary)' } },
      '调试会话 · ' + text + (entry!.locked ? '（已生效，要改请新建会话）' : '（随首条消息生效）'))
  }

  return { HeroOption, Dock }
}
