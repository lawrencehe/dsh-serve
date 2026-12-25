import { readFlows } from "./flows.js";
import { addDays, classify, dayOf, pairTurns } from "./logic.js";
/** 不给起止日期时：第一次从最早的提问算起，以后重算最近 recalcDays 天 */
export async function runJob(config, store, range, now = Date.now()) {
    const to = range?.to ?? dayOf(now);
    const recent = addDays(to, 1 - config.recalcDays);
    let from = range?.from ?? recent;
    if (!range && !(await store.hasData())) {
        const first = await store.earliestDay();
        if (first && first < from)
            from = first;
    }
    const { questions, sessions } = await store.questions(from, to, config.excludePrefixes);
    const flows = await readFlows(config.logRoot, from, to, sessions);
    const byConversation = new Map();
    for (const q of questions) {
        if (!byConversation.has(q.conversation))
            byConversation.set(q.conversation, []);
        byConversation.get(q.conversation).push(q);
    }
    const rows = [];
    let paired = 0;
    for (const [sid, list] of byConversation) {
        const hits = pairTurns(list, flows.turns.get(sid) ?? [], config.pairSeconds * 1000);
        for (const q of list) {
            const t = hits.get(q.id);
            if (t)
                paired += 1;
            rows.push({ ...q, instance: t?.instance ?? null, durationMs: t?.ms ?? null, steps: t?.steps ?? null, toolCalls: t?.tools ?? null, toolErrors: t?.toolErrors ?? null,
                in: t?.in ?? null, cache: t?.cache ?? null, out: t?.out ?? null, total: t?.total ?? null,
                biz: t ? classify([...(flows.tools.get(sid + '#' + t.turn) ?? [])], config.bizRules) : null });
        }
    }
    if (!(await store.save(from, to, rows, flows.tokens, config.excludePrefixes)))
        return undefined;
    const result = { from, to, questions: questions.length, paired, instances: flows.instances, warnings: flows.warnings };
    await store.recordRun(true, result);
    return result;
}
