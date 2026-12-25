import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig, parseBizRules } from '../src/config.ts'
import { readFlows } from '../src/flows.ts'
import { trusted } from '../src/http.ts'
import { addDays, classify, dayOf, dayStart, daysBetween, dedupeTurns, isDay, isExcluded, pairTurns, toMs, type TurnFlow } from '../src/logic.ts'

const turn = (o: Partial<TurnFlow>): TurnFlow => ({ sid: 's', seq: 1, turn: 1, instance: 'dsh-0', t0: 0, backfill: false, ms: 1, steps: 1, tools: 0, toolErrors: 0, in: 1, cache: 1, out: 1, total: 3, ...o })

test('按 UTC+8 切天：16:00 UTC 是第二天', () => {
  assert.equal(dayOf(Date.parse('2026-01-31T15:59:59.999Z')), '2026-01-31')
  assert.equal(dayOf(Date.parse('2026-01-31T16:00:00Z')), '2026-02-01')
  assert.equal(dayOf(dayStart('2026-02-01')), '2026-02-01')
  assert.equal(addDays('2026-03-01', -1), '2026-02-28')
  assert.deepEqual(daysBetween('2026-02-27', '2026-03-01'), ['2026-02-27', '2026-02-28', '2026-03-01'])
  for (const bad of ['2026-02-30', '2026-2-1', '', null, "2026-01-01'"]) assert.equal(isDay(bad), false)
})

test('时间有秒有毫秒，统一成毫秒', () => { assert.equal(toMs(1767200000), 1767200000000); assert.equal(toMs(1767200000123), 1767200000123) })

test('排除：只看前缀，区分大小写', () => {
  assert.equal(isExcluded('TEST-001', ['TEST-']), true)
  assert.equal(isExcluded('my-TEST-001', ['TEST-']), false)
  assert.equal(isExcluded('test-001', ['TEST-']), false)
  assert.equal(isExcluded('TEST-001', []), false)
})

test('归业务：可以多个，不重复，没匹配上是空', () => {
  const rules = parseBizRules('[{"name":"甲","prefixes":["a_","b_"]},{"name":"乙","prefixes":["c_"]}]')
  assert.deepEqual(classify(['c_1', 'a_1', 'b_2'], rules), ['甲', '乙'])
  assert.deepEqual(classify(['x'], rules), [])
  for (const bad of ['{}', '[{"name":"甲"}]', '[{"name":"","prefixes":["a"]}]', '[{"name":"甲","prefixes":[]}]', 'x']) assert.throws(() => parseBizRules(bad))
})

test('流水去重：两个实例有同一行时留实时记的，不留补记的', () => {
  const out = dedupeTurns([turn({ instance: 'dsh-1', backfill: true }), turn({ instance: 'dsh-0' }), turn({ instance: 'dsh-1', backfill: true }), turn({ seq: 2 })])
  assert.deepEqual(out.map((t) => [t.instance, t.seq]), [['dsh-0', 1], ['dsh-0', 2]])
})

test('配对：连续快速提问各配各的，一条流水只配一次，超出时间窗不配', () => {
  const q = [{ id: 'a', at: 1000 }, { id: 'b', at: 4000 }, { id: 'c', at: 5000 }, { id: 'd', at: 60000 }]
  const hits = pairTurns(q, [turn({ seq: 1, t0: 1300 }), turn({ seq: 2, t0: 5200 }), turn({ seq: 3, t0: 80000 })], 10000)
  assert.deepEqual([...hits].map(([id, t]) => [id, t.seq]).sort(), [['a', 1], ['c', 2]])
  assert.equal(pairTurns(q, [], 10000).size, 0)
})

test('信任头：不对、重复、key 太短都不认', () => {
  const key = 'k'.repeat(32)
  assert.equal(trusted(key, key), true)
  for (const h of [undefined, '', 'x'.repeat(32), [key, key]]) assert.equal(trusted(h, key), false)
  assert.equal(trusted('short', 'short'), false)
})

test('配置：缺的一次列全，不合法的报错', () => {
  const env = { DSH_SERVE_SESSION_PG_HOST: 'h', DSH_SERVE_USAGE_PG_USER: 'u', DSH_SERVE_USAGE_PG_PASSWORD: 'p', DSH_SERVE_USAGE_LOG_ROOT: '/l', DSH_SERVE_PROXY_KEY: 'k'.repeat(32) }
  const c = loadConfig({ ...env, DSH_SERVE_USAGE_EXCLUDE_PREFIXES: ' A-, B- ,' })
  assert.deepEqual([c.route, c.schema, c.recalcDays, c.excludePrefixes], ['/usage', 'dsh_usage', 3, ['A-', 'B-']])
  assert.throws(() => loadConfig({}), /PG_HOST.*PG_USER.*PG_PASSWORD.*PROXY_KEY.*LOG_ROOT/)
  assert.throws(() => loadConfig({ ...env, DSH_SERVE_PROXY_KEY: 'short' }))
  assert.throws(() => loadConfig({ ...env, DSH_SERVE_USAGE_SCHEMA: 'a; drop' }))
  assert.throws(() => loadConfig({ ...env, DSH_SERVE_USAGE_ROUTE: '/' }))
})

test('读流水：坏行跳过，转交行和不在统计范围的会话不算 token，读不到的目录给提示', async () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-'))
  try {
    mkdirSync(join(root, 'dsh-0'))
    const t = Date.parse('2026-01-10T03:00:00Z'), j = (o: object): string => JSON.stringify(o)
    writeFileSync(join(root, 'dsh-0', 'metrics-llm-20260110.jsonl'), [j({ t, sid: 's', total: 10, in: 4, cache: 5, out: 1 }), j({ t, sid: 's', total: 10, relay: true }), j({ t, sid: 'other', total: 99 }), j({ t, sid: null, total: 99 }), '{"t":1'].join('\n'))
    writeFileSync(join(root, 'dsh-0', 'metrics-tool-20260110.jsonl'), j({ t, sid: 's', turn: 2, name: 'a_1' }) + '\n')
    writeFileSync(join(root, 'dsh-0', 'metrics-turn-20260111.jsonl'), j({ t, t0: t, sid: 's', seq: 9, turn: 2, ms: 5 }) + '\n')
    const f = await readFlows(root, '2026-01-10', '2026-01-10', new Set(['s']))
    assert.deepEqual(f.tokens.get('2026-01-10'), { in: 4, cache: 5, out: 1, total: 10 })
    assert.deepEqual([...f.tools.get('s#2')!], ['a_1'])
    assert.equal(f.turns.get('s')?.[0]?.seq, 9, '跨零点结束的回答在后一天的文件里，也要读到')
    assert.deepEqual(f.warnings, [])
    assert.equal((await readFlows(join(root, 'none'), '2026-01-10', '2026-01-10', new Set())).warnings.length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
