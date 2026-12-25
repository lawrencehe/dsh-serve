#!/usr/bin/env node
// 仓库统一检查：插件规范 + 打包内容 + 单元测试（含用户路由组件 router/）。每次提交前跑，CI 也跑同一个脚本。
//   node scripts/check.mjs                 全部检查
//   node scripts/check.mjs --skip-python   不跑 Python 测试（本机没装 requirements 时）
// 环境变量 PYTHON 指定跑 Python 测试的解释器（默认 python3）。
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'

const root = new URL('..', import.meta.url).pathname
const args = new Set(process.argv.slice(2))
const errors = []
const fail = (where, message) => errors.push(where + ': ' + message)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

const rootPkg = readJson(join(root, 'package.json'))
const dshVersion = rootPkg.dshServe?.dshVersion
const installOrder = rootPkg.dshServe?.installOrder ?? []
if (!semver.valid(dshVersion)) fail('package.json', 'dshServe.dshVersion 不是合法版本号：' + dshVersion)

// 包名前缀、入口插件都从 package.json 的 dshServe 读，业务仓库可以直接复用本脚本
const NAME_PREFIX = rootPkg.dshServe?.namePrefix ?? '@dsh-serve/dsh-plugin-'
const pluginsDir = join(root, 'plugins')
const dirs = readdirSync(pluginsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
const byName = new Map()   // 包名 -> { dir, pkg, packed: Set<文件> }

// 1. 每个插件的 package.json 规范
for (const dir of dirs) {
  const base = join(pluginsDir, dir)
  const where = 'plugins/' + dir + '/package.json'
  if (!existsSync(join(base, 'package.json'))) { fail('plugins/' + dir, '缺 package.json'); continue }
  const pkg = readJson(join(base, 'package.json'))
  if (pkg.name !== NAME_PREFIX + dir) fail(where, 'name 应为 ' + NAME_PREFIX + dir + '（目录名即包名后缀），现为 ' + pkg.name)
  if (!semver.valid(pkg.version)) fail(where, 'version 不合法：' + pkg.version)
  if (pkg.private !== true) fail(where, '必须 "private": true，防止误发到公共 npm')
  const range = pkg.engines?.dsh
  if (!range) fail(where, '缺 engines.dsh')
  else if (!semver.validRange(range)) fail(where, 'engines.dsh 不是合法范围：' + range)
  else if (dshVersion && !semver.satisfies(dshVersion, range, { includePrerelease: true })) {
    fail(where, 'engines.dsh "' + range + '" 不包含目标 dsh ' + dshVersion + '，dsh 会拒绝安装')
  }
  if (!pkg.engines?.node) fail(where, '缺 engines.node')
  for (const field of ['peerDependencies', 'devDependencies']) {
    for (const [dep, version] of Object.entries(pkg[field] ?? {})) {
      if (dep.startsWith('@deepseek-ai/dsh') && version !== dshVersion) {
        fail(where, field + '.' + dep + ' 应与目标 dsh 一致（' + dshVersion + '），现为 ' + version)
      }
    }
  }
  for (const dep of Object.keys(pkg.peerDependencies ?? {})) {
    if (dep.startsWith('@deepseek-ai/') && pkg.devDependencies?.[dep] !== pkg.peerDependencies[dep]) {
      fail(where, dep + ' 写进 peerDependencies 的同时也要以同一版本写进 devDependencies')
    }
  }
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    if (dep.startsWith('@deepseek-ai/')) fail(where, dep + ' 不能放 dependencies，dsh 自己的包只能是 peer（运行时用宿主那一份）')
  }
  const patch = pkg.dsh?.bundle?.patch
  if (!patch) fail(where, '缺 dsh.bundle.patch，dsh 不会把它当组合包')
  else if (!existsSync(join(base, patch))) fail(where, 'dsh.bundle.patch 指向的文件不存在：' + patch)

  // 2. 打包内容：dsh 从 git 安装时拿到的就是 npm pack 的内容
  let packed = new Set()
  try {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    packed = new Set(JSON.parse(out)[0].files.map((f) => f.path))
  } catch (error) { fail(where, 'npm pack --dry-run 失败：' + (error.stderr || error.message)) }
  const mustPack = new Set()
  if (patch) mustPack.add(patch.replace(/^\.\//, ''))
  for (const target of Object.values(pkg.exports ?? {})) {
    const file = typeof target === 'string' ? target : target?.default
    if (typeof file !== 'string') continue
    if (!existsSync(join(base, file))) fail(where, 'exports 指向的文件不存在：' + file)
    mustPack.add(file.replace(/^\.\//, ''))
  }
  for (const file of mustPack) if (packed.size && !packed.has(file)) fail(where, file + ' 没打进包里（检查 files 字段）')
  for (const file of packed) if (/(^|\/)(\.env|local\.json)|\.pem$|\.key$/.test(file)) fail(where, '包里不能有本地配置或密钥文件：' + file)
  byName.set(pkg.name, { dir, pkg, packed })
}

// 3. 配置层里引用的插件模块：必须是本仓库的包、已导出、已打包；并据此推出安装顺序约束
const before = new Map(dirs.map((d) => [d, new Set()]))   // dir -> 必须先装的 dir
for (const { dir, pkg } of byName.values()) {
  const patch = pkg.dsh?.bundle?.patch
  if (!patch || !existsSync(join(pluginsDir, dir, patch))) continue
  const where = 'plugins/' + dir + '/' + patch.replace(/^\.\//, '')
  const text = readFileSync(join(pluginsDir, dir, patch), 'utf8')
  for (const match of text.matchAll(/^\s*-?\s*name:\s*(.+?)\s*(?:#.*)?$/gm)) {
    const spec = match[1].replace(/^(['"])(.*)\1$/, '$2')
    // 只看插件模块引用（作用域包，或「包名/子路径」）；预设的显示名等普通字段跳过
    if (/\s/.test(spec) || !(spec.startsWith('@') || spec.includes('/'))) continue
    if (spec.startsWith('@deepseek-ai/') || spec.startsWith('cordis:')) continue
    const scoped = /^(@[^/]+\/[^/]+)(?:\/(.+))?$/.exec(spec)
    const bare = /^([^@/][^/]*)(?:\/(.+))?$/.exec(spec)
    const [, pkgName, sub] = scoped ?? bare ?? []
    const target = byName.get(pkgName)
    if (!target) {
      fail(where, '引用了 "' + spec + '"，但本仓库没有包 ' + pkgName + (scoped ? '' : '（是不是改名后漏改的旧包名？）'))
      continue
    }
    if (sub) {
      if (!Object.hasOwn(target.pkg.exports ?? {}, './' + sub)) fail(where, '"' + spec + '"：' + pkgName + ' 的 exports 里没有 ./' + sub)
      else if (target.packed.size && !target.packed.has(sub)) fail(where, '"' + spec + '"：' + sub + ' 没打进 ' + pkgName + ' 的包')
    }
    if (target.dir !== dir) before.get(dir).add(target.dir)
  }
}

// 4. 安装顺序：覆盖全部插件，被引用的插件排在前面
const position = new Map(installOrder.map((d, i) => [d, i]))
for (const dir of dirs) if (!position.has(dir)) fail('package.json', 'dshServe.installOrder 缺少插件 ' + dir)
for (const dir of installOrder) if (!dirs.includes(dir)) fail('package.json', 'dshServe.installOrder 里的 ' + dir + ' 在 plugins/ 下不存在')
for (const [dir, deps] of before) {
  for (const dep of deps) {
    if (position.has(dir) && position.has(dep) && position.get(dep) > position.get(dir)) {
      fail('package.json', 'dshServe.installOrder：' + dir + ' 引用了 ' + dep + '，' + dep + ' 必须排在前面')
    }
  }
}

// 5. 只有入口插件能声明 Agent（preset），其他插件不得自成 agent，避免用户面对割裂的多个 agent
// 平台仓库没有入口（entry 为 null）：这时任何插件都不能声明 preset
const entry = rootPkg.dshServe?.entry ?? null
if (entry !== null && !dirs.includes(entry)) fail('package.json', 'dshServe.entry 指向的入口插件不存在：' + entry)
for (const { dir, pkg } of byName.values()) {
  const patch = pkg.dsh?.bundle?.patch
  if (dir === entry || !patch || !existsSync(join(pluginsDir, dir, patch))) continue
  if (readFileSync(join(pluginsDir, dir, patch), 'utf8').includes('@deepseek-ai/dsh-agent-preset')) {
    fail('plugins/' + dir + '/' + patch.replace(/^\.\//, ''), (entry === null ? '本仓库没有入口插件（dshServe.entry 为 null），任何插件都不能声明 Agent preset' : '只有入口插件 ' + entry + ' 能声明 Agent preset；能力插件请由入口挂载，或在顶层注册成公共能力'))
  }
}

// 6. 单元测试：插件自带 check 脚本的（TypeScript 插件：类型检查 + 测试 + 构建 + lib/ 一致性）跑它，否则按 tests/ 自动发现
const run = (label, cmd, cmdArgs, cwd) => {
  const result = spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit' })
  if (result.status !== 0) fail(label, '失败（' + [cmd, ...cmdArgs].join(' ') + '，退出码 ' + (result.error?.code ?? result.status) + '）')
  return result.status === 0
}
for (const dir of dirs) {
  const base = join(pluginsDir, dir)
  const { pkg } = byName.get(NAME_PREFIX + dir) ?? {}
  if (pkg?.scripts?.check) {
    if (!existsSync(join(base, 'node_modules')) && existsSync(join(base, 'package-lock.json'))) {
      if (!run('plugins/' + dir, 'npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], base)) continue
    }
    run('plugins/' + dir, 'npm', ['run', 'check'], base)
    continue
  }
  const testDir = join(base, 'tests')
  if (!existsSync(testDir)) continue
  const files = readdirSync(testDir)
  const nodeTests = files.filter((f) => /\.test\.(mjs|js|ts)$/.test(f)).map((f) => join('tests', f))
  if (nodeTests.length) run('plugins/' + dir, process.execPath, ['--test', ...nodeTests], base)
  if (files.some((f) => /^test_.*\.py$/.test(f))) {
    if (args.has('--skip-python')) console.warn('跳过 plugins/' + dir + ' 的 Python 测试（--skip-python）')
    else run('plugins/' + dir, process.env.PYTHON || 'python3', ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], base)
  }
}

// 7. 用户路由组件（router/，独立服务，不是插件）：类型检查 + 单元测试 + 构建 + lib/ 一致性
const routerDir = join(root, 'router')
if (existsSync(join(routerDir, 'package.json'))) {
  if (!existsSync(join(routerDir, 'node_modules'))) run('router', 'npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], routerDir)
  run('router', 'npm', ['run', 'check'], routerDir)
}

// 8. 经营数据统计服务（usage/，独立服务）：同上
const usageDir = join(root, 'usage')
if (existsSync(join(usageDir, 'package.json'))) {
  if (!existsSync(join(usageDir, 'node_modules'))) run('usage', 'npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], usageDir)
  run('usage', 'npm', ['run', 'check'], usageDir)
}

if (errors.length) {
  console.error('\n检查未通过（' + errors.length + ' 项）：')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}
console.log('\n检查通过：' + dirs.length + ' 个插件（' + dirs.join('、') + '）' + (existsSync(join(routerDir, 'package.json')) ? '和路由组件' : '') + (existsSync(join(usageDir, 'package.json')) ? '、经营数据统计服务' : '') + '，目标 dsh ' + dshVersion + '，安装顺序 ' + installOrder.join(' → '))
