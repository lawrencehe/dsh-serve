// NAS 文件操作自测：属主、权限、硬链接、改名、落盘。只在参数给的目录下建一个临时子目录，跑完删掉。
// 在挂着 NAS 的容器里跑；不给参数就测 $DSH_HOME：
//   kubectl -n <命名空间> exec -i deploy/<Deployment 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/nas-selftest.mjs
// 这些操作 dsh 都会用到：对数据目录 chmod 700（存附件前）、凭据文件 600、硬链接和改名（原子写）、fsync。
import { mkdtemp, chmod, stat, open, link, rename, readFile, writeFile, rm, symlink, readlink } from 'node:fs/promises';
import { join } from 'node:path';
const root = process.argv[2] ?? process.env.DSH_HOME;
if (!root) { console.error('没有给目录，也没有 DSH_HOME'); process.exit(1); }
let failed = 0;
const check = async (name, fn) => { try { const r = await fn(); if (r === false) throw new Error('结果不符'); console.log('通过', name); } catch (e) { failed++; console.log('失败', name, e.code ?? '', e.message); } };
await check('目录属主是当前用户', async () => (await stat(root)).uid === process.getuid());
await check('对目录 chmod 700', async () => { await chmod(root, 0o700); return ((await stat(root)).mode & 0o777) === 0o700; });
const d = await mkdtemp(join(root, '.nas-selftest-'));
try {
  const a = join(d, 'a'), b = join(d, 'b'), c = join(d, 'c');
  await check('凭据文件权限 600', async () => { await writeFile(a, 'x', { mode: 0o600 }); return ((await stat(a)).mode & 0o777) === 0o600; });
  await check('写入并 fsync 文件', async () => { const h = await open(a, 'w'); try { await h.writeFile('hello'); await h.sync(); } finally { await h.close(); } return (await readFile(a, 'utf8')) === 'hello'; });
  await check('fsync 目录', async () => { const h = await open(d, 'r'); try { await h.sync(); } finally { await h.close(); } });
  await check('硬链接', async () => { await link(a, b); return (await stat(a)).ino === (await stat(b)).ino; });
  await check('硬链接目标已存在时报 EEXIST', async () => { try { await link(a, b); return false; } catch (e) { return e.code === 'EEXIST'; } });
  await check('独占创建已存在文件报 EEXIST', async () => { try { await (await open(a, 'wx')).close(); return false; } catch (e) { return e.code === 'EEXIST'; } });
  await check('改名覆盖已有文件', async () => { await writeFile(c, 'new'); await rename(c, b); return (await readFile(b, 'utf8')) === 'new' && (await readFile(a, 'utf8')) === 'hello'; });
  await check('符号链接', async () => { await symlink('a', join(d, 'l')); return (await readlink(join(d, 'l'))) === 'a'; });
} finally { await rm(d, { recursive: true, force: true }); }
console.log(failed ? `失败 ${failed} 项` : '全部通过');
process.exit(failed ? 1 : 0);
