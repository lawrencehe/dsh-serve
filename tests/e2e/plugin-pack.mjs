#!/usr/bin/env node
/**
 * plugin-pack 的目标域题目：在一个环境把装好的插件打成离线包，拿到另一个环境上传、安装、退回。
 * 两套真实的 dsh：src 多装了一个插件（fixtures/inspect），dst 没有。「容器重新拉起」由题目代替：等 dsh 自己退出，跑入口脚本会跑的 lib/apply.mjs，再启动。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/plugin-pack.mjs [--keep]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createEnv, ROOT, sleep, until } from './harness.mjs'

const KEY = 'e2e-proxy-key-0123456789-0123456789-abcdef'
const SECRET = 'site-secret-must-not-ship-8d1f'
const EXTRA = '@dsh-serve/e2e-inspect', SELF = '@dsh-serve/dsh-plugin-plugin-pack'
const USER_A = '@dsh-serve/e2e-pack-user-a', USER_B = '@dsh-serve/e2e-pack-user-b', LIB = '@dsh-serve/e2e-pack-lib'
const cfg = (more = '') => '- id: dsh-serve-plugin-pack\n  config: {confirmDelayMs: 1500, restartDelayMs: 100, reportDelayMs: 300, chunkBytes: 65536' + more + '}\n'
const opsCfg = (e) => "- id: dsh-serve-ops-log\n  config: {dir: '" + join(e.work, 'ops') + "', presetIntervalMs: 600000}\n"
let srcCfg = cfg()
const src = await createEnv({ name: 'plugin-pack-src', plugins: ['proxy-auth', 'ops-log', 'plugin-pack', '../tests/e2e/fixtures/inspect', '../tests/e2e/fixtures/pack-user-a'], env: { DSH_SERVE_PROXY_KEY: KEY }, patch: (e) => srcCfg + opsCfg(e) + '# ' + SECRET + '\n' })
let dstCfg = cfg()
const dst = await createEnv({ name: 'plugin-pack-dst', plugins: ['proxy-auth', 'ops-log', 'plugin-pack', '../tests/e2e/fixtures/pack-user-b'], env: { DSH_SERVE_PROXY_KEY: KEY }, patch: (e) => dstCfg + opsCfg(e) + '# dst-site-config\n' })
// 同一个包 LIB：src 的共用位置装 1.0.0（插件 A 用），dst 的共用位置装 2.0.0（插件 B 用）。等于 pnpm 把依赖装在共用位置的样子
function putLib(env, version, user) {
  const nm = join(env.dshHome, 'profiles/web/node_modules'), dir = join(nm, LIB)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: LIB, version, type: 'module', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), 'export const version = ' + JSON.stringify(version) + '\n')
  const f = join(nm, user, 'package.json'), p = JSON.parse(readFileSync(f, 'utf8'))
  writeFileSync(f, JSON.stringify({ ...p, dependencies: { [LIB]: version } }, null, 2))
}
putLib(src, '1.0.0', USER_A); putLib(dst, '2.0.0', USER_B)
const libOf = async (env, x) => (await fetch(env.base + '/pack-user-' + x, { headers: { 'x-dsh-serve-proxy-auth': KEY, 'x-dsh-serve-user': 'e2e' } })).json()
const sorted = (list) => [...list].sort()
const { check, section } = src

const login = { 'x-dsh-serve-proxy-auth': KEY, 'x-dsh-serve-user': encodeURIComponent('研发甲') }
const W = { ...login, 'x-plugin-pack': '1' }
async function api(env, path, { method = 'GET', headers = login, body } = {}) {
  const r = await fetch(env.base + '/plugin-pack' + path, { method, headers, body })
  const buf = Buffer.from(await r.arrayBuffer()); let json; try { json = JSON.parse(buf.toString()) } catch { json = undefined }
  return { status: r.status, json, buf, headers: r.headers }
}
const post = (env, path, body, headers = W) => api(env, path, { method: 'POST', headers: body === undefined ? headers : { ...headers, 'content-type': typeof body === 'string' ? 'application/json' : 'application/octet-stream' }, body })
const names = (list) => (list ?? []).map((p) => p.name)
async function upload(env, name, buf, headers = W, chunk = 65536) {
  const start = await post(env, '/api/upload/start', JSON.stringify({ name, size: buf.length }), headers)
  if (start.status !== 200) return start
  for (let off = 0; off < buf.length; off += chunk) {
    const r = await post(env, '/api/upload/chunk?id=' + start.json.id + '&offset=' + off, buf.subarray(off, off + chunk), headers)
    if (r.status !== 200) return r
  }
  return post(env, '/api/upload/finish?id=' + start.json.id, undefined, headers)
}
// 入口脚本里「启动前换目录」的那一段，原样拿出来跑：它用的是环境里已装插件带的 apply.mjs，不是仓库里的
const entry = readFileSync(join(ROOT, 'deploy/entrypoint.sh'), 'utf8')
const snippet = entry.slice(entry.indexOf('# >>> plugin-pack'), entry.indexOf('# <<< plugin-pack'))
if (!snippet.includes('apply.mjs')) throw new Error('deploy/entrypoint.sh 里找不到 plugin-pack 那一段')
const runApply = (env) => spawnSync('sh', ['-eu', '-c', snippet], { env: { PATH: process.env.PATH, HOME: env.home, DSH_HOME: env.dshHome }, encoding: 'utf8' })
/** dsh 自己退出 → 入口脚本换目录 → 再启动 */
async function restartLikeContainer(env, { startAfter = true } = {}) {
  const done = await Promise.race([env.child.exited, sleep(20000).then(() => null)])
  const out = runApply(env)
  if (startAfter) await env.start()
  return { exited: !!done, apply: out.stdout + out.stderr }
}
const tar = (args, cwd) => execFileSync('tar', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })

let failed
try {
  await Promise.all([src.start(), dst.start()])

  section('1 要登录；写操作要带专门的请求头')
  check('没登录：页面和接口都是 401', (await api(src, '/', { headers: {} })).status === 401 && (await api(src, '/api/status', { headers: {} })).status === 401 && (await api(src, '/api/export/download?id=x', { headers: {} })).status === 401)
  const page = await api(src, '/')
  check('登录后打开页面', page.status === 200 && page.buf.toString().includes('插件离线包'))
  const st0 = (await api(src, '/api/status')).json
  check('状态里有 dsh 版本和现在装着的插件（带版本）', !!st0?.dshVersion && st0.admin === true && st0.adminsConfigured === false && names(st0.plugins).includes(EXTRA) && names(st0.plugins).includes(SELF) && st0.plugins.every((p) => p.version), JSON.stringify(st0?.plugins))
  check('写操作不带请求头 x-plugin-pack：403，什么都没做', (await post(src, '/api/export', undefined, login)).status === 403 && (await api(src, '/api/status')).json.export === null)
  check('别的方法 405，别的路径 404', (await api(src, '/api/status', { method: 'DELETE' })).status === 405 && (await api(src, '/api/nope')).status === 404)

  section('2 生成离线包')
  const started = await post(src, '/api/export')
  check('点生成：立即返回，后台打包', started.status === 202 && started.json.export.status === 'building', started.status + ' ' + JSON.stringify(started.json?.export))
  const ready = await until(async () => { const s = (await api(src, '/api/status')).json; return s.export.status !== 'building' && s }, 120000, '打包')
  check('打包完成', ready.export.status === 'ready' && ready.export.size > 0, JSON.stringify(ready.export))
  const dl = await api(src, '/api/export/download?id=' + ready.export.id)
  const good = dl.buf, goodName = ready.export.name
  const sha = createHash('sha256').update(good).digest('hex')
  check('下载到的文件和页面上的校验值一致，文件名里带校验值前 8 位', dl.status === 200 && sha === ready.export.sha256 && goodName === 'dsh-plugin-pack-' + goodName.slice(16, 31) + '-' + sha.slice(0, 8) + '.tar.gz' && String(dl.headers.get('content-disposition')).includes(goodName), goodName)
  check('别的编号下载不到', (await api(src, '/api/export/download?id=nope')).status === 404)
  const scratch = join(src.work, 'scratch'); mkdirSync(scratch)
  writeFileSync(join(scratch, 'good.tar.gz'), good)
  const listing = tar(['-tzf', 'good.tar.gz'], scratch).toString().split('\n')
  check('包里有清单、package.json 和插件本体', listing.includes('manifest.json') && listing.includes('web/package.json') && listing.includes('web/node_modules/@dsh-serve/dsh-plugin-plugin-pack/package.json') && listing.includes('web/node_modules/@dsh-serve/e2e-inspect/index.js'))
  check('站点配置、插件管理器日志、本功能的状态不进包', !listing.some((n) => /^web\/(cordis\.patch\.yml|\.plugin-manager|\.plugin-pack)(\/|$)/.test(n)))
  check('包里搜不到站点配置里的内容', !gunzipSync(good).includes(SECRET))
  const manifest = JSON.parse(tar(['-xzOf', 'good.tar.gz', 'manifest.json'], scratch).toString())
  check('清单记了 dsh 版本、平台、谁生成的、每个插件的版本', manifest.format === 1 && manifest.dshVersion === st0.dshVersion && manifest.platform === process.platform && manifest.createdBy === '研发甲' && manifest.plugins.find((p) => p.name === EXTRA)?.version === '0.0.0', JSON.stringify(manifest).slice(0, 300))

  section('3 上传和校验（装之前什么都不变）')
  check('文件名不对、大小不对：400', (await post(dst, '/api/upload/start', JSON.stringify({ name: '../x.tar.gz', size: 10 }))).status === 400 && (await post(dst, '/api/upload/start', JSON.stringify({ name: 'a.tar.gz', size: 0 }))).status === 400)
  { const s = await post(dst, '/api/upload/start', JSON.stringify({ name: 'a.tar.gz', size: 1000 }))
    const r = await post(dst, '/api/upload/chunk?id=' + s.json.id + '&offset=500', Buffer.alloc(100))
    check('分片位置对不上：409，并告诉已经收到多少', r.status === 409 && r.json.size === 0, r.status + ' ' + JSON.stringify(r.json))
    check('没传完就结束：拒绝', (await post(dst, '/api/upload/finish?id=' + s.json.id)).status === 422) }
  const up = await upload(dst, goodName, good)
  check('分片上传、校验通过，进暂存', up.status === 200 && up.json.staged?.name === goodName && up.json.staged.shaChecked === true && up.json.staged.sha256 === sha && up.json.staged.by === '研发甲', up.status + ' ' + JSON.stringify(up.json).slice(0, 300))
  check('暂存里的清单能看到要新增的插件；现在装着的没变', names(up.json.staged?.manifest.plugins).includes(EXTRA) && !names(up.json.plugins).includes(EXTRA))
  const flipped = Buffer.from(good); flipped[Math.floor(flipped.length / 2)] ^= 0xff
  const bad1 = await upload(dst, goodName, flipped)
  check('传坏的文件（中间一个字节变了）：拒绝，说校验值对不上', bad1.status === 422 && /校验值/.test(bad1.json.error), bad1.status + ' ' + bad1.json?.error)
  // 改清单重新打的包：文件名里不带校验值，靠清单和路径检查拦
  const remake = (label, edit, extraArgs = []) => {
    const d = join(scratch, label); rmSync(d, { recursive: true, force: true }); mkdirSync(d)
    tar(['-xzf', join(scratch, 'good.tar.gz'), '-C', d])
    const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8')); edit(m, d)
    writeFileSync(join(d, 'manifest.json'), JSON.stringify(m))
    tar(['-czf', join(scratch, label + '.tar.gz'), ...extraArgs, 'manifest.json', 'web'], d)
    return readFileSync(join(scratch, label + '.tar.gz'))
  }
  const r2 = await upload(dst, 'other-version.tar.gz', remake('other-version', (m) => { m.dshVersion = '0.0.1' }))
  check('别的 dsh 版本上生成的包：拒绝', r2.status === 422 && /版本必须一致/.test(r2.json.error), r2.json?.error)
  const r3 = await upload(dst, 'other-arch.tar.gz', remake('other-arch', (m) => { m.arch = 'made-up' }))
  check('别的平台的包：拒绝', r3.status === 422 && /made-up/.test(r3.json.error), r3.json?.error)
  const r4 = await upload(dst, 'no-self.tar.gz', remake('no-self', (m) => { m.plugins = m.plugins.filter((p) => p.name !== SELF) }))
  check('包里没有本插件（装了就没法再装、再退）：拒绝', r4.status === 422 && /没法再安装或退回/.test(r4.json.error), r4.json?.error)
  const r5 = await upload(dst, 'escape.tar.gz', remake('escape', (_m, d) => writeFileSync(join(d, 'evil'), 'x'), ['-P', '--transform=s,^evil$,web/../../evil,', 'evil']))
  check('包里有往外跳的路径：拒绝，外面没有多出文件', r5.status === 422 && /不该有的路径/.test(r5.json.error) && !existsSync(join(dst.dshHome, 'profiles/evil')) && !existsSync(join(dst.dshHome, 'evil')), r5.json?.error)
  const r6 = await upload(dst, 'stray.tar.gz', remake('stray', (_m, d) => writeFileSync(join(d, 'stray'), 'x'), ['stray']))
  check('包里有三处之外的东西：拒绝', r6.status === 422 && /不该有的路径/.test(r6.json.error), r6.json?.error)
  const r7 = await upload(dst, 'not-a-tar.tar.gz', Buffer.from('this is not a tarball'))
  check('不是 tar.gz：拒绝', r7.status === 422, r7.json?.error)
  const after = (await api(dst, '/api/status')).json
  check('这些被拒的上传都没动到先前通过校验的那个包，也没动现在装着的', after.staged?.sha256 === sha && !names(after.plugins).includes(EXTRA) && after.pending === null)

  section('4 安装：dsh 自己重启，启动前换好目录，起来后确认')
  check('安装不带请求头：403，没有重启', (await post(dst, '/api/install', undefined, login)).status === 403 && (await api(dst, '/api/status')).json.pending === null)
  const inst = await post(dst, '/api/install')
  check('点安装：记下等着生效，告诉页面要重启', inst.status === 202 && inst.json.restarting === true && inst.json.pending?.action === 'install' && inst.json.pending.by === '研发甲', inst.status + ' ' + JSON.stringify(inst.json?.pending))
  const re1 = await restartLikeContainer(dst)
  check('dsh 自己退出了；入口脚本换上了新目录', re1.exited && /已换上/.test(re1.apply), JSON.stringify(re1))
  const s1 = (await api(dst, '/api/status')).json
  check('重启后装着的就是包里的插件', names(s1.plugins).includes(EXTRA) && JSON.stringify(names(s1.plugins)) === JSON.stringify(names(manifest.plugins)), JSON.stringify(names(s1.plugins)))
  check('刚起来时还在等确认', s1.trial?.action === 'install' || s1.last?.ok === true, JSON.stringify({ trial: s1.trial, last: s1.last }))
  const s2 = await until(async () => { const s = (await api(dst, '/api/status')).json; return !s.trial && s }, 15000, '确认')
  check('过了确认时间：记为装成，留着上一份可退', s2.last?.ok === true && s2.last.action === 'install' && s2.last.pack === goodName && s2.previous !== null && s2.staged === null && s2.current?.name === goodName, JSON.stringify(s2.last))
  const patch = readFileSync(dst.patchFile, 'utf8')
  check('这边的站点配置原样保留，没有被包里的换掉', patch.includes('dst-site-config') && !patch.includes(SECRET) && patch.includes(String(dst.model.port)))
  const auditLog = readFileSync(join(dst.dshHome, 'logs/plugin-pack.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  check('操作记录里有谁上传、谁安装、被拒的上传和确认', ['upload', 'upload-rejected', 'install', 'restart', 'confirmed'].every((e) => auditLog.some((r) => r.event === e)) && auditLog.find((r) => r.event === 'install').by === '研发甲', [...new Set(auditLog.map((r) => r.event))].join(','))

  section('5 退回上一份')
  const rb = await post(dst, '/api/rollback')
  const re2 = await restartLikeContainer(dst)
  const s3 = (await api(dst, '/api/status')).json
  check('点退回：重启后回到安装之前的插件', rb.status === 202 && re2.exited && /已退回/.test(re2.apply) && !names(s3.plugins).includes(EXTRA) && names(s3.plugins).includes(SELF), JSON.stringify(names(s3.plugins)))
  check('退回记为成功，不需要再等确认；被退掉的那份成了「上一份」', s3.last?.action === 'rollback' && s3.last.ok === true && s3.trial === null && s3.previous?.name === goodName, JSON.stringify(s3.last))
  check('没有通过校验的包时点安装：409', (await post(dst, '/api/install')).status === 409)

  section('6 换上以后没等到确认就又重启：自动退回')
  const up2 = await upload(dst, goodName, good)
  const inst2 = await post(dst, '/api/install')
  const re3 = await restartLikeContainer(dst, { startAfter: false })          // 换上了，但 dsh 没起来（这里干脆不启动）
  const second = runApply(dst)                                                // 容器又被拉起一次
  await dst.start()
  const s4 = (await api(dst, '/api/status')).json
  check('自动换回上一份', up2.status === 200 && inst2.status === 202 && /已换上/.test(re3.apply) && /自动退回/.test(second.stdout) && !names(s4.plugins).includes(EXTRA), second.stdout + second.stderr)
  check('页面上能看到这次没装成和原因；坏的那份不留作「上一份」', s4.last?.ok === false && s4.last.rolledBack === true && s4.last.pack === goodName && s4.previous === null && s4.trial === null, JSON.stringify(s4.last))
  await sleep(2500)
  check('之后正常运行，不会再被当成没确认', (await api(dst, '/api/status')).json.last.ok === false && runApply(dst).stdout === '')

  section('7 换到一半进程被杀：入口脚本仍找得到换目录的脚本，接着换完')
  const up3 = await upload(dst, goodName, good)
  const inst3 = await post(dst, '/api/install')
  await Promise.race([dst.child.exited, sleep(20000)])
  const { applyOnStart } = await import(join(dst.dshHome, 'profiles/web/node_modules', SELF, 'lib/apply.mjs'))
  let killedAt = null
  try { applyOnStart(dst.dshHome, 'web', { fault: (l) => { if (l === '1:web:node_modules') { killedAt = l; throw new Error('killed') } } }) } catch { /* 模拟被杀 */ }
  check('打断在 node_modules 刚被挪走的位置：这时现行目录里没有插件了', up3.status === 200 && inst3.status === 202 && killedAt !== null && !existsSync(join(dst.dshHome, 'profiles/web/node_modules')))
  const resumed = runApply(dst)
  await dst.start()
  const s6 = await until(async () => { const s = (await api(dst, '/api/status')).json; return !s.trial && s }, 15000, '确认')
  check('再启动：接着换完，装上并确认', /已换上/.test(resumed.stdout) && names(s6.plugins).includes(EXTRA) && s6.last?.ok === true, resumed.stdout + resumed.stderr + JSON.stringify(s6.last))

  section('8 按插件生成：只带选中的插件和它自己的依赖；同一个包两边版本不同时两份都在、各用各的')
  const back = await post(dst, '/api/rollback'); await restartLikeContainer(dst)
  const o1 = (await api(dst, '/api/status')).json
  check('先退回到最初那一份：这边有自己的插件 B，没有 A；B 用的是这里共用位置的 2.0.0', back.status === 202 && names(o1.plugins).includes(USER_B) && !names(o1.plugins).includes(USER_A) && (await libOf(dst, 'b')).version === '2.0.0', JSON.stringify(names(o1.plugins)))
  check('生成那边插件 A 用的是 1.0.0', (await libOf(src, 'a')).version === '1.0.0')
  check('勾了没装的插件：400', (await post(src, '/api/export', JSON.stringify({ plugins: ['@dsh-serve/e2e-not-installed'] }))).status === 400)
  const pstart = await post(src, '/api/export', JSON.stringify({ plugins: [USER_A] }))
  const pready = await until(async () => { const s = (await api(src, '/api/status')).json; return s.export.status !== 'building' && s }, 120000, '打包')
  const partial = (await api(src, '/api/export/download?id=' + pready.export.id)).buf, partialName = pready.export.name
  writeFileSync(join(scratch, 'partial.tar.gz'), partial)
  const plist = tar(['-tzf', 'partial.tar.gz'], scratch).toString().split('\n')
  check('只生成勾选的：包里只有插件 A 和它用到的依赖（放在 A 自己的目录里），没有别的插件', pstart.status === 202 && pready.export.status === 'ready' && partialName.startsWith('dsh-plugins-') && plist.includes('plugins/' + USER_A + '/index.js') && plist.includes('plugins/' + USER_A + '/node_modules/' + LIB + '/package.json') && !plist.some((n) => n.startsWith('web/') || n.includes('dsh-plugin-proxy-auth') || n.includes('e2e-inspect')), pready.export.error ?? partialName)
  const pm = JSON.parse(tar(['-xzOf', 'partial.tar.gz', 'manifest.json'], scratch).toString())
  check('清单标明是按插件的包，写了带着哪些依赖、什么版本', pm.format === 2 && pm.plugins.length === 1 && pm.plugins[0].name === USER_A && pm.plugins[0].bundle === true && JSON.stringify(pm.plugins[0].bundled.map((d) => d.name + '@' + d.version)) === JSON.stringify([LIB + '@1.0.0']), JSON.stringify(pm.plugins))
  const pu = await upload(dst, partialName, partial)
  check('上传：进暂存，装上以后只多出插件 A，其余和现在一样', pu.status === 200 && pu.json.staged?.kind === 'plugins' && JSON.stringify(sorted(names(pu.json.staged.after))) === JSON.stringify(sorted([...names(o1.plugins), USER_A])), pu.status + ' ' + JSON.stringify(pu.json?.error ?? names(pu.json?.staged?.after)))
  const pinst = await post(dst, '/api/install'); const pre = await restartLikeContainer(dst)
  const o2 = await until(async () => { const s = (await api(dst, '/api/status')).json; return !s.trial && s }, 15000, '确认')
  check('安装、重启、确认，和整份的流程一样；原有插件一个不少', pinst.status === 202 && pre.exited && /已换上/.test(pre.apply) && o2.last?.ok === true && JSON.stringify(sorted(names(o2.plugins))) === JSON.stringify(sorted([...names(o1.plugins), USER_A])), JSON.stringify(o2.last))
  const va = await libOf(dst, 'a'), vb = await libOf(dst, 'b')
  check('同一个包两个版本都在、各用各的：A 用带来的 1.0.0，B 仍用这里原来的 2.0.0', va.version === '1.0.0' && vb.version === '2.0.0', JSON.stringify({ a: va, b: vb }))
  const dnm = join(dst.dshHome, 'profiles/web/node_modules'), ver = (f) => JSON.parse(readFileSync(join(dnm, f, 'package.json'), 'utf8')).version
  check('这里共用位置的那一份没被覆盖；带来的那一份在 A 自己的目录里', ver(LIB) === '2.0.0' && ver(USER_A + '/node_modules/' + LIB) === '1.0.0')
  check('站点配置仍然保留', readFileSync(dst.patchFile, 'utf8').includes('dst-site-config'))
  const pback = await post(dst, '/api/rollback'); await restartLikeContainer(dst)
  const o3 = (await api(dst, '/api/status')).json
  check('退回：只少了 A，B 仍然是 2.0.0', pback.status === 202 && JSON.stringify(sorted(names(o3.plugins))) === JSON.stringify(sorted(names(o1.plugins))) && (await libOf(dst, 'b')).version === '2.0.0', JSON.stringify(names(o3.plugins)))

  section('9 按插件的包：装不了的情况')
  const pu2 = await upload(dst, partialName, partial)
  const profileFile = join(dst.dshHome, 'profiles/web/package.json'), profileText = readFileSync(profileFile, 'utf8')
  writeFileSync(profileFile, profileText.replace(/\}\s*$/, ',"x-e2e-touched":true}\n'))             // 上传之后有人在这里装过、卸过插件
  const stale = await post(dst, '/api/install')
  check('上传之后这里装着的插件有变化：拒绝安装，没有重启', pu2.status === 200 && stale.status === 409 && /有变化/.test(stale.json.error) && (await api(dst, '/api/status')).json.pending === null, stale.status + ' ' + stale.json?.error)
  writeFileSync(profileFile, profileText)
  const remakePartial = (label, edit) => {
    const d = join(scratch, label); rmSync(d, { recursive: true, force: true }); mkdirSync(d)
    tar(['-xzf', join(scratch, 'partial.tar.gz'), '-C', d])
    const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8')); edit(m, d)
    writeFileSync(join(d, 'manifest.json'), JSON.stringify(m))
    tar(['-czf', join(scratch, label + '.tar.gz'), 'manifest.json', 'plugins'], d)
    return readFileSync(join(scratch, label + '.tar.gz'))
  }
  const q1 = await upload(dst, 'bad-ref.tar.gz', remakePartial('bad-ref', (_m, d) => writeFileSync(join(d, 'plugins', USER_A, 'cordis.patch.yml'), readFileSync(join(d, 'plugins', USER_A, 'cordis.patch.yml'), 'utf8') + "    - id: e2e-missing\n      name: '@dsh-serve/e2e-not-there/plugin.mjs'\n")))
  check('插件的配置引用了这里没有的包：拒绝，说出是哪个', q1.status === 422 && /e2e-not-there/.test(q1.json.error), q1.json?.error)
  check('合并到一半才被拒的：先前暂存的包也清掉了，状态里不再显示', (await api(dst, '/api/status')).json.staged === null)
  const q2 = await upload(dst, 'needs-plugin.tar.gz', remakePartial('needs-plugin', (m) => { m.plugins[0].requires = ['@dsh-serve/e2e-absent-plugin'] }))
  check('依赖的别的插件这里没有装：拒绝', q2.status === 422 && /e2e-absent-plugin/.test(q2.json.error), q2.json?.error)
  const q3 = await upload(dst, 'needs-peer.tar.gz', remakePartial('needs-peer', (m) => { m.plugins[0].peers = ['e2e-absent-peer'] }))
  check('要由环境提供的包这里没有：拒绝', q3.status === 422 && /e2e-absent-peer/.test(q3.json.error), q3.json?.error)
  const q4 = await upload(dst, 'mismatch.tar.gz', remakePartial('mismatch', (m) => { m.plugins[0].version = '9.9.9' }))
  check('包里的插件和清单对不上：拒绝', q4.status === 422 && /对不上/.test(q4.json.error), q4.json?.error)
  const q5 = await upload(dst, 'other-version.tar.gz', remakePartial('p-other-version', (m) => { m.dshVersion = '0.0.1' }))
  check('别的 dsh 版本上生成的：拒绝', q5.status === 422 && /版本必须一致/.test(q5.json.error), q5.json?.error)
  const q6 = await upload(dst, 'mixed.tar.gz', (() => { const d = join(scratch, 'mixed'); rmSync(d, { recursive: true, force: true }); mkdirSync(join(d, 'web'), { recursive: true }); tar(['-xzf', join(scratch, 'partial.tar.gz'), '-C', d]); writeFileSync(join(d, 'web/package.json'), '{}'); tar(['-czf', join(scratch, 'mixed.tar.gz'), 'manifest.json', 'plugins', 'web'], d); return readFileSync(join(scratch, 'mixed.tar.gz')) })())
  check('按插件的包里混进了整份的目录：拒绝', q6.status === 422 && /不该有的路径/.test(q6.json.error), q6.json?.error)
  const o4 = (await api(dst, '/api/status')).json
  check('这些被拒的都没动现在装着的', JSON.stringify(sorted(names(o4.plugins))) === JSON.stringify(sorted(names(o1.plugins))) && o4.pending === null && (await libOf(dst, 'b')).version === '2.0.0')

  section('10 只开生成、不开安装的环境')
  await src.stop()
  srcCfg = cfg(', install: false'); src.writePatch()
  await src.start()
  const s5 = (await api(src, '/api/status')).json
  check('状态里标明没有开安装；上传、安装、退回都是 403', s5.installEnabled === false && (await post(src, '/api/upload/start', JSON.stringify({ name: 'a.tar.gz', size: 10 }))).status === 403 && (await post(src, '/api/install')).status === 403 && (await post(src, '/api/rollback')).status === 403)
  check('生成照常', (await post(src, '/api/export')).status === 202)
  await until(async () => (await api(src, '/api/status')).json.export.status !== 'building', 120000, '打包')

  section('11 两级权限（生成这边）：配了管理员名单以后，名单外的账号只能打包业务插件')
  // 题目里的插件都在 @dsh-serve/ 下，所以把「只有管理员能打包」的前缀换成服务化插件和 EXTRA，留 USER_A 当业务插件；默认前缀由单元测试管
  await src.stop()
  srcCfg = cfg(", admins: ['管理员'], adminOnly: ['@dsh-serve/dsh-plugin-', '" + EXTRA + "']"); src.writePatch()
  await src.start()
  const as = (user) => { const h = { 'x-dsh-serve-proxy-auth': KEY, ...(user ? { 'x-dsh-serve-user': encodeURIComponent(user) } : {}) }; return { r: h, w: { ...h, 'x-plugin-pack': '1' } } }
  const boss = as('管理员'), dev = as('研发甲'), anon = as(null)
  const stOf = async (u) => (await api(src, '/api/status', { headers: u.r })).json
  const waitExport = (u) => until(async () => { const s = await stOf(u); return !s.busy && s }, 120000, '打包')
  const a0 = await stOf(boss), d0 = await stOf(dev), n0 = await stOf(anon)
  check('管理员：标明是管理员，看到全部插件', a0.admin === true && a0.adminsConfigured === true && a0.account === '管理员' && names(a0.plugins).includes(SELF) && names(a0.plugins).includes(EXTRA) && names(a0.plugins).includes(USER_A), JSON.stringify(names(a0.plugins)))
  check('名单外的账号：标明不是管理员，只看到业务插件', d0.admin === false && d0.account === '研发甲' && JSON.stringify(names(d0.plugins)) === JSON.stringify([USER_A]), JSON.stringify(names(d0.plugins)))
  check('认不出账号的（没带账号头）：当成名单外', n0.admin === false && JSON.stringify(names(n0.plugins)) === JSON.stringify([USER_A]), JSON.stringify(n0.plugins && names(n0.plugins)))
  const d1 = await post(src, '/api/export', undefined, dev.w), d2 = await post(src, '/api/export', JSON.stringify({ plugins: [USER_A, SELF] }), dev.w)
  check('名单外：生成全部插件的包 403；勾选里带了服务化插件 403，说出是哪个；都没开始打包', d1.status === 403 && /管理员/.test(d1.json.error) && d2.status === 403 && d2.json.error.includes(SELF) && !d2.json.error.includes(USER_A) && (await stOf(boss)).busy === null, d1.status + ' ' + d2.status + ' ' + d2.json?.error)
  const d4 = await post(src, '/api/export', JSON.stringify({ plugins: [USER_A] }), dev.w)
  const d5 = d4.status === 202 ? await waitExport(dev) : {}
  const d6 = d5.export ? await api(src, '/api/export/download?id=' + d5.export.id, { headers: dev.r }) : {}
  check('名单外：只勾业务插件能生成、能下载', d4.status === 202 && d5.export?.status === 'ready' && d6.status === 200 && d6.buf.length === d5.export.size, d4.status + ' ' + JSON.stringify(d5.export) + ' ' + d6.status)
  const a1 = await post(src, '/api/export', undefined, boss.w)
  const a2 = a1.status === 202 ? await waitExport(boss) : {}
  const d7 = await stOf(dev)
  const d8 = a2.export ? await api(src, '/api/export/download?id=' + a2.export.id, { headers: dev.r }) : {}
  const a3 = a2.export ? await api(src, '/api/export/download?id=' + a2.export.id, { headers: boss.r }) : {}
  check('管理员生成的全部插件的包：名单外的账号在状态里看不到，拿着编号也下不了（403）；管理员能下', a2.export?.status === 'ready' && a2.export.plugins === null && d7.export === null && d8.status === 403 && a3.status === 200, JSON.stringify(a2.export) + ' ' + JSON.stringify(d7.export) + ' ' + d8.status + ' ' + a3.status)
  const a4 = await post(src, '/api/export', JSON.stringify({ plugins: [SELF] }), boss.w)
  const a5 = a4.status === 202 ? await waitExport(boss) : {}
  const d9 = a5.export ? await api(src, '/api/export/download?id=' + a5.export.id, { headers: dev.r }) : {}
  check('管理员按插件打的服务化插件的包：名单外同样看不到、下不了', a5.export?.status === 'ready' && (await stOf(dev)).export === null && d9.status === 403, JSON.stringify(a5.export) + ' ' + d9.status)
  const selfPack = a5.export ? (await api(src, '/api/export/download?id=' + a5.export.id, { headers: boss.r })).buf : Buffer.alloc(0), selfPackName = a5.export?.name
  const a6 = await post(src, '/api/upload/start', JSON.stringify({ name: 'a.tar.gz', size: 10 }), boss.w)
  check('管理员：上传照常', a6.status === 200 && !!a6.json.id, a6.status + ' ' + JSON.stringify(a6.json))
  const log = readFileSync(join(src.dshHome, 'logs/plugin-pack.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  check('被拒的操作记进操作记录，带账号', log.some((l) => l.event === 'denied' && l.by === '研发甲' && /全部插件/.test(l.what)), JSON.stringify(log.filter((l) => l.event === 'denied').slice(0, 3)))

  section('12 两级权限（安装这边）：名单外的账号能上传、安装、退回只含业务插件的包，别的包不行')
  await dst.stop()
  const levels = ", admins: ['管理员'], adminOnly: ['@dsh-serve/dsh-plugin-', '" + EXTRA + "']"
  dstCfg = cfg(levels); dst.writePatch()
  await dst.start()
  const dstOf = async (u) => (await api(dst, '/api/status', { headers: u.r })).json
  const settled = (u) => until(async () => { const s = await dstOf(u); return !s.trial && !s.pending && s }, 15000, '确认')
  const e0 = await dstOf(dev), b0 = await dstOf(boss)
  check('名单外：状态里标明能用上传安装；现在装着的不是业务插件的包，上一份不给看、标明要找管理员', e0.admin === false && e0.installAllowed === true && e0.staged === null && e0.stagedHidden === false && e0.previous === null && e0.previousLocked === true && !!b0.previous && b0.installAllowed === true, JSON.stringify({ previous: e0.previous, locked: e0.previousLocked, boss: b0.previous?.name }))
  const e1 = await post(dst, '/api/rollback', undefined, dev.w)
  check('名单外：这时退回是 403，没有重启', e1.status === 403 && /管理员/.test(e1.json.error) && (await dstOf(boss)).pending === null, e1.status + ' ' + e1.json?.error)
  const e2 = await upload(dst, goodName, good, dev.w)
  const e3 = await upload(dst, selfPackName, selfPack, dev.w)
  check('名单外：上传全部插件的包 403；上传按插件但含服务化插件的包 403，说出是哪个；都没进暂存', e2.status === 403 && /全部插件/.test(e2.json.error) && e3.status === 403 && e3.json.error.includes(SELF) && (await dstOf(boss)).staged === null, e2.status + ' ' + e2.json?.error + ' | ' + e3.status + ' ' + e3.json?.error)
  const b1 = await upload(dst, goodName, good, boss.w)
  const e4 = await dstOf(dev)
  const e5 = [await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev.w), await post(dst, '/api/staged/discard', undefined, dev.w), await post(dst, '/api/install', undefined, dev.w)]
  const b2 = await dstOf(boss)
  check('管理员上传了全部插件的包：名单外看不到它（只知道有），不能顶掉、放弃、安装它；包还在，没有重启', b1.status === 200 && e4.staged === null && e4.stagedHidden === true && e5.every((r) => r.status === 403 && /管理员/.test(r.json.error)) && b2.staged?.name === goodName && b2.pending === null, b1.status + ' ' + e5.map((r) => r.status).join(' '))
  const b3 = await post(dst, '/api/staged/discard', undefined, boss.w)
  const before = await dstOf(boss)
  const e6 = await upload(dst, partialName, partial, dev.w)
  check('名单外：上传只含业务插件的包，进暂存，自己能看到', b3.status === 200 && e6.status === 200 && e6.json.staged?.kind === 'plugins' && e6.json.stagedHidden === false && JSON.stringify(names(e6.json.staged.manifest.plugins)) === JSON.stringify([USER_A]), e6.status + ' ' + JSON.stringify(e6.json?.error ?? e6.json?.staged?.name))
  const e7 = await post(dst, '/api/install', undefined, dev.w); const re12 = await restartLikeContainer(dst)
  const e8 = await settled(dev), b4 = await dstOf(boss)
  check('名单外：安装，重启后装上并确认，操作人是它；只多出这个业务插件', e7.status === 202 && re12.exited && /已换上/.test(re12.apply) && e8.last?.ok === true && e8.last.by === '研发甲' && JSON.stringify(sorted(names(b4.plugins))) === JSON.stringify(sorted([...names(before.plugins), USER_A])), e7.status + ' ' + JSON.stringify(e8.last))
  check('名单外：这次是它能退的，看得到上一份', !!e8.previous && e8.previousLocked === false, JSON.stringify(e8.previous))
  const e9 = await post(dst, '/api/rollback', undefined, dev.w); const re13 = await restartLikeContainer(dst)
  const b5 = await dstOf(boss), e10 = await dstOf(dev)
  check('名单外：退回这一次，重启后回到安装之前；之后现在装着的又不是业务插件的包了，再退要找管理员', e9.status === 202 && re13.exited && /已退回/.test(re13.apply) && JSON.stringify(sorted(names(b5.plugins))) === JSON.stringify(sorted(names(before.plugins))) && b5.last?.action === 'rollback' && b5.last.by === '研发甲' && e10.previous === null && e10.previousLocked === true, e9.status + ' ' + JSON.stringify(b5.last))
  const log2 = readFileSync(join(dst.dshHome, 'logs/plugin-pack.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  check('操作记录：被拒的上传、安装、退回各有一条 denied；装上和退回记的是这个账号', ['上传全部插件', '安装', '退回'].every((w) => log2.some((l) => l.event === 'denied' && l.by === '研发甲' && l.what.includes(w))) && log2.some((l) => l.event === 'install' && l.by === '研发甲') && log2.some((l) => l.event === 'rollback' && l.by === '研发甲'), JSON.stringify(log2.filter((l) => l.event === 'denied').map((l) => l.what)))
  await dst.stop()
  dstCfg = cfg(levels + ', othersInstall: false'); dst.writePatch()
  await dst.start()
  const f0 = await dstOf(dev)
  const f1 = [await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev.w), await post(dst, '/api/upload/finish?id=x', undefined, dev.w), await post(dst, '/api/staged/discard', undefined, dev.w), await post(dst, '/api/install', undefined, dev.w), await post(dst, '/api/rollback', undefined, dev.w)]
  const f2 = await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), boss.w)
  check('othersInstall: false：名单外的上传、放弃、安装、退回都是 403，状态里标明不能用；管理员照常', f0.installAllowed === false && f1.every((r) => r.status === 403 && /管理员/.test(r.json.error)) && f2.status === 200 && (await dstOf(boss)).pending === null, f0.installAllowed + ' ' + f1.map((r) => r.status).join(' ') + ' ' + f2.status)

  section('13 同一时间只让一个人更新：占用、让出；每次更新的结果记进操作记录和运维日志')
  await dst.stop()
  dstCfg = cfg(levels + ', lockIdleMs: 2500'); dst.writePatch()
  await dst.start()
  const dev2 = as('研发乙')
  const g0 = await dstOf(dev)
  check('重启后没有人占着（上一节管理员只开了个头的上传不算）', g0.lock === null, JSON.stringify(g0.lock))
  const g1 = await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev.w)
  const g2 = await dstOf(dev), g3 = await dstOf(dev2)
  check('甲开始上传：占用归甲，乙在状态里看到是谁、什么时候开始的', g1.status === 200 && g2.lock?.by === '研发甲' && g2.lock.mine === true && g3.lock?.by === '研发甲' && g3.lock.mine === false && !!g3.lock.at, JSON.stringify(g3.lock))
  const g4 = [await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev2.w), await post(dst, '/api/staged/discard', undefined, dev2.w), await post(dst, '/api/install', undefined, dev2.w), await post(dst, '/api/rollback', undefined, dev2.w)]
  check('乙这时上传、放弃、安装、退回都是 409，说出是谁在更新；没有等着生效的操作', g4.every((r) => r.status === 409 && r.json.error.includes('研发甲') && r.json.lock?.by === '研发甲') && (await dstOf(boss)).pending === null, g4.map((r) => r.status + ' ' + r.json?.error).join(' | '))
  const g5 = await post(dst, '/api/lock/release', undefined, dev2.w), g6 = await post(dst, '/api/lock/release', undefined, boss.w)
  check('乙不能让甲让出（403）；管理员可以，让出后没人占', g5.status === 403 && (await dstOf(boss)).lock === null && g6.status === 200 && g6.json.lock === null, g5.status + ' ' + g6.status)
  const g7 = await upload(dst, partialName, partial, dev.w)
  await sleep(2800)
  const g8 = await dstOf(dev2)
  const g9 = await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev2.w)
  const g10 = await post(dst, '/api/install', undefined, dev.w)
  check('甲传好以后超过时限没动作：自动让出，乙可以开始；这时甲再点安装是 409，没有重启', g7.status === 200 && g7.json.lock?.mine === true && g8.lock === null && g9.status === 200 && g10.status === 409 && g10.json.error.includes('研发乙') && (await dstOf(boss)).pending === null, g7.status + ' ' + JSON.stringify(g8.lock) + ' ' + g9.status + ' ' + g10.status)
  const g11 = await post(dst, '/api/staged/discard', undefined, dev2.w)
  check('乙放弃：暂存清掉，占用也让出', g11.status === 200 && g11.json.staged === null && g11.json.lock === null, g11.status + ' ' + JSON.stringify(g11.json?.lock))
  const g12 = await upload(dst, partialName, partial, dev.w)
  const g13 = await post(dst, '/api/install', undefined, dev.w); const re14 = await restartLikeContainer(dst)
  const g14 = await settled(dev)
  check('甲上传并安装：装上确认以后占用让出，乙可以接着更新', g12.status === 200 && g13.status === 202 && re14.exited && g14.last?.ok === true && g14.lock === null && (await post(dst, '/api/upload/start', JSON.stringify({ name: partialName, size: partial.length }), dev2.w)).status === 200, g13.status + ' ' + JSON.stringify(g14.last) + ' ' + JSON.stringify(g14.lock))
  const jsonl = (f) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const rec = jsonl(join(dst.dshHome, 'logs/plugin-pack.jsonl')), results = rec.filter((l) => l.event === 'result')
  const okOne = results.findLast((l) => l.ok === true && l.action === 'install')
  check('操作记录里每次更新有一条结果：谁、哪个包、哪些插件什么版本、成功', okOne?.by === '研发甲' && okOne.pack === partialName && okOne.kind === 'plugins' && JSON.stringify(okOne.plugins) === JSON.stringify([USER_A + '@0.0.0']) && !!okOne.at, JSON.stringify(okOne))
  check('没装成自动退回的那次（第 6 节）也有结果：失败、原因、是哪个包；手动退回也有', results.some((l) => l.ok === false && l.rolledBack === true && l.pack === goodName && l.by === '研发甲' && /没有正常启动/.test(l.message)) && results.some((l) => l.action === 'rollback' && l.ok === true && l.pack === partialName), JSON.stringify(results.map((l) => [l.action, l.ok, l.pack])))
  check('状态里带更新记录（最新的在前），页面用它显示', g14.history?.[0]?.at === okOne?.at && g14.history[0].by === '研发甲' && g14.history.some((h) => h.ok === false && h.rolledBack === true) && g14.history.length === results.length, JSON.stringify((g14.history ?? []).map((h) => [h.action, h.ok, h.by])))
  check('状态里写明点退回会撤掉哪一次安装：谁、什么时候装的、哪些插件；乙也看得到是甲装的', g14.undo?.by === '研发甲' && g14.undo.at === okOne?.at && g14.undo.pack === partialName && JSON.stringify(g14.undo.plugins) === JSON.stringify([USER_A + '@0.0.0']) && (await dstOf(dev2)).undo?.by === '研发甲', JSON.stringify(g14.undo))
  check('同一次结果只记一条（重启不重复记）', new Set(results.map((l) => l.at)).size === results.length, results.length + ' 条')
  check('被占用挡住的操作有记录，带是谁占着', rec.some((l) => l.event === 'lock-busy' && l.by === '研发乙' && l.holder === '研发甲') && rec.some((l) => l.event === 'lock-released' && l.by === '管理员' && l.holder === '研发甲'))
  const opsDir = join(dst.work, 'ops')
  const ops = await until(async () => { const all = readdirSync(opsDir).filter((f) => /^ops-\d{8}\.jsonl$/.test(f)).flatMap((f) => jsonl(join(opsDir, f))).filter((l) => l.source === 'plugin-pack'); return all.some((l) => l.event === 'result' && l.at === okOne?.at) && all }, 10000, '运维日志')
  const opsOk = ops.find((l) => l.event === 'result' && l.at === okOne?.at)
  check('运维日志里也有：source=plugin-pack，结果那条带账号、包、插件清单、成功', opsOk?.user === '研发甲' && opsOk.ok === true && opsOk.pack === partialName && JSON.stringify(opsOk.plugins) === JSON.stringify([USER_A + '@0.0.0']) && opsOk.action === 'install', JSON.stringify(opsOk))
  check('运维日志里也有失败的那次、上传和被拒的操作', ops.some((l) => l.event === 'result' && l.ok === false && l.rolledBack === true) && ops.some((l) => l.event === 'upload' && l.user === '研发甲') && ops.some((l) => l.event === 'denied' && l.user === '研发甲'), JSON.stringify([...new Set(ops.map((l) => l.event))]))

  failed = await src.finish()
} catch (error) { failed = await src.finish(error) }
await dst.finish()
process.exit(failed ? 1 : 0)
