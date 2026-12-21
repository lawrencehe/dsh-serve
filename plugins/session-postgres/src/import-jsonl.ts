/** 把 dsh 原来的 JSONL 会话搬进 PG。只读 JSONL，不改不删；PG 里已有的会话跳过，可以重复跑 */
import { randomUUID } from 'node:crypto'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { SessionExistsError } from './store.ts'
import type { PgStore } from './store.ts'

export interface ImportResult { imported: number; skipped: number; failed: { id: string; error: string }[] }

export async function importJsonl(source: Pick<SessionPersistence, 'list' | 'open'>, store: PgStore): Promise<ImportResult> {
  const result: ImportResult = { imported: 0, skipped: 0, failed: [] }
  const existing = new Set((await store.list()).map(row => row.id))
  for (const { header } of await source.list()) {
    if (existing.has(header.id)) { result.skipped += 1; continue }
    try {
      const reader = await source.open(header.id, 'read')
      try {
        const { events } = await reader.read()
        // 一个会话一个事务：要么整份在，要么没有，中断后重跑不会留半份
        await store.append(header.id, randomUUID(), 0, events.map(event => JSON.stringify(event)), {
          id: header.id, workspace: reader.header.cwd, header: JSON.stringify(reader.header),
          formatVersion: SESSION_FORMAT_VERSION, inheritedEventCount: reader.inheritedEventCount,
        })
        result.imported += 1
      } finally {
        await reader.close()
      }
    } catch (error) {
      if (error instanceof SessionExistsError) result.skipped += 1
      else result.failed.push({ id: header.id, error: String(error) })
    }
  }
  return result
}
