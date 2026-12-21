/** 把 plugin.test.ts 的整套接口用例在 PG 模式下原样再跑一遍：对外行为必须和文件版一致 */
import { after, test } from 'node:test'
import { harnessHooks } from './harness-hooks.ts'
import { hasPg, tempDatabase } from './pg-support.ts'

if (!hasPg) test('PG 模式的接口用例', { skip: '没设 DSH_SERVE_TEST_PG_URL' }, () => {})
else {
  const databases: Awaited<ReturnType<typeof tempDatabase>>[] = []
  harnessHooks.beforeStart = async () => {
    const database = await tempDatabase()
    databases.push(database)
    const { options } = database
    Object.assign(process.env, {
      DSH_SERVE_SESSION_PG_HOST: options.host, DSH_SERVE_SESSION_PG_PORT: String(options.port), DSH_SERVE_SESSION_PG_DATABASE: options.database,
      DSH_SERVE_SESSION_PG_USER: options.user, DSH_SERVE_SESSION_PG_PASSWORD: options.password,
    })
  }
  await import('./plugin.test.ts')
  after(async () => {
    // 确认真的走了 PG，不是悄悄用了文件
    let stored = 0
    for (const { db, drop } of databases) {
      stored += (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM client_api_conversations')).rows[0]?.n ?? 0
      await drop()
    }
    if (stored < 10) throw new Error('用例跑完，PG 里只有 ' + stored + ' 个会话')
  })
}
