import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'

test('操作记录不会因为内容长、或口令类字段是数字而整条丢掉；整条不超过 64 KB', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-records-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const handlers = {}, disposers = []
  apply({ on: (name, fn) => { handlers[name] = fn }, inject() {}, provide() {}, get: () => undefined, effect: (fn) => { disposers.push(fn()) }, logger: { exporter() {}, error() {} } }, { dir, profileDir: dir, projectionGuard: false })
  handlers['dsh-serve/plugin-pack']({ event: 'result', by: 'dev', ok: true, plugins: Array.from({ length: 60 }, (_, i) => '@scope/plugin-' + i + '@1.0.0 ' + '说明'.repeat(60)) })
  handlers['dsh-serve/plugin-pack']({ event: 'upload', by: 'dev', key: 12345 })
  handlers['plugin-manager/operation']({ type: 'install', password: 87654321, log: 'x'.repeat(9000) })
  handlers['plugin-manager/install-state']({ rows: Array.from({ length: 200 }, () => '长'.repeat(1000)) })
  for (const d of disposers.reverse()) await d?.()
  const text = readFileSync(join(dir, readdirSync(dir).find((f) => f.startsWith('ops-'))), 'utf8')
  const rows = text.trim().split('\n').map((l) => JSON.parse(l))
  const find = (source, event) => rows.find((r) => r.source === source && r.event === event)
  assert.equal(find('plugin-pack', 'result')?.plugins.length, 60)
  assert.equal(find('plugin-pack', 'upload')?.key, '***')
  assert.equal(find('plugin', 'operation')?.detail.password, '***')
  assert.deepEqual(find('plugin', 'install-state')?.omitted, ['detail'])
  assert.ok(text.split('\n').every((l) => Buffer.byteLength(l) <= 65536) && !text.includes('87654321'))
  assert.equal(rows.at(-1).event, 'stop')
})
