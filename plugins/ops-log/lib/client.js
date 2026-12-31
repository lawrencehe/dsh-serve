/** 浏览器端：左侧栏一行「平台问题」（有问题时图标上带红点），点开后主区域列出问题。直接手写，不经构建。 */
(() => {
  const PACKAGE = '@dsh-serve/dsh-plugin-ops-log'
  const PANEL = 'dsh-serve-issues'
  const LIST = '/dsh-serve/issues'
  const TITLE = '平台问题'
  const REFRESH_MS = 60000
  const color = (name) => 'var(--dsw-alias-' + name + ')'
  const RED = '#e5484d'
  const CSS = `
.dsh-serve-issues{flex:1;min-height:0;overflow-y:auto;box-sizing:border-box;padding:32px 24px 48px;color:${color('label-primary')}}
.dsh-serve-issues>div{max-width:960px;margin:0 auto}
.dsh-serve-issues h1{font-size:20px;font-weight:500;margin:0 0 4px}
.dsh-serve-issues p{margin:0;font-size:13px;line-height:1.6;color:${color('label-secondary')}}
.dsh-serve-issues button{font:inherit;font-size:13px;margin-left:8px;padding:2px 10px;border:1px solid ${color('border-l3')};border-radius:8px;background:none;color:inherit;cursor:pointer}
.dsh-serve-issues button:hover{background:${color('interactive-bg-hover')}}
.dsh-serve-issues article{margin-top:12px;padding:14px 16px;border:1px solid ${color('border-l3')};border-radius:12px}
.dsh-serve-issues article[data-active="true"]{border-color:${RED}}
.dsh-serve-issues article strong{display:block;font-size:15px;font-weight:500;margin:6px 0 4px;overflow-wrap:anywhere}
.dsh-serve-issues article small{font-size:12px;color:${color('label-tertiary')}}
.dsh-serve-issues article mark{font-size:12px;padding:1px 8px;border-radius:999px;background:${color('interactive-bg-hover')};color:inherit;margin-right:6px}
.dsh-serve-issues article mark[data-active="true"]{background:${RED};color:#fff}
.dsh-serve-issues details{margin-top:8px;font-size:12px}
.dsh-serve-issues pre{margin:6px 0 0;padding:10px;border-radius:8px;background:${color('interactive-bg-hover')};white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto}`

  // 侧栏图标和面板共用一份数据，各自订阅；任何一处刷新，两处一起变
  const store = { data: null, error: '', listeners: new Set(), timer: null }
  const publish = () => { for (const f of store.listeners) f() }
  function refresh() {
    return fetch(LIST).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
      .then((d) => { store.data = d; store.error = '' }, (e) => { store.error = e.message })
      .then(publish)
  }
  function subscribe(f) {
    store.listeners.add(f)
    if (!store.timer) { refresh(); store.timer = setInterval(refresh, REFRESH_MS) }
    return () => { store.listeners.delete(f); if (!store.listeners.size) { clearInterval(store.timer); store.timer = null } }
  }
  const when = (iso) => { const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString() }

  window.__ModuleLoader__.load({
    id: PACKAGE,
    factory(require) {
      const { createElement: h, useEffect, useState } = require('react')
      const useIssues = () => { const [, tick] = useState(0); useEffect(() => subscribe(() => tick((n) => n + 1)), []); return store }

      function Icon({ size }) {
        const { data } = useIssues()
        const n = data?.total ?? 0
        return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, role: 'img', 'aria-label': n ? TITLE + '：' + n + ' 个' : TITLE },
          h('path', { d: 'M8 2.2 14 13H2L8 2.2Z', strokeLinejoin: 'round' }), h('path', { d: 'M8 6.4v3.2M8 11.2v.1', strokeLinecap: 'round' }),
          n ? h('circle', { cx: 12.5, cy: 3.5, r: 3, fill: RED, stroke: 'none' }) : null)
      }

      function Issue({ item }) {
        return h('article', { 'data-active': String(!!item.active) },
          h('div', null, item.active ? h('mark', { 'data-active': 'true' }, '正在发生') : null, h('mark', null, item.kindLabel), h('small', null, item.origin)),
          h('strong', null, item.title),
          item.hint ? h('p', null, item.hint) : null,
          h('small', null, '共 ' + item.count + ' 次 · 最早 ' + when(item.first) + ' · 最近 ' + when(item.last)),
          item.sample ? h('details', null, h('summary', null, '原文'), h('pre', null, item.sample)) : null)
      }

      function Panel() {
        const { data, error } = useIssues()
        const items = data?.items ?? []
        const status = error ? '问题清单加载失败：' + error
          : !data ? '加载中…'
            : items.length ? '共 ' + items.length + ' 个问题' + (data.active ? '，其中 ' + data.active + ' 个正在发生' : '') + '。不再出现满 ' + data.retainHours + ' 小时后自动消失，记录仍在运维日志里。'
              : '最近 ' + data.retainHours + ' 小时没有问题'
        return h('section', { className: 'dsh-serve-issues', 'aria-label': TITLE }, h('style', null, CSS), h('div', null,
          h('h1', null, TITLE),
          h('p', { role: 'status' }, status, h('button', { type: 'button', onClick: () => { refresh() } }, '刷新')),
          h('p', null, '这里列出本实例的报错日志、加载失败的插件、不可用的入口预设和告警。同一种问题合并成一条。'),
          ...items.map((item) => h(Issue, { key: item.id, item }))))
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          // 先有主区域的面板再有侧栏的行：点了没登记的面板 dsh 会抛错
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, Panel))
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 51, label: TITLE }, Icon))
        },
      }
    },
  })
})()
