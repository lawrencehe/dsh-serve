// 旧数据卷 → NAS 镜像同步（nas-migrate.sh 在搬运 Pod 里跑它）。
// node nas-sync.mjs <NAS 子目录（已挂成 /nas，只占位）> <实例名> <版本名> <旧卷里 DSH_HOME 的子路径> <工作目录的子路径> <用户主目录的子路径> <不搬的目录，逗号分隔> [verify]
// 只读 /old，写 /nas；按大小和修改时间判断要不要拷，目标多出来的删掉；verify 时两边逐个算 SHA-256。有任何不一致退出码 1
import { createHash } from 'node:crypto'; import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, lutimes, mkdir, readdir, readlink, rm, symlink, utimes } from 'node:fs/promises'; import { join } from 'node:path';
const [, inst, rel, oldHome, oldWork, oldUser, skipList, verify] = process.argv.slice(2), R = '/nas/releases/' + rel;
if (!inst || !rel || !oldHome || !oldWork || !oldUser) { console.error('参数不全'); process.exit(2); }
const H = '/old/' + oldHome, skip = (skipList ?? '').split(',').map((s) => s.trim()).filter(Boolean);
// 插件目录单独搬进版本目录；skip 里是不搬的（pnpm 仓库切换后会重建；会话已经在 PG 里时旧会话文件也不用搬）
const maps = [[H, '/nas/instances/' + inst, [...skip, 'profiles/web', 'local-plugins']], [H + '/profiles/web', R + '/web', []], [H + '/local-plugins', R + '/local-plugins', []], ['/old/' + oldWork, '/nas/shared/workspace', []], ['/old/' + oldUser, '/nas/shared/home', []]];
const n = { files: 0, bytes: 0, copied: 0, deleted: 0, skipped: [], bad: [] }, jobs = [], dirs = [];
const sha = (p) => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(p).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no); });
async function walk(src, dst, skip, at = '') {
  const s = await lstat(src); await mkdir(dst, { recursive: true }); dirs.push([dst, s]);
  const names = new Set((await readdir(src)).filter((x) => !skip.includes(at + x)));
  for (const x of await readdir(dst)) if (!names.has(x) && !skip.includes(at + x)) { n.deleted++; await rm(join(dst, x), { recursive: true, force: true }); }
  await Promise.all([...names].map(async (x) => {
    const a = join(src, x), b = join(dst, x), st = await lstat(a), old = await lstat(b).catch(() => null);
    if (st.isDirectory()) { if (old && !old.isDirectory()) await rm(b); return walk(a, b, skip, at + x + '/'); }
    if (st.isSymbolicLink()) { const t = await readlink(a); n.files++; if (!old?.isSymbolicLink() || await readlink(b) !== t) { await rm(b, { recursive: true, force: true }); await symlink(t, b); await lutimes(b, st.atime, st.mtime); n.copied++; } return; }
    if (!st.isFile()) { n.skipped.push(a); return; }
    n.files++; n.bytes += st.size; jobs.push([a, b, st, old]);
  }));
}
const pool = async (list, f) => { let i = 0; await Promise.all(Array.from({ length: 32 }, async () => { while (i < list.length) await f(list[i++]); })); };
const t = Date.now();
for (const m of maps) await walk(...m);
await pool(jobs, async ([a, b, st, old]) => {
  if (!old?.isFile() || old.size !== st.size || Math.abs(old.mtimeMs - st.mtimeMs) > 2) { if (old) await rm(b, { recursive: true, force: true }); await copyFile(a, b); await utimes(b, st.atime, st.mtime); n.copied++; }
  if (!old || (old.mode & 0o777) !== (st.mode & 0o777)) await chmod(b, st.mode & 0o777);
});
if (verify) await pool(jobs, async ([a, b]) => { if (await sha(a) !== await sha(b)) n.bad.push(a); });
for (const [d, s] of dirs.reverse()) { await chmod(d, s.mode & 0o777); }
console.log(JSON.stringify({ ms: Date.now() - t, files: n.files, MB: +(n.bytes / 1048576).toFixed(1), copied: n.copied, deleted: n.deleted, verified: verify ? jobs.length : 0, skipped: n.skipped, bad: n.bad }));
process.exit(n.bad.length ? 1 : 0);
