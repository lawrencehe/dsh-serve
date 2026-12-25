const DAY = 86400_000;
const OFFSET = 8 * 3600_000;
/** 毫秒 → UTC+8 的日期 YYYY-MM-DD */
export const dayOf = (t) => new Date(t + OFFSET).toISOString().slice(0, 10);
/** UTC+8 的日期 → 当天 0 点的毫秒 */
export const dayStart = (day) => Date.parse(day + 'T00:00:00Z') - OFFSET;
export const addDays = (day, n) => dayOf(dayStart(day) + n * DAY);
export const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(dayStart(s)) && dayOf(dayStart(s)) === s;
/** 含首尾的日期列表 */
export function daysBetween(from, to) {
    const out = [];
    for (let d = from; d <= to; d = addDays(d, 1))
        out.push(d);
    return out;
}
/** 会话索引里的时间有秒有毫秒，统一成毫秒 */
export const toMs = (v) => (v > 1e11 ? v : v * 1000);
export const isExcluded = (user, prefixes) => prefixes.some((p) => user.startsWith(p));
/** 一次提问调用的工具 → 业务（可以多个，按规则的顺序，不重复） */
export const classify = (tools, rules) => rules.filter((r) => tools.some((t) => r.prefixes.some((p) => t.startsWith(p)))).map((r) => r.name);
/**
 * 用户迁到别的实例后，新实例会把整个会话从头补记一遍，所以同一个（会话号, 序号）可能出现在两个实例的流水里。
 * 只留一行：优先留当时实时记的，不留补记的。
 */
export function dedupeTurns(rows) {
    const best = new Map();
    for (const r of rows) {
        const k = r.sid + '#' + r.seq, old = best.get(k);
        if (!old || (old.backfill && !r.backfill))
            best.set(k, r);
    }
    return [...best.values()];
}
/** 同一个会话里，提问和流水按时间最近的先配，各自只配一次。返回 提问 id → 流水 */
export function pairTurns(questions, turns, maxMs) {
    const candidates = questions.flatMap((q) => turns.map((t) => ({ q, t, d: Math.abs(t.t0 - q.at) }))).filter((c) => c.d <= maxMs)
        .sort((a, b) => a.d - b.d || a.t.t0 - b.t.t0 || a.q.at - b.q.at);
    const out = new Map(), used = new Set();
    for (const { q, t } of candidates)
        if (!out.has(q.id) && !used.has(t)) {
            out.set(q.id, t);
            used.add(t);
        }
    return out;
}
