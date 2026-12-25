/** 一次统计：从会话库取提问，从各实例的流水取耗时、token、工具，配对后写进统计表。重复跑结果不变。 */
import type { UsageConfig } from './config.ts'
import { readFlows } from './flows.ts'
import { addDays, classify, dayOf, pairTurns } from './logic.ts'
import type { Question, RunResult, TurnRow, UsageStore } from './store.ts'

/** 不给起止日期时：第一次从最早的提问算起，以后重算最近 recalcDays 天 */
export async function runJob(config: UsageConfig, store: UsageStore, range?: { from: string; to: string }, now = Date.now()): Promise<RunResult | undefined> {
  const to = range?.to ?? dayOf(now)
  const recent = addDays(to, 1 - config.recalcDays)
  let from = range?.from ?? recent
  if (!range && !(await store.hasData())) { const first = await store.earliestDay(); if (first && first < from) from = first }
  const { questions, sessions } = await store.questions(from, to, config.excludePrefixes)
  const flows = await readFlows(config.logRoot, from, to, sessions)
  const byConversation = new Map<string, Question[]>()
  for (const q of questions) { if (!byConversation.has(q.conversation)) byConversation.set(q.conversation, []); byConversation.get(q.conversation)!.push(q) }
  const rows: TurnRow[] = []
  let paired = 0
  for (const [sid, list] of byConversation) {
    const hits = pairTurns(list, flows.turns.get(sid) ?? [], config.pairSeconds * 1000)
    for (const q of list) {
      const t = hits.get(q.id)
      if (t) paired += 1
      rows.push({ ...q, instance: t?.instance ?? null, durationMs: t?.ms ?? null, steps: t?.steps ?? null, toolCalls: t?.tools ?? null, toolErrors: t?.toolErrors ?? null,
        in: t?.in ?? null, cache: t?.cache ?? null, out: t?.out ?? null, total: t?.total ?? null,
        biz: t ? classify([...(flows.tools.get(sid + '#' + t.turn) ?? [])], config.bizRules) : null })
    }
  }
  if (!(await store.save(from, to, rows, flows.tokens, config.excludePrefixes))) return undefined
  const result: RunResult = { from, to, questions: questions.length, paired, instances: flows.instances, warnings: flows.warnings }
  await store.recordRun(true, result)
  return result
}
