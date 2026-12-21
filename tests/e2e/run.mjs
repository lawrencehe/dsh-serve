#!/usr/bin/env node
// 依次跑 tests/e2e 下的全部题目集；任何一套有失败，退出码 1。
//   DSH_BIN=<目标版本的 dsh> node tests/e2e/run.mjs [题目集名…]
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'

const here = new URL('.', import.meta.url).pathname
const all = readdirSync(here).filter((f) => f.endsWith('.mjs') && !['harness.mjs', 'run.mjs'].includes(f)).map((f) => f.slice(0, -4)).sort()
const pick = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const failed = []
for (const name of pick.length ? pick : all) {
  console.log('\n######## ' + name)
  if (spawnSync(process.execPath, [here + name + '.mjs'], { stdio: 'inherit' }).status !== 0) failed.push(name)
}
console.log('\n' + (failed.length ? '有失败：' + failed.join('、') : '全部题目集通过'))
process.exit(failed.length ? 1 : 0)
