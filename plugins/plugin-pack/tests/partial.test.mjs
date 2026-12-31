// 按插件生成：要带走哪些依赖、bundles 插在哪、配置层引用了谁（lib/partial.mjs）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { adminOnlyName, closureOf, insertBundle, isAdminAccount, lockHolder, openManifest, patchRefs, resolveFrom } from '../lib/partial.mjs'

function tree(files) {
  const web = mkdtempSync(join(tmpdir(), 'plugin-pack-partial-'))
  for (const [f, v] of Object.entries(files)) { mkdirSync(dirname(join(web, f)), { recursive: true }); writeFileSync(join(web, f), typeof v === 'string' ? v : JSON.stringify(v)) }
  return { web, nm: (p) => join(web, 'node_modules', p), done: () => rmSync(web, { recursive: true, force: true }) }
}
const pkg = (name, version, more = {}) => ({ name, version, ...more })
const P = '@x/dsh-plugin-a'

test('零依赖的插件：什么都不用带', () => {
  const t = tree({ ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0') })
  assert.deepEqual(closureOf(t.nm(P), t.web), { copies: [], peers: [], requires: [], missing: [] })
  t.done()
})

test('装在共用位置的依赖和它的依赖都带走，带上版本', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { lib: '^1' } }),
    'node_modules/lib/package.json': pkg('lib', '1.2.0', { dependencies: { deep: '*' }, optionalDependencies: { 'lib-linux': '*', 'lib-win': '*' } }),
    'node_modules/deep/package.json': pkg('deep', '3.0.0'),
    'node_modules/lib-linux/package.json': pkg('lib-linux', '1.2.0'),
    'node_modules/unrelated/package.json': pkg('unrelated', '9.9.9'),
  })
  const c = closureOf(t.nm(P), t.web)
  assert.deepEqual(c.copies.map((x) => x.name + '@' + x.version).sort(), ['deep@3.0.0', 'lib-linux@1.2.0', 'lib@1.2.0'])
  assert.deepEqual(c.missing, [])                              // 没装上的可选依赖（lib-win）不算缺
  assert.equal(c.copies.find((x) => x.name === 'lib').from, t.nm('lib'))
  t.done()
})

test('可选的 peer（peerDependenciesMeta 里标了 optional）没有也能用，不要求目标环境有；必需的照样列出', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { db: '*' }, peerDependencies: { must: '*' } }),
    'node_modules/db/package.json': pkg('db', '8.0.0', { peerDependencies: { 'db-native': '*', 'db-core': '*' }, peerDependenciesMeta: { 'db-native': { optional: true }, 'db-core': { optional: false } } }),
  })
  assert.deepEqual(closureOf(t.nm(P), t.web).peers.sort(), ['db-core', 'must'])
  t.done()
})

test('已经在插件自己目录里的依赖不重复带；它再往外要的仍然带', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { lib: '^2' } }),
    ['node_modules/' + P + '/node_modules/lib/package.json']: pkg('lib', '2.0.0', { dependencies: { deep: '*' } }),
    'node_modules/lib/package.json': pkg('lib', '1.0.0'),        // 共用位置是别的版本，不该被带走
    'node_modules/deep/package.json': pkg('deep', '3.0.0'),
  })
  assert.deepEqual(closureOf(t.nm(P), t.web).copies.map((x) => x.name + '@' + x.version), ['deep@3.0.0'])
  t.done()
})

test('依赖自己目录里还套着另一个版本：跟着那个依赖整目录走，不单独列', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { a: '*', b: '*' } }),
    'node_modules/a/package.json': pkg('a', '1.0.0', { dependencies: { b: '^1' } }),
    'node_modules/a/node_modules/b/package.json': pkg('b', '1.0.0'),
    'node_modules/b/package.json': pkg('b', '2.0.0'),
  })
  assert.deepEqual(closureOf(t.nm(P), t.web).copies.map((x) => x.name + '@' + x.version).sort(), ['a@1.0.0', 'b@2.0.0'])
  t.done()
})

test('插件自带一个版本、它的依赖要用共用位置的另一个版本：后者放进那个依赖自己的目录里，两份都在', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { lib: '^2', a: '*' } }),
    ['node_modules/' + P + '/node_modules/lib/package.json']: pkg('lib', '2.0.0'),
    'node_modules/a/package.json': pkg('a', '1.0.0', { dependencies: { lib: '^1' } }),
    'node_modules/lib/package.json': pkg('lib', '1.0.0'),
  })
  const c = closureOf(t.nm(P), t.web)
  assert.deepEqual(c.copies.map((x) => x.dest + ' ' + x.name + '@' + x.version).sort(), ['node_modules/a a@1.0.0', 'node_modules/a/node_modules/lib lib@1.0.0'])
  t.done()
})

test('dsh 自己的包不带；peer 不带、记下来；依赖里的别的插件不带、记下来；缺的依赖报出来', () => {
  const t = tree({
    ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0', { dependencies: { '@deepseek-ai/dsh-tools': '*', '@x/dsh-plugin-b': '*', gone: '*', lib: '*' }, peerDependencies: { '@deepseek-ai/cordis': '*', zod: '*' } }),
    'node_modules/@deepseek-ai/dsh-tools/package.json': pkg('@deepseek-ai/dsh-tools', '0.4.0'),
    'node_modules/@x/dsh-plugin-b/package.json': pkg('@x/dsh-plugin-b', '1.0.0'),
    'node_modules/lib/package.json': pkg('lib', '1.0.0', { peerDependencies: { react: '*' } }),
    'node_modules/zod/package.json': pkg('zod', '4.0.0'),
  })
  const c = closureOf(t.nm(P), t.web, new Set(['@x/dsh-plugin-b']))
  assert.deepEqual(c.copies.map((x) => x.name), ['lib'])
  assert.deepEqual(c.peers.sort(), ['react', 'zod'])
  assert.deepEqual(c.requires, ['@x/dsh-plugin-b'])
  assert.equal(c.missing.length, 1); assert.match(c.missing[0], /^gone/)
  t.done()
})

test('找模块最远只到 profile 目录，不会跑到外面', () => {
  const t = tree({ ['node_modules/' + P + '/package.json']: pkg(P, '1.0.0') })
  mkdirSync(join(t.web, '..', 'node_modules-outside-probe'), { recursive: true })
  assert.equal(resolveFrom(t.nm(P), 'definitely-not-installed-anywhere', t.web), null)
  rmSync(join(t.web, '..', 'node_modules-outside-probe'), { recursive: true, force: true })
  t.done()
})

test('bundles 的位置按生成那边的顺序', () => {
  const order = ['base', 'ot', 'ops', 'tasks', 'entry']
  assert.deepEqual(insertBundle(['base', 'ot', 'entry'], 'ops', order), ['base', 'ot', 'ops', 'entry'])       // 排在它前面的最后一个之后
  assert.deepEqual(insertBundle(['entry'], 'ot', order), ['ot', 'entry'])                                      // 前面的都没有：排在后面的第一个之前
  assert.deepEqual(insertBundle(['base', 'other'], 'entry', order), ['base', 'entry', 'other'])
  assert.deepEqual(insertBundle(['zzz'], 'ops', order), ['zzz', 'ops'])                                        // 都对不上：放最后
  assert.deepEqual(insertBundle(['base', 'ops'], 'ops', order), ['base', 'ops'])                               // 已经有：不动
  assert.deepEqual(insertBundle(['a'], 'new', []), ['a', 'new'])
})

test('配置层里引用的别的包', () => {
  const text = [
    '- insert:', "    - id: x", "      name: '@x/dsh-plugin-a'", '    - id: y', '      name: "@x/dsh-plugin-b/plugins/tool.mjs"   # 注释',
    "    - name: '@deepseek-ai/dsh-agent-preset'", '    - name: cordis:include', '    - name: 显示 名称', '    - name: plain', '    - name: bare-pkg/sub.js',
  ].join('\n')
  assert.deepEqual(patchRefs(text).sort(), ['@x/dsh-plugin-a', '@x/dsh-plugin-b', 'bare-pkg'])
})

test('两级权限：没配管理员名单时所有人都是管理员', () => {
  for (const admins of [undefined, []]) for (const who of ['甲', null]) assert.equal(isAdminAccount(who, admins), true)
})
test('两级权限：配了名单只认名单里的账号，认不出账号的不算', () => {
  assert.equal(isAdminAccount('admin', ['admin', '乙']), true)
  assert.equal(isAdminAccount('乙', ['admin', '乙']), true)
  assert.equal(isAdminAccount('甲', ['admin']), false)
  assert.equal(isAdminAccount('Admin', ['admin']), false)
  assert.equal(isAdminAccount(null, ['admin']), false)
  assert.equal(isAdminAccount('', ['admin']), false)
})
test('两级权限：默认只有管理员能打包的是 @dsh-serve/ 下的插件，前缀可以换', () => {
  assert.equal(adminOnlyName('@dsh-serve/dsh-plugin-client-api'), true)
  assert.equal(adminOnlyName('@dsh-serve/dsh-plugin-plugin-pack'), true)
  assert.equal(adminOnlyName('@acme/dsh-plugin-biz'), false)
  assert.equal(adminOnlyName('dsh-serve-lookalike'), false)
  assert.equal(adminOnlyName('@dsh-serve-x/a'), false)
  assert.equal(adminOnlyName('@acme/dsh-plugin-biz', ['@acme/']), true)
  assert.equal(adminOnlyName('@dsh-serve/dsh-plugin-client-api', []), false)
})
test('两级权限：名单外的账号能装的只有按插件的包、且里面全是业务插件', () => {
  const m = (names, format = 2) => ({ format, plugins: names.map((name) => ({ name, version: '1.0.0' })) })
  assert.equal(openManifest(m(['@acme/dsh-plugin-biz'])), true)
  assert.equal(openManifest(m(['@acme/dsh-plugin-biz', '@acme/b'])), true)
  assert.equal(openManifest(m(['@acme/dsh-plugin-biz', '@dsh-serve/dsh-plugin-client-api'])), false)
  assert.equal(openManifest(m(['@acme/dsh-plugin-biz'], 1)), false, '全部插件的包不算')
  assert.equal(openManifest(m([])), false)
  assert.equal(openManifest({ format: 2, plugins: [{}] }), false)
  assert.equal(openManifest({ format: 2 }), false)
  assert.equal(openManifest(null), false)
  assert.equal(openManifest(undefined), false)
  assert.equal(openManifest(m(['@acme/dsh-plugin-biz']), ['@acme/']), false, '前缀可以换')
})
test('占用：没动作超过时限就让出；有装到一半的不看时间；记录坏了当没人占', () => {
  const now = Date.parse('2026-01-01T00:10:00Z'), lock = { by: '甲', at: '2026-01-01T00:00:00Z', touched: '2026-01-01T00:05:00Z' }
  assert.equal(lockHolder(lock, { now, idleMs: 600_000 }), lock)
  assert.equal(lockHolder(lock, { now, idleMs: 300_000 }), null, '正好到时限就让出')
  assert.equal(lockHolder(lock, { now, idleMs: 60_000 }), null)
  assert.equal(lockHolder(lock, { now, idleMs: 60_000, active: true }), lock)
  assert.equal(lockHolder(null, { now }), null)
  assert.equal(lockHolder(undefined, { now, active: true }), null)
  assert.equal(lockHolder({ by: '甲' }, { now }), null)
  assert.equal(lockHolder({ by: '甲', touched: 'x' }, { now }), null)
  assert.equal(lockHolder({ by: null, at: lock.at, touched: lock.touched }, { now }).by, null, '认不出账号的也能占')
})

// 回归：0.1.0～0.3.0 这个头叫 x-dsh-serve-plugin-pack，登录代理会删掉客户端带来的 x-dsh-serve-*，经代理打开页面时写操作全部 403
test('写操作的请求头不以 x-dsh-serve- 开头（否则被登录代理删掉），页面发的和接口认的是同一个', async () => {
  const { WRITE_HEADER } = await import('../lib/index.js')
  const { readFileSync } = await import('node:fs')
  assert.equal(WRITE_HEADER.startsWith('x-dsh-serve-'), false)
  const page = readFileSync(new URL('../lib/page.html', import.meta.url), 'utf8')
  assert.ok(page.includes("const HEAD = { '" + WRITE_HEADER + "': '1' }"))
  assert.equal(/x-dsh-serve-/i.test(page), false)
  const proxy = readFileSync(new URL('../../../deploy/web-auth/proxy.mjs', import.meta.url), 'utf8')
  assert.ok(proxy.includes("k.startsWith('x-dsh-serve-')"), '登录代理删头的规则变了，重新核对这个头会不会被删')
})
