/** 读各实例的监控流水（metrics 插件写的 JSONL）。只读，按行流式读，坏行跳过。 */
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { addDays, dayOf, daysBetween, dedupeTurns } from "./logic.js";
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const errText = (e) => (e instanceof Error ? e.message : String(e));
async function eachRow(path, fn) {
    let bad = 0;
    for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
        if (!line)
            continue;
        let row;
        try {
            row = JSON.parse(line);
        }
        catch {
            bad += 1;
            continue;
        }
        if (row && typeof row === 'object')
            fn(row);
    }
    return bad;
}
/** from～to 是提问的日期；流水按结束时间分文件，所以多看后一天 */
export async function readFlows(root, from, to, sessions) {
    const out = { instances: [], turns: new Map(), tools: new Map(), tokens: new Map(), warnings: [] };
    try {
        out.instances = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort();
    }
    catch (e) {
        out.warnings.push('日志根目录读不了：' + errText(e));
        return out;
    }
    if (!out.instances.length)
        out.warnings.push('日志根目录下没有实例');
    const wanted = new Set(daysBetween(from, addDays(to, 1)).map((d) => d.replaceAll('-', '')));
    const turns = [];
    for (const instance of out.instances) {
        const dir = join(root, instance);
        let files;
        try {
            files = await readdir(dir);
        }
        catch (e) {
            out.warnings.push(instance + ' 的日志读不了：' + errText(e));
            continue;
        }
        for (const f of files.sort()) {
            const m = /^metrics-(turn|tool|llm)-(\d{8})\.jsonl$/.exec(f);
            if (!m || !wanted.has(m[2]))
                continue;
            try {
                const bad = await eachRow(join(dir, f), (r) => {
                    const sid = typeof r.sid === 'string' ? r.sid : '';
                    if (m[1] === 'llm') {
                        const t = n(r.t);
                        if (t === null)
                            return;
                        const day = dayOf(t);
                        if (day < from || day > to)
                            return;
                        if (!out.tokens.has(day))
                            out.tokens.set(day, { in: 0, cache: 0, out: 0, total: 0 });
                        if (r.relay || !sessions.has(sid))
                            return;
                        const s = out.tokens.get(day);
                        s.in += n(r.in) ?? 0;
                        s.cache += n(r.cache) ?? 0;
                        s.out += n(r.out) ?? 0;
                        s.total += n(r.total) ?? 0;
                        return;
                    }
                    if (!sessions.has(sid))
                        return;
                    if (m[1] === 'tool') {
                        if (typeof r.name !== 'string' || n(r.turn) === null)
                            return;
                        const k = sid + '#' + n(r.turn);
                        if (!out.tools.has(k))
                            out.tools.set(k, new Set());
                        out.tools.get(k).add(r.name);
                        return;
                    }
                    const t0 = n(r.t0), seq = n(r.seq);
                    if (t0 === null || seq === null)
                        return;
                    turns.push({ sid, seq, turn: n(r.turn), instance, t0, backfill: r.backfill === true, ms: n(r.ms), steps: n(r.steps), tools: n(r.tools), toolErrors: n(r.toolErrors), in: n(r.in), cache: n(r.cache), out: n(r.out), total: n(r.total) });
                });
                // 当天的文件最后一行可能正写到一半，一行不提示
                if (bad > 1)
                    out.warnings.push(instance + '/' + f + ' 有 ' + bad + ' 行读不出来');
            }
            catch (e) {
                out.warnings.push(instance + '/' + f + ' 读不了：' + errText(e));
            }
        }
    }
    for (const t of dedupeTurns(turns)) {
        if (!out.turns.has(t.sid))
            out.turns.set(t.sid, []);
        out.turns.get(t.sid).push(t);
    }
    return out;
}
