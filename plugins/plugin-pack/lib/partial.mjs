/**
 * 按插件生成离线包用到的纯函数：算一个插件要带走哪些依赖、装进目标环境时怎么登记。
 *
 * 依赖不合并进目标环境共用的 node_modules，而是放进插件自己的目录（<插件>/node_modules/）。
 * Node 找模块时先找自己目录下的，所以这个插件用它带来的版本，目标环境里别的插件继续用原来那一份：
 * 同一个包两边版本不同时两份都在、各用各的，不覆盖。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

/** dsh 自己的包由宿主提供，全进程只能有一份，不能跟着插件带走 */
export const hostProvided = (name) => name.startsWith('@deepseek-ai/')

/** 像 Node 那样从 fromDir 往上逐级找 node_modules/<dep>，最远找到 stopDir/node_modules */
export function resolveFrom(fromDir, dep, stopDir) {
  for (let d = fromDir; ;) {
    const c = join(d, 'node_modules', dep)
    if (existsSync(join(c, 'package.json'))) return c
    if (d === stopDir) return null
    const up = dirname(d); if (up === d) return null; d = up
  }
}
const readPkg = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { return null } }

/**
 * 一个插件要带走的依赖。
 *   copies    要拷进 <插件>/node_modules/ 的包：[{name, version, from}]。只列现在装在共用位置的；已经在插件自己目录里的本来就跟着走
 *   peers     插件（和它的依赖）声明的必需 peer，不带走，目标环境里要有；标了可选的不列
 *   requires  依赖里出现的别的插件（others 里的），不带走，目标环境里要有
 *   missing   该有而没装上的依赖
 */
export function closureOf(pluginDir, webDir, others = new Set()) {
  const copies = new Map(), peers = new Set(), requires = new Set(), missing = []      // copies：包里的位置 -> {name, version, from, dest}
  const roots = [{ dir: pluginDir, dest: '' }]                                          // 跟着包走的目录，和它在包里（相对插件目录）的位置
  const destOf = (p) => {
    const r = roots.filter((x) => p === x.dir || p.startsWith(x.dir + sep)).sort((a, b) => b.dir.length - a.dir.length)[0]
    if (!r) return null
    const rest = p.slice(r.dir.length + 1).split(sep).join('/')
    return [r.dest, rest].filter(Boolean).join('/')
  }
  const queue = [pluginDir], seen = new Set()
  while (queue.length) {
    const dir = queue.shift()
    if (seen.has(dir)) continue
    seen.add(dir)
    const pkg = readPkg(dir)
    if (!pkg) continue
    for (const n of Object.keys(pkg.peerDependencies ?? {})) if (!hostProvided(n) && !pkg.peerDependenciesMeta?.[n]?.optional) peers.add(n)
    const deps = [...Object.keys(pkg.dependencies ?? {}).map((n) => [n, true]), ...Object.keys(pkg.optionalDependencies ?? {}).map((n) => [n, false])]
    for (const [n, required] of deps) {
      if (hostProvided(n)) continue
      if (others.has(n)) { requires.add(n); continue }
      const found = resolveFrom(dir, n, webDir)
      if (!found) { if (required) missing.push(n + '（' + (pkg.name ?? dir) + ' 要用）'); continue }
      if (destOf(found) !== null) { queue.push(found); continue }                       // 已经跟着走了
      // 默认放在 <插件>/node_modules/<包>。这个位置已经被插件自带的另一份占了（版本不同）时，
      // 放到「要用它的那个包」自己的 node_modules 里，否则搬过去以后会找到插件自带的那一份
      let dest = 'node_modules/' + n
      if (existsSync(join(pluginDir, dest, 'package.json')) || (copies.has(dest) && copies.get(dest).from !== found)) dest = [destOf(dir), 'node_modules', n].filter(Boolean).join('/')
      if (!copies.has(dest)) { copies.set(dest, { name: n, version: readPkg(found)?.version ?? null, from: found, dest }); roots.push({ dir: found, dest }) }
      queue.push(found)
    }
  }
  for (const c of copies.values()) peers.delete(c.name)
  return { copies: [...copies.values()], peers: [...peers], requires: [...requires], missing }
}

/**
 * 把一个组合包名插进目标环境的 bundles 列表，位置按生成那边的顺序来（入口要排在它引用的业务插件后面）：
 * 排在「生成那边排它前面、且这边也有」的最后一个之后；没有就排在「生成那边排它后面、且这边也有」的第一个之前；都没有就放最后。
 */
export function insertBundle(target, name, sourceOrder) {
  if (target.includes(name)) return [...target]
  const at = sourceOrder.indexOf(name), out = [...target]
  if (at >= 0) {
    for (let i = at - 1; i >= 0; i -= 1) { const j = out.indexOf(sourceOrder[i]); if (j >= 0) { out.splice(j + 1, 0, name); return out } }
    for (let i = at + 1; i < sourceOrder.length; i += 1) { const j = out.indexOf(sourceOrder[i]); if (j >= 0) { out.splice(j, 0, name); return out } }
  }
  out.push(name)
  return out
}

/** 配置层（cordis.patch.yml）里引用的别的包：name: '@scope/pkg/子路径' 这类。dsh 自己的和 cordis: 开头的不算 */
export function patchRefs(text) {
  const out = new Set()
  for (const m of String(text).matchAll(/^\s*-?\s*name:\s*(.+?)\s*(?:#.*)?$/gm)) {
    const spec = m[1].replace(/^(['"])(.*)\1$/, '$2')
    if (/\s/.test(spec) || !(spec.startsWith('@') || spec.includes('/'))) continue
    if (spec.startsWith('@deepseek-ai/') || spec.startsWith('cordis:')) continue
    const pkg = (/^(@[^/]+\/[^/]+)/.exec(spec) ?? /^([^@/][^/]*)/.exec(spec))?.[1]
    if (pkg) out.add(pkg)
  }
  return [...out]
}

/** 只有管理员能看到、能打包的插件：包名以这些前缀开头的（默认是本仓库的服务化插件） */
export const DEFAULT_ADMIN_ONLY = ['@dsh-serve/']
export const adminOnlyName = (name, prefixes = DEFAULT_ADMIN_ONLY) => prefixes.some((p) => String(name).startsWith(p))
/** 这个账号是不是管理员。没配名单时不分级，所有人都是；配了以后只认名单里的账号，认不出账号的（不是经登录代理进来的）不算 */
/**
 * 「同一时间只让一个人更新」的占用现在归谁：没人占、或占的人太久没动作（又没有装到一半）就是 null。
 * lock 是 { by, at, touched }；active 表示有等着生效或等着确认的安装（这时不看时间，重启期间不能让出）。
 */
export const lockHolder = (lock, { now = Date.now(), idleMs = 600_000, active = false } = {}) => {
  if (!lock || typeof lock !== 'object') return null
  const touched = Date.parse(lock.touched)
  return active || (Number.isFinite(touched) && now - touched < idleMs) ? lock : null
}
/**
 * 名单外的账号能不能上传、安装、退回这个包（看清单）：只有按插件的包、且里面没有管理员才能打包的插件。
 * 全部插件的包必然带着服务化插件，不算。
 */
export const openManifest = (manifest, prefixes = DEFAULT_ADMIN_ONLY) => manifest?.format === 2 && Array.isArray(manifest.plugins) && manifest.plugins.length > 0 && manifest.plugins.every((p) => typeof p?.name === 'string' && !adminOnlyName(p.name, prefixes))
export const isAdminAccount = (account, admins) => !admins?.length || (account != null && admins.includes(account))
