// 在运维机上跑的 .mjs 测试脚本共用的环境加载：让 bash 去 source deploy/lib/env.sh（和 shell 脚本同一份环境文件、
// 同一套规则，路径可用 DSH_SERVE_ENV 覆盖），再把结果并进 process.env。不在这里另写默认值。
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export function loadEnv() {
  let out
  try {
    out = execFileSync('bash', ['-c', '. "$1" >&2 && env -0', '_', resolve(ROOT, 'deploy/lib/env.sh')], { encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'inherit'] })
  } catch { process.exit(2) }
  for (const kv of out.split('\0')) { const i = kv.indexOf('='); if (i > 0 && kv.startsWith('DSH_SERVE_')) process.env[kv.slice(0, i)] = kv.slice(i + 1) }
}
/** 缺任何一个就退出（退出码 2：环境没准备好，没有开始测） */
export function need(...names) {
  const missing = names.filter(n => !process.env[n])
  if (missing.length) { console.error('缺少参数：' + missing.join(' ') + '（在 ' + process.env.DSH_SERVE_ENV + ' 或密钥文件里填）'); process.exit(2) }
  return names.map(n => process.env[n])
}
/** 环境文件里的 JSON 参数 */
export function json(name) {
  try { return JSON.parse(process.env[name]) } catch (e) { console.error(name + ' 不是合法 JSON：' + e.message); process.exit(2) }
}
/** 网关身份头：DSH_SERVE_GATEWAY_HEADERS 里的 {user} 换成用户 */
export function gatewayHeaders(user) {
  return Object.fromEntries(Object.entries(json('DSH_SERVE_GATEWAY_HEADERS')).map(([k, v]) => [k, String(v).replaceAll('{user}', user)]))
}
