// 在 driver 里跑的用例：node cases.mjs <用例> <dsh 地址> [参数]。失败退出码 1
// 环境变量（run.sh case 传进来）：PUBLIC_HOST 工作台域名（dsh 只认可信名单里的 Host），TEST_INPUTS 提问时带的 inputs（JSON）
import http from 'node:http';
const [name, base, ...args] = process.argv.slice(2);
const HOST = process.env.PUBLIC_HOST, INPUTS = JSON.parse(process.env.TEST_INPUTS || '{}');
if (!HOST) { console.log('缺环境变量 PUBLIC_HOST'); process.exit(1); }
let failed = false;
const report = (ok, what, detail = '') => { if (!ok) failed = true; console.log((ok ? 'OK    ' : 'FAIL  ') + what + '  ' + detail); };
const auth = { authorization: 'Bearer loadtest', 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 工作台（网页）用的接口 */
function rpc(endpoint, a = {}, ms = 300000) { // fetch 改不了 Host，dsh 只认可信名单里的
  const body = JSON.stringify({ type: 'client-request', rpcId: 'nas-e2e', method: endpoint, payload: { args: a } }), u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: '/api/' + endpoint, method: 'POST', timeout: ms, headers: { host: HOST, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-dsh-serve-proxy-auth': 'nas-e2e-proxy-key-not-a-secret-0000', 'x-dsh-serve-user': 'nas-e2e' } }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (d) => { t += d; }); res.on('error', reject);
      res.on('end', () => { let j; try { j = JSON.parse(t); } catch { return reject(new Error(endpoint + ' HTTP ' + res.statusCode + ' ' + t.slice(0, 200))); } if (j.result?.ok === false || !j.result) return reject(new Error(endpoint + ' ' + t.slice(0, 800))); resolve(j.result.value); });
    });
    req.on('timeout', () => req.destroy(new Error(endpoint + ' 超时'))); req.on('error', reject); req.end(body);
  });
}
async function ask(user, query, id = '') {
  const r = await fetch(base + '/v1/chat-messages', { method: 'POST', headers: auth, signal: AbortSignal.timeout(120000), body: JSON.stringify({ query, user, conversation_id: id, response_mode: 'blocking', inputs: INPUTS }) });
  const b = await r.json().catch(() => ({})); return { ok: r.status === 200 && !!b.answer, id: b.conversation_id, status: r.status, message: b.message };
}
const history = async (user, id) => (await (await fetch(base + '/v1/messages?user=' + user + '&limit=50&conversation_id=' + id, { headers: auth })).json()).data ?? [];
const cases = {
  /** 调一个工作台接口，打印结果 */
  async rpc() { console.log(JSON.stringify(await rpc(args[0], JSON.parse(args[1] ?? '{}'))).slice(0, Number(args[2] ?? 3000))); },
  /** 建 N 个会话，最后一行输出 JSON，给 resume 用 */
  async seed() { const tag = Date.now().toString(36); const out = await Promise.all(Array.from({ length: Number(args[0] ?? 3) }, async (_, i) => { const u = 'nas' + tag + i, r = await ask(u, '第1问'); report(r.ok, '新会话 ' + u, r.ok ? r.id : r.status + ' ' + r.message); return { u, id: r.id }; })); console.log(JSON.stringify(out)); },
  /** 续聊：会话号不变、历史条数加一 */
  async resume() { for (const { u, id } of JSON.parse(args[0])) { const before = (await history(u, id)).length, r = await ask(u, '再问一句', id), after = (await history(u, id)).length; report(r.ok && r.id === id && before >= 1 && after === before + 1, '续聊 ' + u, '历史 ' + before + ' → ' + after + (r.ok ? '' : ' ' + r.status + ' ' + r.message)); } },
  /** 工作台：改设置、卸载再安装一个插件，看是否马上生效。参数：插件包名 安装地址 */
  async web() {
    const value = async () => { const { schema, ...rest } = (await rpc('settings/describe')).namespaces.find((n) => n.ns === 'locale'); return JSON.stringify(rest); };
    for (const v of ['en', 'zh']) { await rpc('settings/mutate', { ns: 'locale', ops: [{ op: 'set', path: ['preference'], value: v }] }); const s = await value(); report(s.includes('"' + v + '"'), '工作台改设置（界面语言 → ' + v + '）马上生效', s.slice(0, 160)); }
    // 默认模型能不能在网页上改，取决于部署补丁有没有锁住，只记录不判对错
    for (const [n, path, v] of [['agent-default-model', ['model'], 'nas-e2e-model']]) console.log('INFO  网页改 ' + n + '：' + await rpc('settings/mutate', { ns: n, ops: [{ op: 'set', path, value: v }] }).then(() => '可以', (e) => String(e.message).slice(0, 260)));
    const [pkg, spec] = args, listed = async () => (await rpc('pluginManager/listBundles')).find((b) => (b.name ?? b.package) === pkg);
    for (const [label, call] of [['卸载', () => rpc('pluginManager/removeBundle', { name: pkg })], ['安装', () => rpc('pluginManager/installBundle', { spec })]]) {
      const t = Date.now(), r = await call(), ms = Date.now() - t, has = !!(await listed());
      report(r.application !== 'failed' && !r.error && has === (label === '安装'), '网页接口' + label + ' ' + pkg, ms + ' ms，' + r.application + (r.restartReason ? '（' + r.restartReason + '）' : '') + (r.error ? ' ' + JSON.stringify(r.error).slice(0, 500) : ''));
    }
  },
  /** 工作台：只改一下界面语言，模拟同事在网页上改配置 */
  async touch() { await rpc('settings/mutate', { ns: 'locale', ops: [{ op: 'set', path: ['preference'], value: args[0] }] }); report(true, '界面语言改成 ' + args[0]); },
  /** 会话列表耗时和缺标题的数量 */
  async list() { for (let i = 1; i <= 3; i++) { const t = Date.now(), v = await rpc('session/list', { _request: {} }); const ms = Date.now() - t; if (i === 1) console.log('样例 ' + JSON.stringify(v.items[0]).slice(0, 500)); console.log('LIST 第' + i + '次 ' + ms + ' ms，' + v.items.length + ' 个会话，没有标题的 ' + v.items.filter((x) => !x.projections?.values?.title).length + ' 个，没有用量统计的 ' + v.items.filter((x) => !x.projections?.values?.tokenUsage).length + ' 个'); report(v.items.length >= Number(args[0] ?? 1), '会话数不少于 ' + (args[0] ?? 1)); } },
  /** 查指定会话在列表里有没有标题。参数：seed 输出的 JSON */
  async titles() { const items = (await rpc('session/list', { _request: {} })).items; console.log('全部 ' + items.length + '，有标题 ' + items.filter((x) => x.projections?.values?.title).length); for (const { u, id } of JSON.parse(args[0])) console.log('TITLE ' + u + ' ' + (items.find((x) => x.sessionId === id)?.projections?.values?.title ?? '（没有）')); },
  /** NAS 断开时的表现：参数 秒数。每秒探一次接口，每 5 秒用新用户问一句，只打印变化 */
  async watch() {
    const end = Date.now() + Number(args[0]) * 1000, at = () => new Date().toISOString().slice(11, 19); let last, n = 0; const asks = [];
    while (Date.now() < end) {
      if (n++ % 5 === 0) { const s = at(), t = Date.now(); asks.push(ask('nasw' + t.toString(36), '第1问').then((r) => 'ASK ' + s + ' ' + (r.ok ? '成功' : '失败 ' + r.status + ' ' + r.message) + ' ' + Math.round((Date.now() - t) / 1000) + 's', (e) => 'ASK ' + s + ' ' + e.name + ' ' + (e.cause?.code ?? '') + ' ' + Math.round((Date.now() - t) / 1000) + 's')); }
      const ok = await fetch(base + '/v1/parameters', { headers: auth, signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
      if (ok !== last) { console.log('API ' + at() + ' ' + (ok ? '正常' : '不通')); last = ok; }
      await sleep(1000);
    }
    for (const a of await Promise.all(asks)) console.log(a);
    report(last === true, '结束时接口正常');
  },
};
try { if (!cases[name]) throw new Error('没有用例 ' + name); await cases[name](); } catch (e) { report(false, name, String(e?.stack ?? e).slice(0, 1500)); }
process.exit(failed ? 1 : 0);
