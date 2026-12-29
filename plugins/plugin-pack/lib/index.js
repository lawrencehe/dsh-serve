/**
 * @dsh-serve/dsh-plugin-plugin-pack：插件离线包。说明见本目录 README.md 和仓库 docs/DSH-Serve.md。
 *
 * 解决的问题：目标环境不能联网时，在工作台网页上装不了插件（dsh 的插件管理器每装一个都要向 npm 源核对全部依赖）。
 * 做法：不在目标环境上装，而是把一个能联网的环境里**已经装好**的插件目录原样打包，拿到目标环境换上。
 *   - 生成：两种。全部插件——把 profile 目录（node_modules、package.json、锁文件）和 local-plugins 打成一个 tar.gz；
 *     按插件——只打勾选的插件，每个带着它自己用到的依赖（放在它自己的 node_modules 里，见 lib/partial.mjs）。都带一份清单，站点配置不进包。
 *     按插件的包装上时，在现有插件目录的副本上换掉这几个插件，再和整份的包走同一条路换上去。
 *   - 上传：分片收下，校验（校验值、清单、dsh 版本、路径），解到暂存目录。
 *   - 安装 / 退回：只记一个「等着生效」的标记，然后让 dsh 退出；容器重新拉起时由 lib/apply.mjs 在 dsh 启动前把目录换好。
 *   - 确认：换上以后本插件起来并等过 confirmDelayMs，才算装成；没等到就又重启的，apply.mjs 自动换回上一份。
 * 页面和接口挂在 route（默认 /plugin-pack）下，按 dsh 的默认规则要登录。写操作另要带请求头 x-plugin-pack: 1（别的网站的页面带不上）。
 * 两级权限（配置项 admins，防误操作用，不是安全边界）：配了管理员名单以后，名单外的账号看不到、也打包不了 adminOnly 前缀的插件
 * 同一时间只让一个人更新：谁先开始上传（或点退回）谁占用，装完确认、放弃或太久没动作（lockIdleMs）才让出，期间别的账号的上传、安装、放弃、退回都是 409。
 * （默认 @dsh-serve/），不能生成全部插件的包；上传、安装、退回只能对「只含业务插件的按插件的包」做（othersInstall: false 时都不能做）。没配名单时不分级。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { closeSync, cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { DOT, KEEP, packBrief, readState, rootsOf, stateFileOf, writeState } from './apply.mjs'
import { adminOnlyName, closureOf, DEFAULT_ADMIN_ONLY, insertBundle, isAdminAccount, lockHolder, openManifest, patchRefs } from './partial.mjs'

export const name = 'dsh-serve-plugin-pack'
const PAGE = new URL('./page.html', import.meta.url)
const SELF = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const FORMAT = 1            // 整份：包里是 web/ 和 local-plugins/，安装时整份替换
const FORMAT_PLUGINS = 2    // 按插件：包里是 plugins/<包名>/（带着它自己的依赖），安装时只换这几个，其余不动
// 名字不能以 x-dsh-serve- 开头：登录代理（deploy/web-auth/proxy.mjs）会把客户端带来的这类头全部删掉（防伪造信任头），页面发的就到不了这里
export const WRITE_HEADER = 'x-plugin-pack'
/** 每条操作记录同时作为 cordis 事件发出来，运维日志插件（ops-log）接了就记进运维日志；没人接就只在 plugin-pack.jsonl 里 */
export const AUDIT_EVENT = 'dsh-serve/plugin-pack'
const HEADER = WRITE_HEADER
const PACK_NAME = /^[A-Za-z0-9._-]{1,120}\.tar\.gz$/

/** 正在运行的 dsh 的版本：镜像里有 DSH_VERSION；没有就从可执行文件往上找 @deepseek-ai/dsh 的 package.json */
export function runningDshVersion(argv1 = process.argv[1], env = process.env) {
  if (env.DSH_VERSION) return env.DSH_VERSION
  try {
    let dir = dirname(realpathSync(argv1))
    for (let i = 0; i < 8; i += 1) {
      const f = join(dir, 'package.json')
      if (existsSync(f)) { const p = JSON.parse(readFileSync(f, 'utf8')); if (p.name === '@deepseek-ai/dsh') return p.version }
      const up = dirname(dir); if (up === dir) break; dir = up
    }
  } catch { /* 找不到就是未知 */ }
  return null
}

/** 去掉地址里的账号口令，取出 40 位提交号 */
export function describeSpec(spec) {
  const text = String(spec ?? '').replace(/\/\/[^/@\s]+@/, '//')
  return { spec: text, commit: /#([0-9a-f]{40})\b/.exec(text)?.[1] ?? null }
}

/** profile 目录里装着的插件：package.json 的 dependencies，加上各自 node_modules 里的版本 */
export function listPlugins(webDir) {
  let deps = {}
  try { deps = JSON.parse(readFileSync(join(webDir, 'package.json'), 'utf8')).dependencies ?? {} } catch { return [] }
  return Object.entries(deps).map(([pkg, spec]) => {
    let version = null
    try { version = JSON.parse(readFileSync(join(webDir, 'node_modules', pkg, 'package.json'), 'utf8')).version ?? null } catch { /* 没装上 */ }
    return { name: pkg, version, ...describeSpec(spec) }
  }).sort((a, b) => a.name.localeCompare(b.name))
}

/** 包里的路径只能在规定的几处（整份：web/、local-plugins/；按插件：plugins/），不能有 .. 和绝对路径 */
export function badEntry(path, format = FORMAT) {
  const p = String(path)
  if (p.startsWith('/') || p.split('/').includes('..')) return true
  if (p === 'manifest.json') return false
  const tops = format === FORMAT_PLUGINS ? ['plugins'] : ['web', 'local-plugins']
  return !tops.some((t) => p === t || p.startsWith(t + '/'))
}

/** 清单和当前环境对不对得上；返回不能装的原因，能装返回 null */
export function manifestProblem(manifest, here) {
  if (!manifest || ![FORMAT, FORMAT_PLUGINS].includes(manifest.format)) return '不是本功能生成的包，或这个版本的插件不认识它的格式（' + manifest?.format + '）'
  if (!here.dshVersion || !manifest.dshVersion) return '读不到 dsh 版本，不能确认包和这里是否一致'
  if (manifest.dshVersion !== here.dshVersion) return '包是在 dsh ' + manifest.dshVersion + ' 上生成的，这里是 ' + here.dshVersion + '，版本必须一致'
  if (manifest.platform !== here.platform || manifest.arch !== here.arch) return '包是 ' + manifest.platform + '/' + manifest.arch + ' 的，这里是 ' + here.platform + '/' + here.arch
  if (String(manifest.node).split('.')[0] !== String(here.node).split('.')[0]) return '包是在 Node ' + manifest.node + ' 上生成的，这里是 ' + here.node + '，大版本必须一致'
  if (!Array.isArray(manifest.plugins) || !manifest.plugins.length) return '包里没有插件'
  if (manifest.format === FORMAT_PLUGINS) return manifest.plugins.every((p) => /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(String(p.name)) && p.version) ? null : '清单里的插件名或版本不对'
  if (!manifest.plugins.some((p) => p.name === SELF.name && p.version)) return '包里没有装 ' + SELF.name + '：换上以后这个页面就没了，没法再安装或退回'
  return null
}

function run(cmd, args, { capture = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', capture ? 'pipe' : 'ignore', 'pipe'] })
    const out = [], err = []; let size = 0, overflow = false
    child.stdout?.on('data', (d) => { size += d.length; if (size > capture) { overflow = true; child.kill('SIGKILL') } else out.push(d) })
    child.stderr.on('data', (d) => { if (err.length < 50) err.push(d) })
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: String(e?.message ?? e), overflow }))
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString().slice(-2000), overflow }))
  })
}
const sha256Of = async (file) => { const h = createHash('sha256'); await pipeline(createReadStream(file), h); return h.digest('hex') }
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || '/data/dsh'
  const profile = config.profile || 'web'
  const route = String(config.route || '/plugin-pack').replace(/\/+$/, '')
  const workDir = config.dir || join(home, 'plugin-pack')
  const logFile = join(config.logDir || join(home, 'logs'), 'plugin-pack.jsonl')
  const installEnabled = config.install !== false
  const restartOnInstall = config.restart !== false
  const confirmDelayMs = Number(config.confirmDelayMs ?? 20_000)
  const chunkBytes = Number(config.chunkBytes ?? 512 * 1024)                 // 不超过常见反向代理默认的请求体上限（1 MiB）
  const maxChunkBytes = Math.max(chunkBytes, 8 * 1024 * 1024)
  const maxPackBytes = Number(config.maxPackBytes ?? 2 * 1024 ** 3)
  const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map(String).filter(Boolean)
  const admins = list(config.admins)                                          // 空：不分级，所有人都是管理员
  const adminOnly = config.adminOnly == null ? DEFAULT_ADMIN_ONLY : list(config.adminOnly)
  const lockIdleMs = Number(config.lockIdleMs ?? 600_000)                     // 占着更新的人多久没动作就让出
  const othersInstall = config.othersInstall !== false                        // 名单外的账号能不能上传、安装、退回只含业务插件的包
  const proxyKey = Buffer.from(process.env[config.proxyKeyEnv || 'DSH_SERVE_PROXY_KEY'] ?? '')
  const roots = rootsOf(home, profile), [web, local] = roots
  const stateFile = stateFileOf(home, profile)
  const here = { dshVersion: config.dshVersion || runningDshVersion(), node: process.version, platform: process.platform, arch: process.arch }
  const instance = process.env.DSH_SERVE_INSTANCE || hostname()
  const warn = (what, e) => console.error('plugin-pack: ' + what, e?.message ?? e)
  let disposed = false, busy = null            // busy：正在做的大动作（打包 / 校验），同一时间只做一个

  // 页面上「更新记录」用的：最近几次安装、退回的结果。启动时从操作记录文件的末尾读回来，之后每记一条跟着加
  const historyMax = Number(config.historyMax ?? 30)
  const history = []
  try {
    const size = statSync(logFile).size, want = Math.min(size, 512 * 1024), buf = Buffer.alloc(want)
    const fd = openSync(logFile, 'r'); try { readSync(fd, buf, 0, want, size - want) } finally { closeSync(fd) }
    for (const line of buf.toString().split('\n')) { if (!line.includes('"event":"result"')) continue; try { history.push(JSON.parse(line)) } catch { /* 截断的第一行 */ } }
    history.splice(0, Math.max(0, history.length - historyMax))
  } catch (e) { if (e?.code !== 'ENOENT') warn('history', e) }
  const audit = (event, who, detail = {}) => {
    const record = { ts: new Date().toISOString(), instance, event, by: who ?? null, ...detail }
    const line = JSON.stringify(record) + '\n'
    try { ctx.emit?.(AUDIT_EVENT, record) } catch (e) { warn('emit', e) }
    if (event === 'result') { history.push(record); if (history.length > historyMax) history.splice(0, history.length - historyMax) }
    mkdir(dirname(logFile), { recursive: true }).then(() => appendFile(logFile, line, { mode: 0o640 })).catch((e) => warn('audit', e))
  }
  const header = (req, k) => { const v = req.headers?.[k]; return Array.isArray(v) ? v[0] : v }
  /** 登录代理带过来的账号名；不是经登录代理进来的（比如启动 token）就是 null */
  function accountOf(req) {
    const key = header(req, 'x-dsh-serve-proxy-auth')
    if (typeof key !== 'string' || proxyKey.length < 32) return null
    const got = Buffer.from(key)
    if (got.length !== proxyKey.length || !timingSafeEqual(got, proxyKey)) return null
    const user = header(req, 'x-dsh-serve-user')
    try { return user ? decodeURIComponent(user) : null } catch { return user ?? null }
  }
  const state = () => { try { return readState(stateFile) } catch (e) { warn('read state', e); return {} } }
  const update = (fn) => { const s = state(); fn(s); writeState(stateFile, s); return s }
  const hasPrev = () => existsSync(join(web.dir, DOT, 'prev'))

  // ---------- 占用：同一时间只让一个人更新（上传到装完确认是一件事，中间不让别人插进来） ----------
  const lockOf = (s = state()) => lockHolder(s.lock, { idleMs: lockIdleMs, active: !!(s.pending || s.trial) })
  /** 占用或续上。who 认不出（不是经登录代理进来的）时都记成 null，互相分不开，等于不排队 */
  const takeLock = (who) => update((s) => { const now = new Date().toISOString(), l = lockOf(s); s.lock = l && l.by === who ? { ...l, touched: now } : { by: who, at: now, touched: now } })
  const dropLock = () => { if (state().lock) update((s) => { s.lock = null }) }
  // 启动时：没有装到一半的、也没有传好等着装的，上次留下的占用就不算了（比如退回已经做完、上传到一半 dsh 重启了）
  try { const s = state(); if (s.lock && !s.pending && !s.trial && !s.staged) dropLock() } catch (e) { warn('lock', e) }

  // ---------- 结果：每次安装或退回落一条 result（谁、哪个包、哪些插件、成没成、原因），只记一次 ----------
  // 换目录是在 dsh 启动前由 apply.mjs 做的，那时写不了操作记录；它把结果留在 state.last，这里在启动后补记
  function reportLast() {
    try {
      const s = state(), last = s.last
      if (!last?.at || s.reported === last.at) return
      update((st) => { st.reported = last.at })
      audit('result', last.by, { action: last.action, ok: !!last.ok, rolledBack: !!last.rolledBack, at: last.at, pack: last.pack ?? null, kind: last.kind ?? null, plugins: last.plugins ?? null, pluginCount: last.pluginCount ?? null, message: last.message })
    } catch (e) { warn('report', e) }
  }
  const reportTimer = setTimeout(() => { if (!disposed) reportLast() }, Number(config.reportDelayMs ?? 3000))   // 等一下：让运维日志插件先起来
  reportTimer.unref?.()

  // ---------- 确认：本插件起来并等过 confirmDelayMs，上次换上的包才算装成 ----------
  const confirmTimer = setTimeout(() => {
    if (disposed) return
    try {
      const s = state()
      if (!s.trial) return
      update((st) => { st.last = { action: st.trial.action, ok: true, at: new Date().toISOString(), by: st.trial.by ?? null, ...packBrief(st.current), message: '已装上并确认 dsh 正常启动' }; if (st.current) st.current = { ...st.current, installedBy: st.trial.by ?? null, installedAt: st.last.at }; st.trial = null; st.lock = null })
      audit('confirmed', s.trial.by, { pack: s.current?.name ?? null })
      reportLast()
    } catch (e) { warn('confirm', e) }
  }, confirmDelayMs)
  confirmTimer.unref?.()

  // ---------- 生成 ----------
  let exported = null                          // { id, status: building|ready|failed, name, file, size, sha256, manifest, error, by, at }
  const exportDir = join(workDir, 'export')
  async function build(job) {
    const tmp = join(exportDir, job.id + '.tmp'), part = join(exportDir, job.id + '.part')
    try {
      await mkdir(tmp, { recursive: true })
      const plugins = listPlugins(web.dir)
      const missing = plugins.filter((p) => !p.version).map((p) => p.name)
      if (missing.length) throw new Error('这些插件在 package.json 里有、但没有装上：' + missing.join('、') + '。先在工作台把它们装好或卸掉')
      let manifest, args
      if (job.plugins) {
        // 按插件：每个插件一个目录，它要用的依赖拷进它自己的 node_modules（lib/partial.mjs），不依赖目标环境共用的那一份
        const bundleOrder = JSON.parse(readFileSync(join(web.dir, 'package.json'), 'utf8')).dsh?.profile?.bundles ?? []
        const picked = []
        for (const name of job.plugins) {
          const from = join(web.dir, 'node_modules', name), to = join(tmp, 'plugins', name)
          const c = closureOf(from, web.dir, new Set(plugins.map((p) => p.name).filter((n) => n !== name)))
          if (c.missing.length) throw new Error(name + ' 的依赖没有装全：' + c.missing.join('、'))
          cpSync(from, to, { recursive: true, verbatimSymlinks: true })
          for (const x of c.copies) cpSync(x.from, join(to, x.dest), { recursive: true, verbatimSymlinks: true })
          picked.push({ ...plugins.find((p) => p.name === name), bundle: bundleOrder.includes(name), bundled: c.copies.map((x) => ({ name: x.name, version: x.version, dest: x.dest })), peers: c.peers, requires: c.requires })
        }
        manifest = { format: FORMAT_PLUGINS, createdAt: job.at, createdBy: job.by, instance, ...here, plugins: picked, bundleOrder }
        args = ['-czf', part, '-C', tmp, 'manifest.json', 'plugins']
      } else {
        const excluded = [...KEEP.web.map((n) => 'web/' + n), ...KEEP['local-plugins'].map((n) => 'local-plugins/' + n)]
        manifest = { format: FORMAT, createdAt: job.at, createdBy: job.by, instance, ...here, plugins, excluded }
        // 成员名固定是 web/ 和 local-plugins/；排除项按成员名从头匹配（GNU tar）
        args = ['-czf', part, '--anchored', ...excluded.map((e) => '--exclude=' + e), '-C', tmp, 'manifest.json', '-C', dirname(web.dir)]
        if (profile !== 'web') args.push('--transform=s,^' + profile.replace(/[.,\\]/g, '\\$&') + ',web,')
        args.push(profile)
        if (existsSync(local.dir)) args.push('-C', dirname(local.dir), 'local-plugins')
      }
      await writeFile(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 1))
      const r = await run('tar', args)
      if (r.code !== 0) throw new Error(r.code === 1 ? '打包时目录里的文件在变（是不是有人正在装插件？），请稍后重试。' + r.stderr.slice(-300) : 'tar 失败（' + r.code + '）：' + r.stderr.slice(-300))
      const sha256 = await sha256Of(part), size = (await stat(part)).size
      const fileName = (job.plugins ? 'dsh-plugins-' : 'dsh-plugin-pack-') + stamp(new Date(job.at)) + '-' + sha256.slice(0, 8) + '.tar.gz'
      for (const f of readdirSync(exportDir)) if (f.endsWith('.tar.gz')) rmSync(join(exportDir, f), { force: true })   // 只留最新的一个
      await rename(part, join(exportDir, fileName))
      Object.assign(job, { status: 'ready', name: fileName, file: join(exportDir, fileName), size, sha256, manifest })
      audit('export', job.by, { name: fileName, size, sha256, plugins: job.plugins ?? plugins.length })
    } catch (e) {
      Object.assign(job, { status: 'failed', error: String(e?.message ?? e) })
      audit('export-failed', job.by, { error: job.error })
      await rm(part, { force: true }).catch(() => {})
    } finally { await rm(tmp, { recursive: true, force: true }).catch(() => {}) }
  }

  // ---------- 上传 ----------
  const uploadDir = join(workDir, 'upload')
  const uploads = new Map()                    // id -> { name, size, file, by, at }
  function dropStaged() { for (const r of roots) { rmSync(join(r.dir, DOT, 'staged'), { recursive: true, force: true }); rmSync(join(r.dir, DOT, 'tmp'), { recursive: true, force: true }) } }
  const fingerprint = () => { try { return createHash('sha256').update(readFileSync(join(web.dir, 'package.json'))).digest('hex') } catch { return null } }
  const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
  const copyTree = (from, to, exclude) => run('sh', ['-c', 'tar -C "$1" --anchored ' + exclude.map((n) => "--exclude='./" + n + "'").join(' ') + ' -cf - . | tar -C "$2" -xf -', 'sh', from, to])
  /** gate(manifest)：这个账号不能装这个包时返回原因；在动暂存目录之前问，被拒的不影响先前通过的包 */
  async function verifyAndStage(up, gate) {
    const size = (await stat(up.file)).size
    if (size !== up.size) throw new Error('只收到 ' + size + ' 字节，应为 ' + up.size + '，请重新上传')
    const sha256 = await sha256Of(up.file)
    const want = /-([0-9a-f]{8})\.tar\.gz$/.exec(up.name)?.[1] ?? null
    if (want && !sha256.startsWith(want)) throw new Error('校验值对不上：文件名里是 ' + want + '，实际是 ' + sha256.slice(0, 8) + '。文件在传的过程中坏了，请重新下载再传')
    const listing = await run('tar', ['-tzf', up.file], { capture: 64 * 1024 * 1024 })
    if (listing.code !== 0 || listing.overflow) throw new Error('不是完整的 tar.gz：' + (listing.overflow ? '文件清单太长' : listing.stderr.slice(-200)))
    const names = listing.stdout.split('\n').filter(Boolean).map((n) => n.replace(/\/$/, ''))
    if (!names.includes('manifest.json')) throw new Error('包里缺 manifest.json，不是本功能生成的包')
    const text = await run('tar', ['-xzOf', up.file, 'manifest.json'], { capture: 4 * 1024 * 1024 })
    let manifest
    try { manifest = JSON.parse(text.stdout) } catch { throw new Error('包里的 manifest.json 读不出来') }
    const bad = names.find((n) => badEntry(n, manifest?.format === FORMAT_PLUGINS ? FORMAT_PLUGINS : FORMAT))
    if (bad !== undefined) throw new Error('包里有不该有的路径：' + bad.slice(0, 200))
    const problem = manifestProblem(manifest, here)
    if (problem) throw new Error(problem)
    const denied = gate?.(manifest)
    if (denied) throw Object.assign(new Error(denied), { denied: true })
    const more = manifest.format === FORMAT_PLUGINS ? await stagePlugins(up, manifest) : await stageFull(up, names)
    return { name: up.name, size, sha256, shaChecked: !!want, manifest, by: up.by, at: new Date().toISOString(), ...more }
  }
  /** 整份：解到暂存，安装时整份替换 */
  async function stageFull(up, names) {
    if (!names.includes('web/package.json')) throw new Error('包里缺 web/package.json，不是本功能生成的包')
    dropStaged()
    for (const r of roots) {
      const member = r.key === 'web' ? 'web' : 'local-plugins'
      if (!names.includes(member) && !names.some((n) => n.startsWith(member + '/'))) continue
      if (!existsSync(r.dir)) { if (r.key === 'web') throw new Error('profile 目录不存在：' + r.dir); continue }
      const tmp = join(r.dir, DOT, 'tmp')
      await mkdir(tmp, { recursive: true })
      // 解在同一个挂载点里，之后换目录只是改名；站点配置同名的文件不解出来
      const x = await run('tar', ['-xzf', up.file, '-C', tmp, '--no-same-owner', '--anchored', ...KEEP[r.key].map((n) => '--exclude=' + member + '/' + n), member])
      if (x.code !== 0) { dropStaged(); throw new Error('解包失败（' + x.code + '）：' + x.stderr.slice(-300)) }
      await rename(join(tmp, member), join(r.dir, DOT, 'staged'))
      await rm(tmp, { recursive: true, force: true })
    }
    const staged = listPlugins(join(web.dir, DOT, 'staged'))
    const lost = staged.filter((p) => !p.version).map((p) => p.name)
    if (lost.length) { dropStaged(); throw new Error('包里这些插件不完整：' + lost.join('、')) }
    return { kind: 'full' }
  }
  /**
   * 按插件：把现在的插件目录原样拷一份，在副本上换掉（或加上）包里的这几个插件，副本就是暂存。
   * 之后的安装、确认、退回和整份的完全一样（lib/apply.mjs），其余插件在副本里和现在一模一样。
   */
  async function stagePlugins(up, manifest) {
    dropStaged()
    const tmp = join(web.dir, DOT, 'tmp'), stagedWeb = join(tmp, 'web'), packDir = join(tmp, 'pack')
    const giveUp = (message) => { dropStaged(); return new Error(message) }
    await mkdir(stagedWeb, { recursive: true }); await mkdir(packDir, { recursive: true })
    const baseFingerprint = fingerprint()
    let r = await copyTree(web.dir, stagedWeb, KEEP.web)
    if (r.code !== 0) throw giveUp('复制现在的插件目录失败（' + r.code + '）：' + r.stderr.slice(-300))
    r = await run('tar', ['-xzf', up.file, '-C', packDir, '--no-same-owner', 'plugins'])
    if (r.code !== 0) throw giveUp('解包失败（' + r.code + '）：' + r.stderr.slice(-300))
    const profileFile = join(stagedWeb, 'package.json'), prof = readJsonFile(profileFile)
    if (!prof) throw giveUp('这里的 package.json 读不出来')
    prof.dependencies ??= {}; prof.dsh ??= {}; prof.dsh.profile ??= {}
    let bundles = Array.isArray(prof.dsh.profile.bundles) ? prof.dsh.profile.bundles : []
    for (const p of manifest.plugins) {
      const from = join(packDir, 'plugins', p.name), got = readJsonFile(join(from, 'package.json'))
      if (!got || got.name !== p.name || got.version !== p.version) throw giveUp('包里的 ' + p.name + ' 和清单对不上')
      const to = join(stagedWeb, 'node_modules', p.name)
      rmSync(to, { recursive: true, force: true }); mkdirSync(dirname(to), { recursive: true }); renameSync(from, to)
      prof.dependencies[p.name] = p.spec || ('plugin-pack:' + p.version)
      if (p.bundle) bundles = insertBundle(bundles, p.name, manifest.bundleOrder ?? [])
    }
    prof.dsh.profile.bundles = bundles
    writeFileSync(profileFile, JSON.stringify(prof, null, 2) + '\n')
    // 包里不带、要这里已经有的：依赖的别的插件、peer、配置层里引用的包
    const has = (n) => existsSync(join(stagedWeb, 'node_modules', n, 'package.json'))
    const problems = []
    for (const p of manifest.plugins) {
      for (const n of p.requires ?? []) if (!has(n)) problems.push(p.name + ' 要用插件 ' + n + '，这里没有装')
      for (const n of p.peers ?? []) if (!has(n)) problems.push(p.name + ' 要用 ' + n + '（应由环境提供），这里没有')
      const dir = join(stagedWeb, 'node_modules', p.name), patch = readJsonFile(join(dir, 'package.json'))?.dsh?.bundle?.patch
      let refs = []
      try { if (patch) refs = patchRefs(readFileSync(join(dir, patch), 'utf8')) } catch { /* 没有配置层 */ }
      for (const n of refs) if (n !== p.name && !has(n)) problems.push(p.name + ' 的配置引用了 ' + n + '，这里没有装')
    }
    if (problems.length) throw giveUp([...new Set(problems)].join('；'))
    const after = listPlugins(stagedWeb)
    await rm(packDir, { recursive: true, force: true })
    await rename(stagedWeb, join(web.dir, DOT, 'staged'))
    await rm(tmp, { recursive: true, force: true })
    if (existsSync(local.dir)) {                       // local-plugins 不变：也拷一份，换目录时两处一起换
      const lt = join(local.dir, DOT, 'tmp')
      await mkdir(lt, { recursive: true })
      r = await copyTree(local.dir, lt, KEEP['local-plugins'])
      if (r.code !== 0) throw giveUp('复制 local-plugins 失败（' + r.code + '）：' + r.stderr.slice(-300))
      await rename(lt, join(local.dir, DOT, 'staged'))
    }
    return { kind: 'plugins', after, baseFingerprint }
  }

  // ---------- 重启 ----------
  function restartSoon(why, who) {
    audit('restart', who, { why })
    if (!restartOnInstall) return false
    setTimeout(() => { try { process.kill(process.pid, 'SIGTERM') } catch (e) { warn('restart', e) } }, Number(config.restartDelayMs ?? 800)).unref?.()
    return true
  }

  // ---------- 接口 ----------
  const send = (res, status, body, type = 'application/json; charset=utf-8') => { const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)); res.writeHead(status, { 'content-type': type, 'content-length': buf.length, 'cache-control': 'no-store' }); res.end(buf) }
  const fail = (res, status, message, extra = {}) => send(res, status, { error: message, ...extra })
  async function readJson(req, limit = 64 * 1024) {
    const chunks = []; let size = 0
    for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('请求体太大'), { status: 413 }); chunks.push(c) }
    if (!size) return {}
    try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { throw Object.assign(new Error('请求体不是 JSON'), { status: 400 }) }
  }
  /** 这个包名单外的账号能不能看、能不能下：只有按插件生成、且不含管理员才能打包的插件的 */
  const openExport = (job) => !!job?.plugins && !job.plugins.some((n) => adminOnlyName(n, adminOnly))
  /** 已上传的包、现在装着的那一份（状态里的记录）是不是名单外的账号也能动的 */
  const openRecord = (rec) => openManifest(rec?.manifest, adminOnly)
  function status(who) {
    const s = state(), admin = isAdminAccount(who, admins), l = lockOf(s)
    const full = {
      instance, ...here, self: { name: SELF.name, version: SELF.version }, installEnabled, chunkBytes, maxPackBytes, busy,
      account: who, admin, adminsConfigured: admins.length > 0, installAllowed: admin || othersInstall,
      lock: l ? { by: l.by ?? null, at: l.at, touched: l.touched, mine: (l.by ?? null) === (who ?? null), idleMs: lockIdleMs } : null,
      plugins: listPlugins(web.dir),
      export: exported && { id: exported.id, status: exported.status, name: exported.name ?? null, size: exported.size ?? null, sha256: exported.sha256 ?? null, error: exported.error ?? null, by: exported.by, at: exported.at, plugins: exported.plugins ?? null },
      current: s.current ?? null, previous: hasPrev() ? (s.previous ?? { name: null }) : null,
      staged: s.staged ?? null, pending: s.pending ?? null, trial: s.trial ?? null, last: s.last ?? null,
      // 点退回会撤掉的那一次安装：现在装着的这一份是谁、什么时候装上的、有哪些插件（不一定是点退回的人自己装的）
      undo: hasPrev() && s.current ? { ...packBrief(s.current), by: s.current.installedBy ?? s.current.by ?? null, at: s.current.installedAt ?? null } : null,
      history: [...history].reverse(),
    }
    if (admin) return full
    // 名单外的账号：不列管理员才能打包的插件；别人生成的含这些插件的包不给看。
    // 已上传的包只在它只含业务插件时给看（它能装）；上一份只在现在装着的是这样的包时给看（它能退）。看不到但其实有的，用 stagedHidden / previousLocked 标出来
    const seeStaged = othersInstall && openRecord(s.staged), seePrev = othersInstall && openRecord(s.current)
    return { ...full, plugins: full.plugins.filter((p) => !adminOnlyName(p.name, adminOnly)), export: openExport(exported) ? full.export : null,
      staged: seeStaged ? full.staged : null, stagedHidden: !!s.staged && !seeStaged, previous: seePrev ? full.previous : null, previousLocked: !!full.previous && !seePrev, undo: seePrev ? full.undo : null }
  }
  async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname.slice(route.length).replace(/\/+$/, '') || '/', q = url.searchParams
      const who = accountOf(req), admin = isAdminAccount(who, admins)
      const deny = (what) => { audit('denied', who, { what }); return fail(res, 403, '只有管理员能' + what + '（当前账号：' + (who ?? '认不出') + '）') }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (path === '/') return send(res, 200, await readFile(PAGE, 'utf8'), 'text/html; charset=utf-8')
        if (path === '/api/status') return send(res, 200, status(who))
        if (path === '/api/export/download') {
          if (!admin && exported && q.get('id') === exported.id && !openExport(exported)) return deny('下载这个包')
          if (!exported || exported.status !== 'ready' || q.get('id') !== exported.id || !existsSync(exported.file)) return fail(res, 404, '没有这个包，请重新生成')
          res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': exported.size, 'content-disposition': 'attachment; filename="' + exported.name + '"', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          if (req.method === 'HEAD') return res.end()
          audit('download', who, { name: exported.name })
          return await pipeline(createReadStream(exported.file), res).catch(() => {})
        }
        return fail(res, 404, 'not found')
      }
      if (req.method !== 'POST') return fail(res, 405, 'method not allowed')
      if (header(req, HEADER) !== '1') return fail(res, 403, '写操作要带请求头 ' + HEADER + ': 1')

      if (path === '/api/export') {
        if (busy) return fail(res, 409, '正在' + busy + '，等它做完')
        const body = await readJson(req)
        const picked = Array.isArray(body.plugins) && body.plugins.length ? [...new Set(body.plugins.map(String))] : null
        if (picked) {
          const installed = new Set(listPlugins(web.dir).filter((p) => p.version).map((p) => p.name))
          const unknown = picked.filter((n) => !installed.has(n))
          if (unknown.length) return fail(res, 400, '这里没有装：' + unknown.join('、'))
        }
        if (!admin && !openExport({ plugins: picked })) return deny(picked ? '打包 ' + picked.filter((n) => adminOnlyName(n, adminOnly)).join('、') : '生成全部插件的包')
        const job = exported = { id: stamp() + '-' + randomBytes(3).toString('hex'), status: 'building', by: who, at: new Date().toISOString(), plugins: picked }
        busy = '生成离线包'
        build(job).finally(() => { busy = null })
        return send(res, 202, status(who))
      }
      if (!admin && !othersInstall) return deny(({ '/api/upload/start': '上传', '/api/upload/chunk': '上传', '/api/upload/finish': '上传', '/api/staged/discard': '放弃已上传的包', '/api/install': '安装', '/api/rollback': '退回' })[path] ?? '做这个操作')
      if (!installEnabled) return fail(res, 403, '这个环境没有开安装（配置项 install: false），只能生成离线包')

      // 名单外的账号不能顶掉、放弃、安装管理员已上传的包
      const sg0 = state().staged
      if (!admin && sg0 && !openRecord(sg0)) {
        const what = ({ '/api/upload/start': '替换已上传的包', '/api/upload/chunk': '替换已上传的包', '/api/upload/finish': '替换已上传的包', '/api/staged/discard': '放弃已上传的包', '/api/install': '安装这个包' })[path]
        if (what) return deny(what + '（它不是只含业务插件的包）')
      }
      // 同一时间只让一个人更新
      const held = lockOf(), mine = !held || (held.by ?? null) === (who ?? null)
      if (path === '/api/lock/release') {
        if (!held) return send(res, 200, status(who))
        if (!mine && !admin) return deny('让别人让出更新')
        if (busy || state().pending || state().trial) return fail(res, 409, '现在不能让出：有操作在进行')
        dropLock(); audit('lock-released', who, { holder: held.by ?? null })
        return send(res, 200, status(who))
      }
      if (!mine) {
        audit('lock-busy', who, { holder: held.by ?? null, what: path })
        return fail(res, 409, '账号 ' + (held.by ?? '（认不出）') + ' 正在更新插件（' + held.at + ' 开始）。同一时间只能一个人更新，等 TA 装完或放弃；' + Math.round(lockIdleMs / 60000) + ' 分钟没有动作会自动让出', { lock: { by: held.by ?? null, at: held.at } })
      }
      if (path === '/api/upload/start') {
        const body = await readJson(req), size = Number(body.size)
        if (!PACK_NAME.test(String(body.name ?? ''))) return fail(res, 400, '文件名要以 .tar.gz 结尾，只能有字母、数字、点、横线、下划线')
        if (!Number.isSafeInteger(size) || size <= 0 || size > maxPackBytes) return fail(res, 400, '文件大小不对或超过上限 ' + maxPackBytes + ' 字节')
        await mkdir(uploadDir, { recursive: true })
        for (const [id, u] of uploads) if (Date.now() - u.t > 3600_000) { uploads.delete(id); await rm(u.file, { force: true }) }
        for (const f of readdirSync(uploadDir)) if (![...uploads.values()].some((u) => u.file === join(uploadDir, f))) rmSync(join(uploadDir, f), { force: true })   // 上次进程留下的
        const id = randomBytes(12).toString('hex'), file = join(uploadDir, id + '.part')
        createWriteStream(file, { flags: 'w', mode: 0o640 }).end()
        uploads.set(id, { name: body.name, size, file, by: who, t: Date.now() })
        takeLock(who)
        return send(res, 200, { id, chunkBytes })
      }
      if (path === '/api/upload/chunk') {
        const up = uploads.get(q.get('id') ?? '')
        if (!up) return fail(res, 404, '没有这次上传（可能 dsh 重启过），请重新上传')
        const have = statSync(up.file).size
        if (Number(q.get('offset')) !== have) return fail(res, 409, '位置对不上', { size: have })
        const len = Number(header(req, 'content-length'))
        if (!(len > 0) || len > maxChunkBytes || have + len > up.size) return fail(res, 400, '这一片的大小不对')
        let got = 0
        const out = createWriteStream(up.file, { flags: 'a' })
        try {
          await pipeline(req, async function* (source) { for await (const c of source) { got += c.length; if (got > len) throw new Error('这一片比声明的长'); yield c } }, out)
        } catch (e) { return fail(res, 400, '这一片没收全：' + (e?.message ?? e), { size: statSync(up.file).size }) }
        if (Date.now() - up.t > 30_000) takeLock(who)                               // 传得久的：隔一阵续一次，别被当成没动作
        up.t = Date.now()
        return send(res, 200, { size: have + got })
      }
      if (path === '/api/upload/finish') {
        const id = q.get('id') ?? '', up = uploads.get(id)
        if (!up) return fail(res, 404, '没有这次上传（可能 dsh 重启过），请重新上传')
        if (busy) return fail(res, 409, '正在' + busy + '，等它做完')
        if (state().pending) return fail(res, 409, '已经有等着生效的操作，等 dsh 重启完')
        busy = '校验上传的包'
        takeLock(who)
        try {
          const staged = await verifyAndStage(up, admin ? null : (m) => openManifest(m, adminOnly) ? null
            : m.format === FORMAT_PLUGINS ? '上传含 ' + m.plugins.map((p) => String(p?.name)).filter((n) => adminOnlyName(n, adminOnly)).join('、') + ' 的包' : '上传全部插件的包')
          update((s) => { s.staged = staged })
          takeLock(who)
          audit('upload', who, { name: staged.name, size: staged.size, sha256: staged.sha256, from: staged.manifest.instance, plugins: staged.manifest.plugins.length })
          busy = null
          return send(res, 200, status(who))
        } catch (e) {
          if (!existsSync(join(web.dir, DOT, 'staged')) && state().staged) update((s) => { s.staged = null })   // 合并到一半才发现不行的，先前暂存的也已经清掉了
          if (!state().staged) dropLock()                                             // 没传成、也没有先前传好的：不占着
          if (e?.denied) return deny(e.message)
          audit('upload-rejected', who, { name: up.name, error: String(e?.message ?? e) })
          return fail(res, 422, String(e?.message ?? e))
        } finally { busy = null; uploads.delete(id); await rm(up.file, { force: true }).catch(() => {}) }
      }
      if (path === '/api/staged/discard') {
        if (busy || state().pending) return fail(res, 409, '现在不能放弃：有操作在进行')
        dropStaged(); update((s) => { s.staged = null; s.lock = null }); audit('discard', who)
        return send(res, 200, status(who))
      }
      if (path === '/api/install' || path === '/api/rollback') {
        const action = path.slice(5)
        if (busy) return fail(res, 409, '正在' + busy + '，等它做完')
        const s = state()
        if (s.pending) return fail(res, 409, '已经有等着生效的操作，等 dsh 重启完')
        if (action === 'install' && (!s.staged || !existsSync(join(web.dir, DOT, 'staged')))) return fail(res, 409, '还没有上传并通过校验的包')
        if (action === 'rollback' && !hasPrev()) return fail(res, 409, '没有上一份可退')
        // 名单外的账号：只能装只含业务插件的包；只能退掉这样的一次安装（现在装着的就是它），退别的会动到服务化插件
        if (!admin && action === 'install' && !openRecord(s.staged)) return deny('安装这个包（它不是只含业务插件的包）')
        if (!admin && action === 'rollback' && !openRecord(s.current)) return deny('退回（上一次装上的不是只含业务插件的包）')
        // 按插件的包是在「上传时的插件目录」的副本上合并的：之后这里又装过、卸过插件，照副本换上去会把那些改动冲掉
        if (action === 'install' && s.staged.kind === 'plugins' && s.staged.baseFingerprint !== fingerprint()) return fail(res, 409, '上传之后这里装着的插件有变化，请放弃这个包重新上传')
        takeLock(who)
        update((st) => { st.pending = { action, by: who, at: new Date().toISOString() } })
        audit(action, who, action === 'install' ? packBrief(s.staged) : { ...packBrief(s.current), to: s.previous?.name ?? null })
        const restarting = restartSoon(action, who)
        return send(res, 202, { ...status(who), restarting })
      }
      return fail(res, 404, 'not found')
    } catch (e) {
      warn('http', e)
      if (!res.headersSent) fail(res, e?.status ?? 500, String(e?.message ?? e))
    }
  }
  ctx.inject(['webServer'], (wctx) => {
    // auth 不写：默认 required，登录了才能用
    wctx.effect(() => wctx.webServer.register({ kind: 'prefix', path: route, handler }), 'plugin-pack: routes')
  })
  // 工作台「平台页面」入口（portal 插件）；没装它时这一段不执行
  ctx.inject(['dshServePages'], (pctx) => {
    pctx.effect(() => pctx.dshServePages.register({ path: route + '/', title: '插件离线包', group: 'release', order: 10, description: '把装好的插件打成包，在不能联网的环境上传、安装、退回' }), 'plugin-pack: portal entry')
  })
  ctx.effect(() => () => { disposed = true; clearTimeout(confirmTimer); clearTimeout(reportTimer) }, 'plugin-pack: timers')
}
