/** 浏览器端：左侧栏一行「平台页面」，点开后主区域按分组列出页面卡片。直接手写，不经构建。 */
(() => {
  const PACKAGE = '@dsh-serve/dsh-plugin-portal'
  const PANEL = 'dsh-serve-portal'
  const LIST = '/dsh-serve/pages'
  const TITLE = '平台页面'
  const color = (name) => 'var(--dsw-alias-' + name + ')'
  const CSS = `
.dsh-serve-portal{flex:1;min-height:0;overflow-y:auto;box-sizing:border-box;padding:32px 24px 48px;color:${color('label-primary')}}
.dsh-serve-portal>div{max-width:960px;margin:0 auto}
.dsh-serve-portal h1{font-size:20px;font-weight:500;margin:0 0 4px}
.dsh-serve-portal h2{font-size:14px;font-weight:500;margin:28px 0 10px;color:${color('label-secondary')}}
.dsh-serve-portal p{margin:0;font-size:13px;line-height:1.6;color:${color('label-secondary')}}
.dsh-serve-portal-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.dsh-serve-portal-card{display:block;box-sizing:border-box;padding:14px 16px;border:1px solid ${color('border-l3')};border-radius:12px;color:inherit;text-decoration:none}
.dsh-serve-portal-card:hover{background:${color('interactive-bg-hover')}}
.dsh-serve-portal-card:focus-visible{outline:2px solid ${color('state-business-primary')};outline-offset:2px}
.dsh-serve-portal-card strong{display:block;font-size:15px;font-weight:500;margin-bottom:4px}
.dsh-serve-portal-card small{display:block;margin-top:8px;font-size:12px;color:${color('label-tertiary')};overflow-wrap:anywhere}`

  window.__ModuleLoader__.load({
    id: PACKAGE,
    factory(require) {
      const { createElement: h, useEffect, useState } = require('react')

      function Icon({ size }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, 'aria-hidden': true },
          ...[[2, 2], [9, 2], [2, 9], [9, 9]].map(([x, y]) => h('rect', { key: x + '-' + y, x, y, width: 5, height: 5, rx: 1.2 })))
      }

      function Card({ page }) {
        return h('a', { className: 'dsh-serve-portal-card', href: page.path, target: '_blank', rel: 'noopener' },
          h('strong', null, page.title),
          page.description ? h('p', null, page.description) : null,
          h('small', null, page.path + (page.owner ? ' · ' + page.owner : '')))
      }

      function Panel() {
        const [state, setState] = useState({ groups: null, error: '' })
        useEffect(() => {
          let active = true
          fetch(LIST).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() })
            .then((d) => { if (active) setState({ groups: d.groups, error: '' }) })
            .catch((e) => { if (active) setState({ groups: null, error: e.message }) })
          return () => { active = false }
        }, [])
        const { groups, error } = state
        return h('section', { className: 'dsh-serve-portal', 'aria-label': TITLE }, h('style', null, CSS), h('div', null,
          h('h1', null, TITLE),
          h('p', { role: 'status' }, error ? '页面清单加载失败：' + error + '，请刷新重试' : !groups ? '加载中…' : groups.length ? '点击后在新标签页打开' : '还没有登记的页面'),
          ...(groups ?? []).map((g) => h('section', { key: g.id, 'aria-label': g.title },
            h('h2', null, g.title),
            h('div', { className: 'dsh-serve-portal-grid' }, ...g.pages.map((page) => h(Card, { key: page.path, page })))))))
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          // 先有主区域的面板再有侧栏的行：点了没登记的面板 dsh 会抛错
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, Panel))
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 50, label: TITLE }, Icon))
        },
      }
    },
  })
})()
