// 量 dsh 启动耗时：从拉起进程到端口可连、再到 client-api 的 /v1/parameters 返回 200。
// 用法：node startup.mjs <nas|local> <轮数>。nas：第 1 轮是刚挂载的冷启动，其余是热启动；local：每轮前先丢掉文件的页缓存
// 在 dsh 镜像的容器里跑，读容器的环境变量 POD_IP、DSH_PORT、DSH_HOME、DSH_SERVE_CLIENT_API_KEY（plugin-release.sh new 也用它检查新版本能不能启动）
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
const [mode, n] = [process.argv[2], Number(process.argv[3] ?? 1)];
const entry = ["/usr/bin/tini","--","/opt/dsh-entrypoint.sh"]; const ip = process.env.POD_IP, port0 = Number(process.env.DSH_PORT), home = process.env.DSH_HOME, key = process.env.DSH_SERVE_CLIENT_API_KEY;
if (!ip || !port0 || !home || !key) { console.log('容器里要有 POD_IP、DSH_PORT、DSH_HOME、DSH_SERVE_CLIENT_API_KEY'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tcp = () => new Promise((r) => { const s = net.connect(port0, ip, () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
for (let i = 1; i <= n; i++) {
  if (mode === 'local') execFileSync('sh', ['-c', 'sync; find "$0" -type f -exec sh -c \'for f; do dd of="$f" oflag=nocache conv=notrunc,fdatasync count=0 2>/dev/null; done\' _ {} +', home]);
  const t0 = performance.now(); let tail = '', port, ready, exited = false;
  const p = spawn(entry[0], entry.slice(1), { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise((r) => p.on('exit', () => { exited = true; r(); }));
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { tail = (tail + d).slice(-3000); });
  while (!exited && performance.now() - t0 < 120000) {
    if (!port && await tcp()) port = performance.now() - t0;
    if (port) { const r = await fetch(`http://${ip}:${port0}/v1/parameters`, { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(3000) }).catch(() => null); await r?.arrayBuffer().catch(() => {}); if (r?.ok) { ready = performance.now() - t0; break; } }
    await sleep(50);
  }
  console.log('RESULT ' + JSON.stringify({ mode, run: i, portMs: port && Math.round(port), readyMs: ready && Math.round(ready) }));
  if (!ready) console.log(tail.replace(/token=[^\s&]+/g, 'token=***'));
  try { process.kill(-p.pid, 'SIGTERM'); } catch {}
  const k = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, 15000); await done; clearTimeout(k);
  for (let j = 0; await tcp(); j++) { if (j > 100) { console.log('上一轮的 dsh 没有退出，结果不可信'); process.exit(1); } await sleep(50); }
  if (!ready) process.exit(1);
}
process.exit(0); // 入口脚本的回环转发子进程还占着输出管道，不主动退出会一直挂着
