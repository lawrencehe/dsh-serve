#!/usr/bin/env node
/**
 * proxy-auth 的目标域题目：只有带着正确信任头的请求才被当成已登录，别的一律进不来。
 *   DSH_BIN=<目标版本的 dsh> node tests/e2e/proxy-auth.mjs [--keep]
 */
import { createEnv } from './harness.mjs'

const KEY = 'e2e-proxy-key-0123456789-0123456789-abcdef'   // 插件要求不短于 32 字符
const env = await createEnv({ name: 'proxy-auth', plugins: ['proxy-auth'], env: { DSH_SERVE_PROXY_KEY: KEY } })
const { check, section } = env
const call = (headers) => env.rpc('settings/describe', headers)
const ok = (r) => r.status === 200 && r.text.includes('"ok":true')

let failed
try {
  await env.start()
  section('1 默认配置')
  const good = await call({ 'x-dsh-serve-proxy-auth': KEY, 'x-dsh-serve-user': 'alice' })
  check('带正确的信任头：当成已登录', ok(good), good.status + ' ' + good.text.slice(0, 80))
  check('不带信任头：401', (await call({})).status === 401)
  check('值不对（长度相同）：401', (await call({ 'x-dsh-serve-proxy-auth': KEY.slice(0, -1) + 'X' })).status === 401)
  check('值是正确值的前缀：401', (await call({ 'x-dsh-serve-proxy-auth': KEY.slice(0, 20) })).status === 401)
  check('值对但头名不对：401', (await call({ 'x-other-proxy-auth': KEY })).status === 401)
  check('只带用户头、不带信任头：401', (await call({ 'x-dsh-serve-user': 'alice' })).status === 401)
  await env.stop()

  section('2 头名和环境变量名可配')
  env.writePatch("- id: dsh-serve-proxy-auth\n  config: {keyEnv: MY_PROXY_KEY, header: x-my-auth}\n")
  await env.start({ MY_PROXY_KEY: 'another-key-0123456789-0123456789-zzzz' })
  check('配置的头名和 key 生效', ok(await call({ 'x-my-auth': 'another-key-0123456789-0123456789-zzzz' })))
  check('默认头名和原来的 key 不再被信任', (await call({ 'x-dsh-serve-proxy-auth': KEY })).status === 401)
  await env.stop()

  section('3 key 太短或没配')
  env.writePatch()
  await env.start({ DSH_SERVE_PROXY_KEY: 'short-key' })
  check('key 短于 32 字符：插件不生效，带这个值也进不来', (await call({ 'x-dsh-serve-proxy-auth': 'short-key' })).status === 401)
  await env.stop()
  await env.start({ DSH_SERVE_PROXY_KEY: '' })
  check('没配 key：带空值也进不来', (await call({ 'x-dsh-serve-proxy-auth': '' })).status === 401)
  await env.stop()
  failed = await env.finish()
} catch (error) { failed = await env.finish(error) }
process.exit(failed ? 1 : 0)
