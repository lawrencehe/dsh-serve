#!/usr/bin/env node
/**
 * 插件离线包：启动 dsh 之前把目录换好。由容器入口脚本在 exec dsh 之前调用（deploy/entrypoint.sh），也被插件本身引用。
 *
 * 为什么放在启动前：dsh 起来以后插件代码已经从 node_modules 读进内存，运行中换目录既不生效、也没法在 dsh 起不来时退回。
 * 这里只做三件事，都是同一个文件系统里的改名，不解包、不联网：
 *   1. 上次换到一半（进程被杀）：接着换完。
 *   2. 上次换上的包没有被确认（dsh 没正常起来就又重启了）：换回上一份。
 *   3. 有等着生效的安装或退回：换上。
 * 每个被管的目录（profile 目录、local-plugins）下有一个 .plugin-pack/：staged 待装的、prev 上一份、in / out 是换的过程中用的。
 * 状态记在 profile 目录的 .plugin-pack/state.json。站点自己的配置（KEEP 里列的）不动。
 *
 *   node apply.mjs            DSH_HOME 取环境变量（默认 /data/dsh），profile 取 DSH_SERVE_PLUGIN_PACK_PROFILE（默认 web）
 * 出错只打印、退出码仍是 0：不能因为它让 dsh 起不来；没换完的下次启动接着换。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DOT = '.plugin-pack'
/** 换目录时不动的：站点配置、插件管理器的日志、本功能自己的目录 */
export const KEEP = { web: ['cordis.patch.yml', '.plugin-manager', DOT], 'local-plugins': [DOT] }

export const rootsOf = (dshHome, profile = 'web') => [
  { key: 'web', dir: join(dshHome, 'profiles', profile) },
  { key: 'local-plugins', dir: join(dshHome, 'local-plugins') },
]
export const stateFileOf = (dshHome, profile = 'web') => join(dshHome, 'profiles', profile, DOT, 'state.json')

export function readState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (e) { if (e?.code === 'ENOENT') return {}; throw e }
}
export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(state, null, 1), { mode: 0o640 })
  renameSync(file + '.tmp', file)
}

const sub = (root, name) => join(root.dir, DOT, name)
/** 一份包的记录（state.staged / current / previous）缩成结果里要带的几样：包名、哪种包、哪些插件什么版本 */
export function packBrief(rec) {
  if (!rec?.manifest) return { pack: rec?.name ?? null }
  const plugins = (rec.manifest.plugins ?? []).map((p) => p.name + '@' + p.version)
  return { pack: rec.name ?? null, kind: rec.kind ?? 'full', plugins: rec.kind === 'plugins' ? plugins : null, pluginCount: plugins.length }
}

/**
 * 把 source（staged 或 prev）换成现行内容，原来的现行内容变成 prev。分四步，每步做完记一次状态，任何一步被打断都能接着做：
 *   0 source → in    1 现行 → out    2 in → 现行    3 out → prev
 * fault(label) 只给测试用：在指定位置抛错，模拟进程被杀。
 */
export function swap(roots, state, save, fault = () => {}) {
  const sw = state.swap
  if (sw.phase === 0) {
    for (const r of roots) {
      if (!existsSync(r.dir)) continue
      mkdirSync(join(r.dir, DOT), { recursive: true })
      if (existsSync(sub(r, 'in'))) continue
      if (existsSync(sub(r, sw.source))) renameSync(sub(r, sw.source), sub(r, 'in'))
      else mkdirSync(sub(r, 'in'))                      // 包里没有这个目录的内容：换完以后它是空的
      fault('0:' + r.key)
    }
    sw.phase = 1; save()
  }
  if (sw.phase === 1) {
    for (const r of roots) {
      if (!existsSync(r.dir)) continue
      mkdirSync(sub(r, 'out'), { recursive: true })
      for (const name of readdirSync(r.dir)) {
        if (KEEP[r.key].includes(name)) continue
        renameSync(join(r.dir, name), join(sub(r, 'out'), name))
        fault('1:' + r.key + ':' + name)
      }
    }
    sw.phase = 2; save()
  }
  if (sw.phase === 2) {
    for (const r of roots) {
      if (!existsSync(sub(r, 'in'))) continue
      for (const name of readdirSync(sub(r, 'in'))) {
        if (KEEP[r.key].includes(name)) { rmSync(join(sub(r, 'in'), name), { recursive: true, force: true }); continue }
        renameSync(join(sub(r, 'in'), name), join(r.dir, name))
        fault('2:' + r.key + ':' + name)
      }
    }
    sw.phase = 3; save()
  }
  if (sw.phase === 3) {
    for (const r of roots) {
      if (!existsSync(r.dir)) continue
      rmSync(sub(r, 'in'), { recursive: true, force: true })
      if (existsSync(sub(r, 'out'))) {                  // 已经改过名的（上次做到一半）不能再删 prev
        rmSync(sub(r, 'prev'), { recursive: true, force: true })
        renameSync(sub(r, 'out'), sub(r, 'prev'))
      }
      fault('3:' + r.key)
    }
  }
}

function finish(roots, state, now) {
  const sw = state.swap
  delete state.swap
  if (sw.purpose === 'install') {
    state.previous = state.current ?? null
    state.current = state.staged ?? null
    state.staged = null
    state.pending = null
    state.trial = { action: 'install', at: now, by: sw.by ?? null }
    return '已换上新的插件包，等 dsh 起来后确认'
  }
  if (sw.purpose === 'rollback') {
    [state.current, state.previous] = [state.previous ?? null, state.current ?? null]
    state.pending = null
    state.trial = null
    state.last = { action: 'rollback', ok: true, at: now, by: sw.by ?? null, ...packBrief(state.previous), message: '已退回上一份' }   // pack：被退掉的那一份
    return '已退回上一份'
  }
  // auto-rollback：换回来以后，刚才那份（现在在 prev 里）是坏的，删掉，免得被「退回上一份」再装上
  const failedPack = state.current ?? null
  state.current = state.previous ?? null
  state.previous = null
  for (const r of roots) rmSync(sub(r, 'prev'), { recursive: true, force: true })
  state.last = { action: state.trial?.action ?? 'install', ok: false, rolledBack: true, at: now, by: state.trial?.by ?? null, ...packBrief(failedPack),
    message: '换上以后 dsh 没有正常启动（没等到确认就又重启了），已自动退回上一份' }
  state.trial = null
  state.pending = null
  return '上次换上的包没有被确认，已自动退回上一份'
}

/** 启动前调用一次。返回做了什么（一句话），什么都不用做时返回 null。 */
export function applyOnStart(dshHome, profile = 'web', { now = new Date().toISOString(), fault } = {}) {
  const roots = rootsOf(dshHome, profile)
  const file = stateFileOf(dshHome, profile)
  if (!existsSync(file)) return null
  const state = readState(file)
  const save = () => writeState(file, state)
  const has = (name) => existsSync(sub(roots[0], name))
  if (!state.swap) {
    if (state.trial) {
      if (!has('prev')) {
        state.last = { action: state.trial.action, ok: false, at: now, by: state.trial.by ?? null, message: '换上以后 dsh 没有正常启动，但上一份已经不在了，没法自动退回' }
        state.trial = null; save()
        return '上次换上的包没有被确认，但没有上一份可退'
      }
      state.swap = { source: 'prev', phase: 0, purpose: 'auto-rollback' }
    } else if (state.pending?.action === 'install') {
      if (!has('staged') || !state.staged) {
        state.last = { action: 'install', ok: false, at: now, by: state.pending.by ?? null, message: '找不到已上传的包，没有安装' }
        state.pending = null; save()
        return '有等着安装的包，但暂存目录不在了，没有安装'
      }
      state.swap = { source: 'staged', phase: 0, purpose: 'install', by: state.pending.by ?? null }
    } else if (state.pending?.action === 'rollback') {
      if (!has('prev')) {
        state.last = { action: 'rollback', ok: false, at: now, by: state.pending.by ?? null, message: '没有上一份可退' }
        state.pending = null; save()
        return '要退回，但没有上一份'
      }
      state.swap = { source: 'prev', phase: 0, purpose: 'rollback', by: state.pending.by ?? null }
    } else return null
    save()
  }
  swap(roots, state, save, fault)
  const what = finish(roots, state, now)
  save()
  return what
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const what = applyOnStart(process.env.DSH_HOME || '/data/dsh', process.env.DSH_SERVE_PLUGIN_PACK_PROFILE || 'web')
    if (what) console.log('plugin-pack: ' + what)
  } catch (e) {
    console.error('plugin-pack: 启动前换目录出错，下次启动接着做：' + (e?.stack ?? e))
  }
}
