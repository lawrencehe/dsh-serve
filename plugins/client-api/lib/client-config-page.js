/** 客户端接入配置页的网页。写成字符串是因为构建只编译 TypeScript，不拷贝别的文件；配置项由接口给，这里不写死 */
export const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>客户端接入配置</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--line:#e3e6ea;--text:#1d2330;--dim:#6b7380;--red:#c62828;--orange:#b45309;--green:#2e7d32;--blue:#2563eb}
*{box-sizing:border-box}body{margin:0;font:14px/1.6 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--text)}
header{display:flex;gap:12px;align-items:center;padding:10px 16px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}
header a{color:var(--blue);text-decoration:none}h1{font-size:16px;margin:0 8px 0 0}h2{font-size:15px;margin:0 0 4px}
main{padding:16px;max-width:860px;margin:0 auto;display:grid;gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:14px 16px}
.dim{color:var(--dim)}p{margin:4px 0 8px}
select,textarea{font:inherit;width:100%;padding:7px 10px;border:1px solid var(--line);border-radius:6px;background:#fff;color:inherit}
textarea{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;resize:vertical}
select:disabled,textarea:disabled{background:#f3f4f6;color:var(--dim)}
button{font:inherit;padding:7px 18px;border:1px solid var(--line);border-radius:6px;background:#fff;cursor:pointer}
button.main{background:var(--blue);border-color:var(--blue);color:#fff}button:disabled{opacity:.45;cursor:not-allowed}
.banner{padding:8px 12px;border-radius:6px}.bad{background:#fdecea;color:var(--red);border:1px solid #f5c6c2}.ok{background:#e6f4ea;color:var(--green);border:1px solid #b7dfc0}.wait{background:#fff3e0;color:var(--orange);border:1px solid #f3d3a6}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
table{border-collapse:collapse;width:100%}th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;word-break:break-word}th{color:var(--dim);font-weight:600}
#history td:not(:last-child),#history th{white-space:nowrap}
</style></head><body>
<header><a href="/">← 返回工作台</a><h1>客户端接入配置</h1><span class="dim" id="who"></span></header>
<main>
<p class="dim">这里管从客户端接口（App、网页等）进来的会话。改完点保存，对之后的提问生效，不用重启。工作台里自己的对话不受影响。</p>
<div id="warnings"></div>
<div id="fields" style="display:grid;gap:12px"></div>
<div class="row"><button class="main" id="save" disabled>保存</button><button id="reset" disabled>放弃修改</button></div>
<div id="result" role="status"></div>
<section class="card"><h2>最近的修改</h2><table id="history"></table></section>
</main>
<script>
const $ = (id) => document.getElementById(id)
const el = (tag, props, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n }
const api = location.pathname.replace(/[/]+$/, '') + '/api/config'
const show = (v) => (Array.isArray(v) ? v.join('、') : v) || '（空）'
// 一组名字只列增减，整串列出来看不出改了哪个
const change = (c) => {
  if (!Array.isArray(c.from) || !Array.isArray(c.to)) return show(c.from) + ' → ' + show(c.to)
  const added = c.to.filter((v) => !c.from.includes(v)), removed = c.from.filter((v) => !c.to.includes(v))
  return [added.length ? '增加 ' + show(added) : '', removed.length ? '去掉 ' + show(removed) : ''].filter(Boolean).join('；') || '调整了顺序'
}
let state = null
const inputs = new Map()
const read = (f) => { const n = inputs.get(f.key); return f.kind === 'preset' ? n.value : n.value.split(/[\\n,，]/).map((s) => s.trim()).filter(Boolean) }
const changes = () => Object.fromEntries(state.fields.map((f) => [f.key, read(f)]).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(state.fields.find((f) => f.key === k).value)))
const say = (kind, text) => $('result').replaceChildren(...(text ? [el('div', { className: 'banner ' + kind }, text)] : []))
function refresh() { const none = !state.editable || !Object.keys(changes()).length; $('save').disabled = none; $('reset').disabled = none }
function control(f) {
  let n
  if (f.kind === 'preset') {
    n = el('select', {}, el('option', { value: '' }, '不使用预设（不建议）'))
    const rows = [...(state.presets ?? [])]
    if (f.value && !rows.some((p) => p.id === f.value)) rows.push({ id: f.value, broken: '不存在' })
    for (const p of rows) n.append(el('option', { value: p.id, disabled: !!p.broken && p.id !== f.value }, (p.name && p.name !== p.id ? p.name + '（' + p.id + '）' : p.id) + (p.broken ? ' —— 不可用' : '')))
    n.value = f.value
  } else n = el('textarea', { rows: Math.min(12, Math.max(3, f.value.length + 1)), value: f.value.join('\\n'), placeholder: '一行一个。' + (f.format ?? ''), spellcheck: false })
  n.id = 'field-' + f.key; n.disabled = !state.editable; n.oninput = n.onchange = () => { say(); refresh() }
  inputs.set(f.key, n)
  return n
}
function render() {
  $('who').textContent = (state.account ? '账号 ' + state.account : '') + (state.editable ? '' : '（只能查看，修改请找管理员）')
  $('warnings').replaceChildren(...state.warnings.map((w) => el('div', { className: 'banner bad' }, w)))
  $('fields').replaceChildren(...state.fields.map((f) => el('section', { className: 'card' }, el('label', { htmlFor: 'field-' + f.key }, el('h2', {}, f.title)), el('p', { className: 'dim' }, f.help), control(f))))
  const title = (k) => state.fields.find((f) => f.key === k)?.title ?? k
  $('history').replaceChildren(...(state.history.length
    ? [el('tr', {}, el('th', {}, '时间'), el('th', {}, '账号'), el('th', {}, '改了什么')), ...state.history.map((h) => el('tr', {}, el('td', {}, new Date(h.ts).toLocaleString()), el('td', {}, h.by ?? '未知'),
      el('td', {}, ...Object.entries(h.changes).map(([k, c]) => el('div', {}, title(k) + '：' + change(c))))))]
    : [el('tr', {}, el('td', { className: 'dim' }, '还没有在这里改过'))]))
  refresh()
}
async function call(options) {
  const r = await fetch(api, options)
  const body = await r.json().catch(() => null)
  if (!r.ok || !body) throw new Error(body?.error ?? '请求失败（HTTP ' + r.status + '），可能要重新登录')
  return body
}
$('save').onclick = async () => {
  $('save').disabled = true
  try {
    state = await call({ method: 'POST', headers: { 'content-type': 'application/json', 'x-client-config': '1' }, body: JSON.stringify({ patch: changes(), revision: state.revision }) })
    render(); say('ok', '已保存，对之后的提问生效。')
  } catch (e) { say('bad', e.message); refresh() }
}
$('reset').onclick = () => { say(); render() }
call().then((s) => { state = s; render() }, (e) => say('bad', e.message))
</script></body></html>
`;
