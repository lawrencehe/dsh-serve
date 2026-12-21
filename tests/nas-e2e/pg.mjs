// 测试用 PG：在 Pod 的临时目录里起一个，跑完随 Pod 消失。不连真实的库。账号、口令、库名是测试专用的固定值（variant.mjs 里对应）。
import { createRequire } from 'node:module'; import { appendFileSync } from 'node:fs';
const { default: EP } = await import(createRequire('/pg/').resolve('embedded-postgres'));
const pg = new EP({ databaseDir: '/pg/data', user: 'e2e', password: 'nas-e2e-only', port: 5432, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=*'], onLog: (m) => console.log(m), onError: (m) => console.error(m) });
await pg.initialise(); appendFileSync('/pg/data/pg_hba.conf', '\nhost all all 0.0.0.0/0 scram-sha-256\n');
await pg.start(); await pg.createDatabase('dsh_serve'); console.log('PG READY');
setInterval(() => {}, 1e9);
