/** PG 用例共用：每个测试文件建一个临时库，跑完删掉。没设 DSH_SERVE_TEST_PG_URL 时跳过（CI 里必须设） */
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import type { PgOptions } from '../src/pg-store.ts'

const raw = process.env.DSH_SERVE_TEST_PG_URL
if (!raw && process.env.CI) throw new Error('CI 里必须设置 DSH_SERVE_TEST_PG_URL')
export const hasPg = Boolean(raw)

export async function tempDatabase(): Promise<{ options: PgOptions; db: pg.Pool; drop(): Promise<void> }> {
  const url = new URL(raw ?? '')
  const database = 'client_api_' + randomBytes(5).toString('hex')
  const root = new pg.Client({ connectionString: url.href })
  await root.connect()
  await root.query('CREATE DATABASE ' + database)
  url.pathname = '/' + database
  const db = new pg.Pool({ connectionString: url.href, max: 2 })
  db.on('error', () => {})
  return {
    db,
    options: { host: url.hostname, port: Number(url.port || 5432), database, user: url.username, password: decodeURIComponent(url.password), importFiles: false },
    drop: async () => { await db.end(); await root.query('DROP DATABASE ' + database + ' WITH (FORCE)'); await root.end() },
  }
}
