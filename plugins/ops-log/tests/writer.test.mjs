import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWriter } from '../lib/writer.js'
import { sgtDay } from '../lib/util.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'writer-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const notices = [], calls = []
  const w = createWriter({ dir, prefix: 'app', flushMs: 40, notice: (event, f) => notices.push({ event, ...f }), append: async (...a) => { calls.push(a[1]); return appendFile(...a) }, ...options })
  const read = () => readdirSync(dir).filter((f) => f.startsWith('app-')).sort().map((f) => readFileSync(join(dir, f), 'utf8')).join('')
  return { dir, w, notices, calls, read }
}

test('先只进内存，满间隔后一批写出去', async (t) => {
  const { w, calls, read } = setup(t)
  for (let i = 0; i < 10; i += 1) w.write('行' + i)
  assert.equal(calls.length, 0)
  await sleep(120)
  assert.equal(calls.length, 1)
  assert.equal(read(), Array.from({ length: 10 }, (_, i) => '行' + i + '\n').join(''))
})

test('攒够一批、来了紧急的一条，都不等间隔', async (t) => {
  const big = setup(t, { flushMs: 60_000, flushBytes: 100 })
  big.w.write('x'.repeat(50)); await sleep(20); assert.equal(big.calls.length, 0)
  big.w.write('x'.repeat(60)); await sleep(20); assert.equal(big.calls.length, 1)
  const urgent = setup(t, { flushMs: 60_000 })
  urgent.w.write('a'); urgent.w.write('b', { urgent: true }); await sleep(20)
  assert.equal(urgent.read(), 'a\nb\n')
})

test('停止时排队的同步写完；停了以后再写的也不丢', async (t) => {
  const { w, read } = setup(t, { flushMs: 60_000 })
  w.write('最后一批')
  const closing = w.close()
  assert.equal(read(), '最后一批\n', 'close 返回之前就已经写进文件')
  await closing
  w.write('更晚的'); assert.equal(read(), '最后一批\n更晚的\n')
})

test('磁盘卡住：内存不超过上限，先丢不要紧的；停止时不会一直等', async (t) => {
  const { w } = setup(t, { maxQueueBytes: 10_000, flushBytes: 1000, append: () => new Promise(() => {}) })
  for (let i = 0; i < 500; i += 1) w.write('i'.repeat(99), { low: true })
  const full = w.size()
  assert.ok(full.queued + full.inflight <= 10_000, JSON.stringify(full))
  for (let i = 0; i < 20; i += 1) assert.equal(w.write('E'.repeat(99)), true, '要紧的能挤进来')
  const after = w.size()
  assert.ok(after.queued + after.inflight <= 10_000, JSON.stringify(after))
  assert.ok(w.takeDropped().queue >= 400)
  for (let i = 0; i < 500; i += 1) w.write('E'.repeat(99))
  assert.ok(w.size().queued + w.size().inflight <= 10_000, '全是要紧的也不能超')
  const t0 = Date.now(); await w.close(50); assert.ok(Date.now() - t0 < 1000)
})

test('磁盘卡住、队列里全是要紧的：再来的直接丢，不逐条扫队列', async (t) => {
  const { w } = setup(t, { append: () => new Promise(() => {}) })
  const line = 'E'.repeat(200)
  const cost = (n) => { const t0 = performance.now(); for (let i = 0; i < n; i += 1) w.write(line); return (performance.now() - t0) / n }
  cost(60_000)                               // 灌满 8 MB
  assert.equal(w.write(line), false)
  assert.ok(cost(20_000) < 0.02, '满了以后每条也要在 0.02 毫秒以内')
})

test('写不进去：丢掉那一批并计数，好了以后接着写', async (t) => {
  let broken = true
  const { w, read } = setup(t, { append: async (...a) => { if (broken) throw new Error('ENOSPC'); return appendFile(...a) } })
  w.write('丢的'); await w.flush(); assert.equal(w.takeDropped().disk, 1)
  broken = false; w.write('在的'); await w.flush(); assert.equal(read(), '在的\n')
})

test('每天的上限：先只收要紧的，再全部停收，各提示一次；重启后接着算', async (t) => {
  const { dir, w, notices, read } = setup(t, { softDayBytes: 100, hardDayBytes: 200 })
  const line = 'x'.repeat(49)
  for (let i = 0; i < 5; i += 1) w.write(line, { low: true })
  assert.equal(w.write('E'.repeat(49)), true)
  for (let i = 0; i < 5; i += 1) w.write('E'.repeat(49))
  await w.flush()
  assert.equal(Buffer.byteLength(read()), 200)
  assert.deepEqual(notices.map((n) => n.state), ['errors-only', 'stopped'])
  const again = createWriter({ dir, prefix: 'app', softDayBytes: 100, hardDayBytes: 200 })
  assert.equal(again.write('E'), false)
})

test('清理：过期的删，超总量从最早的删，当天的和别的文件不动', async (t) => {
  const { dir, w, notices } = setup(t, { retentionDays: 10, maxTotalBytes: 250 })
  const day = (n) => sgtDay(Date.now() - n * 86400_000)
  for (const n of [20, 3, 2, 0]) writeFileSync(join(dir, 'app-' + day(n) + '.jsonl'), 'x'.repeat(100))
  writeFileSync(join(dir, 'ops-' + day(20) + '.jsonl'), 'x'); writeFileSync(join(dir, 'metrics-call-' + day(20) + '.jsonl'), 'x')
  await w.prune()
  assert.deepEqual(readdirSync(dir).sort(), ['app-' + day(2) + '.jsonl', 'app-' + day(0) + '.jsonl', 'metrics-call-' + day(20) + '.jsonl', 'ops-' + day(20) + '.jsonl'].sort())
  assert.deepEqual(notices.map((n) => n.why), ['expired', 'total-limit'])
})
