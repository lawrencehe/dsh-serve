/** 上游对每个会话后端的契约测试（原样）：能力和自带的 JSONL 后端一致 */
import { afterAll, describe } from 'vitest'
import { admin, dropSchemas, freshSchema, hasPg, mount, mountProvider } from './support.ts'
import { runPersistenceContract } from './upstream/contract.ts'
import { runLiveWritePathContract } from './upstream/live-write-contract.ts'

describe.skipIf(!hasPg)('upstream', () => {
  afterAll(async () => { await dropSchemas(); await admin.end() })

  runPersistenceContract('postgres', async () => {
    const schema = freshSchema()
    const { ctx, provider } = await mountProvider(schema)
    return {
      context: ctx,
      persistence: ctx.sessionPersistence,
      dispose: async () => { await provider.dispose(); await ctx.fiber.dispose() },
      reopen: async () => {
        const again = await mount(schema)
        return { persistence: again.sessionPersistence, dispose: async () => { await again.fiber.dispose() } }
      },
    }
  })

  runLiveWritePathContract('postgres', 200, async () => {
    const schema = freshSchema()
    return { ctx: await mount(schema), remount: () => mount(schema) }
  })
})
