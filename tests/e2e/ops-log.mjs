#!/usr/bin/env node
/**
 * ops-log 的目标域题目：出事之后查得到——启动时装了什么、谁发了什么请求、配置文件被改过什么，而且日志里没有密钥。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/ops-log.mjs [--keep]
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEnv, sleep, until } from './harness.mjs'

const API_KEY = 'LEAKCHECK-api-' + 'a1b2c3d4e5f6a7b8c9d0', PROXY_KEY = 'LEAKCHECK-proxy-' + '0123456789abcdef0123456789abcdef'
const env = await createEnv({
  name: 'ops-log', plugins: ['client-api', 'proxy-auth', 'ops-log'], env: { DSH_SERVE_CLIENT_API_KEY: API_KEY, DSH_SERVE_PROXY_KEY: PROXY_KEY },
  patch: (e) => "- id: dsh-serve-client-api\n  config: {dataDir: '" + join(e.dshHome, 'client-api') + "', cwd: '" + e.workspace + "', agentPreset: minimal}\n"
    + "- id: dsh-serve-ops-log\n  config: {dir: '" + join(e.work, 'logs') + "', retentionDays: 60, presetIntervalMs: 1000, packageScopes: ['@dsh-serve']}\n",
})
const { check, section } = env
const dir = join(env.work, 'logs')
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
const file = join(dir, 'ops-' + today + '.jsonl')
const raw = () => existsSync(file) ? readFileSync(file, 'utf8') : ''
const records = () => raw().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { bad: l } } })
const find = (f) => records().filter(f)
const wait = (f, label, ms = 15000) => until(() => find(f).at(-1), ms, label).catch(() => undefined)
const auth = { authorization: 'Bearer ' + API_KEY }
const ready = () => fetch(env.base + '/v1/parameters', { headers: auth }).then((r) => r.ok, () => false)

let failed
try {
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'ops-20200101.jsonl'), '{}\n')
  await env.start({}, { ready })

  section('1 文件和启动记录')
  const boot = await wait((r) => r.source === 'boot' && r.event === 'start', '启动记录')
  check('按 UTC+8 日期写一个文件，每行是一条带 ts / source / event 的 JSON', !!boot && records().every((r) => !r.bad && r.ts && r.source && r.event), file.split('/').pop())
  check('启动记录里有 dsh 版本和已装的插件版本', !!boot && JSON.stringify(boot).includes('@dsh-serve/dsh-plugin-client-api') && /\d+\.\d+\.\d+/.test(JSON.stringify(boot.dsh ?? boot.version ?? boot)), JSON.stringify(boot?.installed ?? {}).slice(0, 160))
  check('启动后记下各插件的状态', !!await wait((r) => r.source === 'boot' && r.event === 'plugins', '插件状态记录', 20000))
  check('记下了预设的可用情况', !!await wait((r) => r.source === 'preset', '预设记录', 20000), JSON.stringify(find((r) => r.source === 'preset')[0] ?? {}).slice(0, 140))

  section('2 请求记到人')
  await fetch(env.base + '/v1/parameters', { headers: auth })
  const bearer = await wait((r) => r.source === 'request' && String(r.path).startsWith('/v1/parameters') && r.auth === 'bearer', 'bearer 请求记录')
  check('带 key 的接口请求：记下路径、状态、耗时，身份是 bearer', !!bearer && bearer.status === 200 && typeof bearer.ms === 'number', JSON.stringify(bearer ?? {}).slice(0, 200))
  await env.rpc('settings/describe', { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': encodeURIComponent('张三') })
  const proxied = await wait((r) => r.source === 'request' && r.auth === 'proxy', '经代理的请求记录')
  check('经登录代理的请求：记下账号', proxied?.user === '张三' && String(proxied.path).includes('settings/describe'), JSON.stringify(proxied ?? {}).slice(0, 200))
  const n = find((r) => r.source === 'request').length
  await env.rpc('settings/describe', { 'x-dsh-serve-proxy-auth': 'wrong-' + PROXY_KEY.slice(6), 'x-dsh-serve-user': 'mallory' })
  await env.rpc('settings/describe', { 'x-dsh-serve-user': 'mallory' })
  await until(() => find((r) => r.source === 'request').length >= n + 2, 10000, '伪造请求的记录').catch(() => {})
  check('信任头不对或没带时，自报的账号不记', !find((r) => r.user === 'mallory').length && find((r) => r.source === 'request' && r.status === 401).length >= 2, JSON.stringify(find((r) => r.source === 'request').slice(-2).map((r) => [r.auth, r.status, r.user])))

  section('3 配置改动')
  const m = await env.rpc('settings/mutate', { 'x-dsh-serve-proxy-auth': PROXY_KEY, 'x-dsh-serve-user': 'alice' }, { ns: 'locale', ops: [{ op: 'set', path: ['preference'], value: 'en' }] })
  const cfg = await wait((r) => r.source === 'config' || (r.source === 'file' && r.why === 'watch'), '配置保存记录', 15000)
  check('网页上保存配置：有记录', m.status === 200 && !!cfg, m.status + ' ' + JSON.stringify(cfg ?? {}).slice(0, 200))

  section('4 日志里没有密钥')
  await sleep(500)
  check('接口 key 和代理 key 的值都不在日志文件里', !raw().includes(API_KEY) && !raw().includes(PROXY_KEY) && !raw().includes('LEAKCHECK'))

  section('5 保留期清理（插件在启动 60 秒后做第一次清理）')
  check('超过保留期的旧文件被清掉，并留下清理记录', await until(() => !existsSync(join(dir, 'ops-20200101.jsonl')) && find((r) => r.source === 'boot' && r.event === 'pruned').length, 90000, '清理').then(() => true, () => false), readdirSync(dir).join(' '))

  section('6 停止，以及没在跑的时候被改过')
  await env.stop()
  check('正常停止有停止记录', !!find((r) => r.source === 'boot' && r.event === 'stop').length)
  appendFileSync(env.patchFile, '\n# 停机期间有人改了这一行 ' + 'MARK-' + today + '\n')
  await env.start({}, { ready })
  const changed = await wait((r) => r.source === 'file' && r.why === 'since-last-snapshot', '停机期间的改动记录', 20000)
  check('下次启动时发现配置文件被改过，记下改了哪几行', !!changed && JSON.stringify(changed).includes('MARK-' + today), JSON.stringify(changed ?? {}).slice(0, 220))
  check('重启后是第二条启动记录，接着写同一个文件', find((r) => r.source === 'boot' && r.event === 'start').length === 2)
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)
