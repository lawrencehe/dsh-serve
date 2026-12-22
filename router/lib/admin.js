#!/usr/bin/env node
/**
 * 路由表管理（deploy/router/route.sh 调它）。连库参数和路由组件同一组环境变量。
 *   list                                   列出实例：状态、容量、活跃人数、登记人数，以及容量预警、正在迁移的用户和已持续时长
 *   add <实例> [--capacity N] [--state S]  登记实例（默认 open、容量 DSH_SERVE_ROUTER_DEFAULT_CAPACITY）
 *   open | close | drain <实例>            开关实例：open 接新用户，closed 不接新用户，draining 正在清空
 *   capacity <实例> <N>                    改容量
 *   remove <实例>                          删登记（上面还有用户时拒绝）
 *   rename <旧名> <新名>                   实例改名：登记和上面的用户一起换成新名字（新名字已被占用时拒绝）
 *   where <用户>                           查用户在哪个实例
 *   move <用户> <实例> [--drain 秒]        迁移用户：置 moving → 等缓存过期加 --drain 秒 → 改实例、置回 active；中途中断（Ctrl-C、断线）置回原样
 *   cancel-move <用户>                     迁移中途放弃：置回 active，实例不变
 *   backfill <实例>                        把 client_api_conversations 里已有、还没有路由的用户全部登记到该实例
 * 加 --json 输出 JSON（给脚本用）。
 */
import { loadConfig } from "./config.js";
import { capacityStatus, INSTANCE_STATES } from "./logic.js";
import { RouteStore } from "./store.js";
const argv = process.argv.slice(2);
const flags = new Map();
const args = [];
for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json')
        flags.set('json', '1');
    else if (a.startsWith('--')) {
        flags.set(a.slice(2), argv[i + 1] ?? '');
        i += 1;
    }
    else
        args.push(a);
}
const json = flags.has('json');
const [command, ...rest] = args;
const out = (human, data) => { console.log(json ? JSON.stringify(data) : human); };
const fail = (message, code = 1) => { console.error(message); process.exit(code); };
const positiveInt = (raw, what) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0)
        fail(what + ' 应为正整数：' + raw);
    return n;
};
// 终端断开后写不出去：不能让这个错误把进程带走，move 还要把路由置回去
for (const s of [process.stdout, process.stderr])
    s.on('error', () => { });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!command || command === 'help' || command === '--help') {
    console.log('用法：route.sh <list|add|open|close|drain|capacity|remove|rename|where|move|cancel-move|backfill> …（见 deploy/router/README.md）');
    process.exit(command ? 0 : 1);
}
const config = (() => {
    try {
        return loadConfig(process.env, { forAdmin: true });
    }
    catch (e) {
        return fail(e instanceof Error ? e.message : String(e), 2);
    }
})();
const store = new RouteStore(config.pg, { applicationName: 'dsh-serve-router-admin', max: 2 });
async function main() {
    await store.init();
    const need = (n, usage) => { if (rest.length < n)
        fail('用法：route.sh ' + usage); };
    switch (command) {
        case 'list': {
            const loads = await store.loads(config.activeDays);
            const status = capacityStatus(loads, config.alertRatio);
            const moving = await store.movingUsers();
            const lines = ['实例            状态      容量  活跃  登记', ...loads.map((l) => l.instance.padEnd(16) + l.state.padEnd(9) + String(l.capacity).padStart(5) + String(l.active).padStart(6) + String(l.total).padStart(6))];
            const note = { ok: '正常', low: '预警：剩余名额低于总容量的 ' + Math.round(config.alertRatio * 100) + '%，该加实例了', full: '已满：新用户仍会分配，但实例已超容量，立即加实例', none: '没有 open 实例：新用户会被拒绝（503）' }[status.level];
            lines.push('', `open 实例合计：容量 ${status.capacity}，活跃 ${status.active}（最近 ${config.activeDays} 天），剩余 ${status.remaining}。${note}`);
            if (moving.length)
                lines.push('', `正在迁移 ${moving.length} 人（期间请求返回 503；没有 move 在跑就是卡住了，用 cancel-move 恢复）：`, ...moving.map((m) => `  ${m.user}  在 ${m.instance}，已 ${m.seconds} 秒`));
            out(lines.join('\n'), { instances: loads, status, moving, activeDays: config.activeDays, alertRatio: config.alertRatio });
            return;
        }
        case 'add': {
            need(1, 'add <实例> [--capacity N] [--state open|closed|draining]');
            const capacity = flags.has('capacity') ? positiveInt(flags.get('capacity'), '--capacity') : config.defaultCapacity;
            const state = (flags.get('state') || 'open');
            const added = await store.addInstance(rest[0], capacity, state);
            if (!added)
                fail('实例已登记：' + rest[0]);
            out(`已登记 ${rest[0]}（${state}，容量 ${capacity}）`, { instance: rest[0], state, capacity });
            return;
        }
        case 'open':
        case 'close':
        case 'drain': {
            need(1, command + ' <实例>');
            const state = command === 'open' ? 'open' : command === 'close' ? 'closed' : 'draining';
            if (!INSTANCE_STATES.includes(state))
                fail('状态不合法');
            if (!await store.setState(rest[0], state))
                fail('没有这个实例：' + rest[0] + '（先 add）');
            out(`${rest[0]} → ${state}`, { instance: rest[0], state });
            return;
        }
        case 'capacity': {
            need(2, 'capacity <实例> <N>');
            const n = positiveInt(rest[1], '容量');
            if (!await store.setCapacity(rest[0], n))
                fail('没有这个实例：' + rest[0]);
            out(`${rest[0]} 容量 → ${n}`, { instance: rest[0], capacity: n });
            return;
        }
        case 'remove': {
            need(1, 'remove <实例>');
            const r = await store.removeInstance(rest[0]);
            if (r === 'has-users')
                fail(rest[0] + ' 上还有用户，先把用户迁走');
            if (r === 'missing')
                fail('没有这个实例：' + rest[0]);
            out('已删除登记 ' + rest[0], { instance: rest[0], removed: true });
            return;
        }
        case 'rename': {
            need(2, 'rename <旧名> <新名>');
            const [from, to] = rest;
            if (from === to)
                fail('新旧名字相同：' + from);
            const r = await store.renameInstance(from, to);
            if (r.result === 'missing')
                fail('没有这个实例：' + from);
            if (r.result === 'exists')
                fail('新名字已经被占用：' + to);
            out(`${from} → ${to}：实例登记和 ${r.result === 'renamed' ? r.users : 0} 个用户已换成新名字。路由副本缓存里的旧名字最多再用 ${config.cacheSeconds} 秒（库连不上时更久），路由组件的实例地址要新旧名字都认得，确认没有请求再走旧名字后再去掉旧的`, { from, to, renamed: true, users: r.result === 'renamed' ? r.users : 0 });
            return;
        }
        case 'where': {
            need(1, 'where <用户>');
            const route = await store.lookup(rest[0]);
            if (!route) {
                out(rest[0] + ' 还没有分配实例', { user: rest[0], route: null });
                return;
            }
            out(`${route.user} → ${route.instance}（${route.state}，最近一次请求 ${new Date(route.lastSeenAt).toISOString()}，分配于 ${new Date(route.assignedAt).toISOString()}）`, { user: rest[0], route });
            return;
        }
        case 'move': {
            need(2, 'move <用户> <实例> [--drain 秒]');
            const [user, target] = rest;
            const instances = await store.instances();
            if (!instances.some((i) => i.instance === target))
                fail('目标实例没有登记：' + target);
            const before = await store.lookup(user);
            if (!before)
                fail(user + ' 还没有分配实例，不用迁移');
            if (before.instance === target && before.state === 'active') {
                out(user + ' 已经在 ' + target, { user, from: target, to: target, moved: false });
                return;
            }
            // 网关 SSE 上限一般 300 秒：默认等这么久，让原实例上的回答答完
            const drain = flags.has('drain') ? Number(flags.get('drain')) : 300;
            if (!Number.isFinite(drain) || drain < 0)
                fail('--drain 应为不小于 0 的秒数');
            // 先接管信号再置 moving：中断时要把路由置回去。断线是 SIGHUP；用 on 不用 once，连着来两个信号也要等置回做完
            let interrupted = false;
            for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'])
                process.on(s, () => { interrupted = true; });
            const move = await store.beginMove(user);
            if (!move)
                return fail(user + ' 的路由不见了，没有迁移');
            const from = move.route.instance, { token } = move;
            const lost = async () => {
                const now = await store.lookup(user);
                return fail(!now || now.state === 'active'
                    ? `没有迁移：等待期间被取消了，${user} 在 ${now?.instance ?? '（没有路由）'}`
                    : `没有迁移：等待期间路由被别的操作改过（另一个 move 或 rename），${user} 仍是 moving、在 ${now.instance}；没有别的 move 在跑就用 cancel-move 恢复`);
            };
            const waitMs = (config.cacheSeconds + drain) * 1000;
            if (!json)
                console.log(`${user}：${from} → ${target}，已置为 moving（期间该用户的请求返回 503），等 ${config.cacheSeconds + drain} 秒（缓存 ${config.cacheSeconds} + 回答收尾 ${drain}）…`);
            const end = Date.now() + waitMs;
            for (let i = 1; Date.now() < end && !interrupted; i += 1) {
                await sleep(Math.min(200, end - Date.now()));
                // 约每秒看一眼有没有被取消，不用等满；库一时不通就接着等，最后一步还会再核对
                if (i % 5 === 0 && !await store.moveActive(user, token).catch(() => true))
                    return await lost();
            }
            if (interrupted) {
                let undone;
                for (let i = 0; undone === undefined; i += 1) {
                    undone = await store.cancelMove(user, token).catch(async (e) => { if (i >= 4)
                        throw e; await sleep(2000); return undefined; });
                }
                if (!undone)
                    return await lost();
                return fail('中途中断：已置回 active，仍在 ' + from);
            }
            if (!await store.finishMove(user, from, target, token))
                return await lost();
            out(`${user} 已迁到 ${target}`, { user, from, to: target, moved: true });
            return;
        }
        case 'cancel-move': {
            need(1, 'cancel-move <用户>');
            if (!await store.cancelMove(rest[0])) {
                const now = await store.lookup(rest[0]);
                return fail(now ? `${rest[0]} 没有在迁移，现在在 ${now.instance}` : rest[0] + ' 还没有分配实例');
            }
            const kept = await store.lookup(rest[0]);
            out(`${rest[0]} 已置回 active，仍在 ${kept?.instance}`, { user: rest[0], instance: kept?.instance, cancelled: true });
            return;
        }
        case 'backfill': {
            need(1, 'backfill <实例>');
            if (!(await store.instances()).some((i) => i.instance === rest[0]))
                fail('实例没有登记：' + rest[0] + '（先 add）');
            const r = await store.backfill(rest[0]);
            out(`回填到 ${rest[0]}：新登记 ${r.added} 个用户，已有路由跳过 ${r.skipped} 个`, { instance: rest[0], ...r });
            return;
        }
        default:
            fail('不认识的命令：' + command);
    }
}
try {
    await main();
}
catch (e) {
    console.error((e instanceof Error ? e.message : String(e)) + (command === 'move' ? '\n迁移没有确认完成，用户可能停在 moving（请求一直 503）：用 list 看，用 cancel-move 恢复' : ''));
    process.exitCode = 1;
}
finally {
    await store.close();
}
