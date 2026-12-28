// 启动前换目录（lib/apply.mjs）：安装、退回、没确认自动退回、换到一半被杀后接着换、站点配置不动。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { applyOnStart, packBrief, readState, rootsOf, stateFileOf, writeState } from '../lib/apply.mjs'

function put(base, files) { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(base, f)), { recursive: true }); writeFileSync(join(base, f), text) } }
function tree(dir, skip = ['.plugin-pack']) {
  const out = {}
  const walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (rel === '' && skip.includes(e.name)) continue; const p = join(d, e.name), r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) walk(p, r); else out[r] = readFileSync(p, 'utf8') } }
  if (existsSync(dir)) walk(dir, '')
  return out
}
const OLD_WEB = { 'package.json': 'old-pkg', 'node_modules/a/index.js': 'a1', 'node_modules/gone/index.js': 'gone', 'cordis.patch.yml': 'site-config', '.plugin-manager/logs/x.log': 'log' }
const NEW_WEB = { 'package.json': 'new-pkg', 'node_modules/a/index.js': 'a2', 'node_modules/b/index.js': 'b1', 'pnpm-lock.yaml': 'lock' }
const OLD_LOCAL = { 'packs/a.tgz': 'A1' }
const NEW_LOCAL = { 'packs/a.tgz': 'A2', 'packs/b.tgz': 'B1' }
const SITE = { 'cordis.patch.yml': 'site-config', '.plugin-manager/logs/x.log': 'log' }

function setup({ local = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'plugin-pack-apply-'))
  const [web, loc] = rootsOf(home)
  put(web.dir, OLD_WEB)
  if (local) put(loc.dir, OLD_LOCAL)
  return { home, web: web.dir, loc: loc.dir, file: stateFileOf(home), done: () => rmSync(home, { recursive: true, force: true }) }
}
function stage(env, webFiles = NEW_WEB, localFiles = NEW_LOCAL) {
  put(join(env.web, '.plugin-pack/staged'), webFiles)
  if (localFiles) put(join(env.loc, '.plugin-pack/staged'), localFiles)
  writeState(env.file, { ...readState(env.file), staged: { name: 'new.tar.gz' }, pending: { action: 'install', by: 'alice' } })
}

test('结果里带的包信息：按插件的包列出每个插件和版本，整份的只给个数', () => {
  const plugins = [{ name: '@acme/a', version: '1.2.0' }, { name: '@acme/b', version: '0.1.0' }]
  assert.deepEqual(packBrief({ name: 'p.tar.gz', kind: 'plugins', manifest: { plugins } }), { pack: 'p.tar.gz', kind: 'plugins', plugins: ['@acme/a@1.2.0', '@acme/b@0.1.0'], pluginCount: 2 })
  assert.deepEqual(packBrief({ name: 'f.tar.gz', kind: 'full', manifest: { plugins } }), { pack: 'f.tar.gz', kind: 'full', plugins: null, pluginCount: 2 })
  assert.deepEqual(packBrief({ name: 'old.tar.gz', manifest: { plugins } }), { pack: 'old.tar.gz', kind: 'full', plugins: null, pluginCount: 2 }, '0.1.x 留下的记录没有 kind')
  assert.deepEqual(packBrief(null), { pack: null })
  assert.deepEqual(packBrief({ name: null }), { pack: null })
})

test('没有状态文件：什么都不做', () => {
  const env = setup()
  assert.equal(applyOnStart(env.home), null)
  assert.deepEqual(tree(env.web), OLD_WEB)
  env.done()
})

test('安装：内容等于包里的，站点配置和插件管理器日志不动，旧内容进 prev', () => {
  const env = setup(); stage(env)
  assert.match(applyOnStart(env.home, 'web', { now: 'T1' }), /已换上/)
  assert.deepEqual(tree(env.web), { ...NEW_WEB, ...SITE })
  assert.deepEqual(tree(env.loc), NEW_LOCAL)
  const { 'cordis.patch.yml': _c, '.plugin-manager/logs/x.log': _l, ...oldPlugins } = OLD_WEB
  assert.deepEqual(tree(join(env.web, '.plugin-pack/prev'), []), oldPlugins)
  assert.deepEqual(tree(join(env.loc, '.plugin-pack/prev'), []), OLD_LOCAL)
  const s = readState(env.file)
  assert.deepEqual(s.trial, { action: 'install', at: 'T1', by: 'alice' })
  assert.equal(s.current.name, 'new.tar.gz'); assert.equal(s.pending, null); assert.equal(s.staged, null); assert.equal(s.swap, undefined)
  assert.equal(existsSync(join(env.web, '.plugin-pack/staged')), false)
  env.done()
})

test('包里带了站点配置同名的文件：不覆盖站点的', () => {
  const env = setup(); stage(env, { ...NEW_WEB, 'cordis.patch.yml': 'from-pack' })
  applyOnStart(env.home)
  assert.equal(tree(env.web)['cordis.patch.yml'], 'site-config')
  env.done()
})

test('确认之后再启动：不动', () => {
  const env = setup(); stage(env); applyOnStart(env.home)
  writeState(env.file, { ...readState(env.file), trial: null, last: { action: 'install', ok: true } })
  assert.equal(applyOnStart(env.home), null)
  assert.deepEqual(tree(env.web), { ...NEW_WEB, ...SITE })
  env.done()
})

test('没等到确认就又启动：自动退回，坏的那份不留作「上一份」', () => {
  const env = setup(); stage(env); applyOnStart(env.home)
  assert.match(applyOnStart(env.home, 'web', { now: 'T2' }), /自动退回/)
  assert.deepEqual(tree(env.web), OLD_WEB)
  assert.deepEqual(tree(env.loc), OLD_LOCAL)
  const s = readState(env.file)
  assert.equal(s.last.ok, false); assert.equal(s.last.rolledBack, true); assert.equal(s.last.pack, 'new.tar.gz'); assert.equal(s.trial, null); assert.equal(s.previous, null)
  assert.equal(existsSync(join(env.web, '.plugin-pack/prev')), false)
  assert.equal(applyOnStart(env.home), null)                    // 再启动不再折腾
  env.done()
})

test('手动退回：换回上一份，再退一次又换回来；退回不需要确认', () => {
  const env = setup(); stage(env); applyOnStart(env.home)
  writeState(env.file, { ...readState(env.file), trial: null, pending: { action: 'rollback', by: 'bob' } })
  assert.match(applyOnStart(env.home), /已退回/)
  assert.deepEqual(tree(env.web), OLD_WEB)
  let s = readState(env.file)
  assert.equal(s.trial, null); assert.equal(s.last.ok, true); assert.equal(s.previous.name, 'new.tar.gz'); assert.equal(s.current, null)
  assert.equal(applyOnStart(env.home), null)
  writeState(env.file, { ...readState(env.file), pending: { action: 'rollback', by: 'bob' } })
  applyOnStart(env.home)
  assert.deepEqual(tree(env.web), { ...NEW_WEB, ...SITE })
  env.done()
})

test('要装但暂存目录不在了、要退但没有上一份：不动，记下原因', () => {
  const env = setup()
  writeState(env.file, { pending: { action: 'install', by: 'alice' }, staged: { name: 'x' } })
  assert.match(applyOnStart(env.home), /没有安装/)
  assert.deepEqual(tree(env.web), OLD_WEB)
  assert.equal(readState(env.file).last.ok, false)
  writeState(env.file, { pending: { action: 'rollback' } })
  assert.match(applyOnStart(env.home), /没有上一份/)
  assert.deepEqual(tree(env.web), OLD_WEB)
  env.done()
})

test('没有 local-plugins 目录的环境也能装', () => {
  const env = setup({ local: false }); stage(env, NEW_WEB, null)
  applyOnStart(env.home)
  assert.deepEqual(tree(env.web), { ...NEW_WEB, ...SITE })
  env.done()
})

test('包里没有 local-plugins 的内容：换完以后它是空的，退回时原样回来', () => {
  const env = setup(); stage(env, NEW_WEB, null)
  applyOnStart(env.home)
  assert.deepEqual(tree(env.loc), {})
  writeState(env.file, { ...readState(env.file), trial: null, pending: { action: 'rollback' } })
  applyOnStart(env.home)
  assert.deepEqual(tree(env.loc), OLD_LOCAL)
  env.done()
})

test('换到一半被杀：在每一个位置打断，下次启动都能换完，结果和没被打断一样', () => {
  // 先数出一次安装里有多少个可打断的位置
  const labels = []
  { const env = setup(); stage(env); applyOnStart(env.home, 'web', { fault: (l) => labels.push(l) }); env.done() }
  assert.ok(labels.length >= 10, '打断位置太少：' + labels.length)
  for (const at of labels) {
    const env = setup(); stage(env)
    assert.throws(() => applyOnStart(env.home, 'web', { fault: (l) => { if (l === at) throw new Error('killed at ' + l) } }), /killed/)
    assert.match(applyOnStart(env.home, 'web', { now: 'T1' }), /已换上/, '打断在 ' + at)
    assert.deepEqual(tree(env.web), { ...NEW_WEB, ...SITE }, '打断在 ' + at)
    assert.deepEqual(tree(env.loc), NEW_LOCAL, '打断在 ' + at)
    assert.deepEqual(tree(join(env.loc, '.plugin-pack/prev'), []), OLD_LOCAL, '打断在 ' + at)
    assert.deepEqual(readState(env.file).trial, { action: 'install', at: 'T1', by: 'alice' })
    // 然后没确认 → 自动退回，也要回到原样
    applyOnStart(env.home)
    assert.deepEqual(tree(env.web), OLD_WEB, '打断在 ' + at + ' 之后退回')
    assert.deepEqual(tree(env.loc), OLD_LOCAL, '打断在 ' + at + ' 之后退回')
    env.done()
  }
})

test('自动退回换到一半被杀：下次接着退完', () => {
  const labels = []
  { const env = setup(); stage(env); applyOnStart(env.home); applyOnStart(env.home, 'web', { fault: (l) => labels.push(l) }); env.done() }
  for (const at of labels) {
    const env = setup(); stage(env); applyOnStart(env.home)
    assert.throws(() => applyOnStart(env.home, 'web', { fault: (l) => { if (l === at) throw new Error('killed') } }))
    assert.match(applyOnStart(env.home), /自动退回/, '打断在 ' + at)
    assert.deepEqual(tree(env.web), OLD_WEB, '打断在 ' + at)
    assert.deepEqual(tree(env.loc), OLD_LOCAL, '打断在 ' + at)
    assert.equal(readState(env.file).last.rolledBack, true)
    env.done()
  }
})
