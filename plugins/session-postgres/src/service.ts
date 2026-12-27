/** ctx.sessionPersistence 的 PostgreSQL 实现 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { SESSION_FORMAT_VERSION, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  assertStoredId, assertVersion, checkForkSource, materializeCreateHeader, SESSION_FORK_INHERITED_COUNT_MISMATCH, SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionOwnershipLostError, SessionPersistence,
  SessionPersistenceCorruptionError, SessionPersistenceNotFoundError, validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess, SessionDeletionReservation, SessionHandle, SessionPersistenceCapabilities, SessionPersistenceCreateOptions, SessionPersistenceListOptions, SessionPersistenceOpenOptions,
  SessionPersistenceRevision, SessionPersistenceSnapshot, SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import type { Gate } from './gate.ts'
import { PgSessionHandle, Tracker } from './handle.ts'
import type { HandleState } from './handle.ts'
import { SessionExistsError, WriterBusyError, WriterReplacedError } from './store.ts'
import type { PgStore, SessionRow } from './store.ts'

const revisionOf = (row: SessionRow): SessionPersistenceRevision => `pg:${row.incarnation}:${row.eventCount}` as SessionPersistenceRevision

function parseHeader(row: SessionRow): SessionHeader {
  let header: SessionHeader
  try {
    header = JSON.parse(row.header) as SessionHeader
  } catch (error) {
    throw new SessionPersistenceCorruptionError(`session "${row.id}": stored header is not valid JSON`, { cause: error })
  }
  assertVersion({ id: row.id as SessionId, version: header.version })
  assertStoredId(row.id as SessionId, header)
  return header
}

export class PgSessionPersistence extends SessionPersistence {
  private readonly store: PgStore
  private readonly gate: Gate
  private readonly tracker: Tracker
  private readonly batchDelayMs: number
  private readonly warn: (message: string) => void
  private readonly warned = new Set<string>()

  constructor(ctx: Context, store: PgStore, gate: Gate, tracker: Tracker, batchDelayMs: number, warn: (message: string) => void, storeRoot?: string) {
    // 库的固定标识：revision 由会话行的创建标识和条数组成，重启后不变，搜索索引凭它跨重启复用，不必每次重读全部会话
    super(ctx, storeRoot === undefined ? undefined : { kind: 'postgres', root: storeRoot })
    this.store = store
    this.gate = gate
    this.tracker = tracker
    this.batchDelayMs = batchDelayMs
    this.warn = warn
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    assertVersion(snapshot)
    const inherited = options?.inheritedEventCount
    if (snapshot.isSeeded ? inherited === undefined : (inherited ?? 0) !== 0) {
      throw new TypeError(`session "${snapshot.id}": isSeeded and inheritedEventCount do not match`)
    }
    const source = options?.parentSource
    if (source !== undefined) {
      const mismatch = checkForkSource(snapshot.id, snapshot, inherited, source)
      if (mismatch !== undefined) throw new HarnessError(mismatch, SESSION_FORK_INHERITED_COUNT_MISMATCH)
    }
    const inheritedEventCount = SessionLogOffset(inherited ?? 0)
    await this.gate.wait(options?.signal)
    if (this.tracker.pendingOf(snapshot.id) !== undefined || await this.store.get(snapshot.id) !== undefined) {
      throw new SessionAlreadyExistsError(snapshot.id)
    }
    options?.signal?.throwIfAborted()
    this.tracker.registerCreated(snapshot, inheritedEventCount)
    if (source === undefined) return this.adopt(snapshot, 'write', { cursor: 0, materialized: false, inheritedEventCount })
    // fork：父会话的前缀从库里取（dsh 0.4 起不再由调用方传），连同子会话自己的事件一次写完，再返回
    let prefix: readonly SessionEvent[]
    try {
      prefix = await this.forkPrefix(source.sessionId, source.endSeq, options?.signal)
    } catch (error) {
      this.tracker.releaseCreated(snapshot.id)
      throw error
    }
    const handle = this.adopt(snapshot, 'write', { cursor: 0, materialized: false, inheritedEventCount })
    try {
      const history = [...prefix, ...source.continuation]
      if (history.length === 0) await handle.flush(options)
      else await handle.append(history, options)
      return handle
    } catch (error) {
      await handle.close().catch((closeError: unknown) => {
        throw new AggregateError([error, closeError], 'Fork creation and handle cleanup failed')
      })
      throw error
    }
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    if (access === 'read') {
      await this.tracker.closeCompletion(id)?.catch(() => { /* 关闭失败由关闭方报告；读只看库里有什么 */ })
      const pending = this.tracker.pendingOf(id)
      if (pending !== undefined) {
        return this.adopt(pending.header, 'read', { cursor: 0, materialized: false, inheritedEventCount: pending.inheritedEventCount })
      }
      await this.gate.wait(options?.signal)
      const row = await this.store.get(id)
      options?.signal?.throwIfAborted()
      if (row === undefined) throw new SessionPersistenceNotFoundError(id)
      return this.adopt(parseHeader(row), 'read', { cursor: 0, materialized: true, inheritedEventCount: SessionLogOffset(row.inheritedEventCount) })
    }
    await this.gate.wait(options?.signal)
    this.tracker.claimWrite(id)
    try {
      const writer = randomUUID()
      // 先拿写入权再读，读到的就是续写的起点
      const row = await this.store.claim(id, writer)
      if (row === undefined) throw new SessionPersistenceNotFoundError(id)
      const header = parseHeader(row)
      const stored = await this.readEvents(header, 0, Number.MAX_SAFE_INTEGER, options?.signal)
      if (stored === undefined) throw new SessionPersistenceNotFoundError(id)
      return this.adopt(header, 'write', {
        cursor: stored.eventCount, materialized: true, inheritedEventCount: SessionLogOffset(row.inheritedEventCount), primed: stored.events,
      }, writer)
    } catch (error) {
      this.tracker.releaseClaim(id)
      // 上游自带后端在「别处正在写」时抛的就是它，工作台认得：历史照常显示，发消息时提示
      if (error instanceof WriterBusyError) throw new SessionAlreadyOwnedError(id)
      throw error
    }
  }

  flush(): Promise<void> { return this.tracker.flushAll() }

  /** 不支持 dsh 0.4 新增的永久删除：工作台上没有删除入口，和之前一样只能归档 */
  capabilities(): SessionPersistenceCapabilities { return { delete: false } }

  reserveDeletion(id: SessionId): Promise<SessionDeletionReservation> {
    return Promise.reject(new HarnessError(`Session "${id}" cannot be deleted: PostgreSQL Session persistence does not support deletion`, 'SESSION_DELETE_UNSUPPORTED'))
  }

  /**
   * 接入层在提问前调（不是上游接口，按方法名取用）：确认本实例仍持有这个会话的写入权，同时占住它，别的实例这期间接管不了。
   * 返回 false 表示写入权已经被接管，手里的 Agent 不能再用，要释放后重新恢复。
   */
  async holdForTurn(id: SessionId): Promise<boolean> {
    const handle = this.tracker.writerOf(id)
    if (handle === undefined || handle.closeCompletion !== undefined) return false
    return handle.holdForTurn()
  }

  /** 这一轮没有正常走完时调，不再占住；正常走完的已经随 turn/end 释放，调了也没有副作用 */
  async releaseTurn(id: SessionId): Promise<void> {
    await this.tracker.writerOf(id)?.releaseTurn()
  }

  renewWrite(id: SessionId, writer: string): Promise<boolean> { return this.store.renew(id, writer) }
  releaseWrite(id: SessionId, writer: string): Promise<void> { return this.store.release(id, writer) }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions): Promise<SessionPersistenceSnapshot | undefined> {
    options?.signal?.throwIfAborted()
    const pending = this.tracker.pendingOf(id)
    if (pending !== undefined) return { header: pending.header, revision: pending.revision }
    await this.gate.wait(options?.signal)
    const row = await this.store.get(id)
    options?.signal?.throwIfAborted()
    return row && this.snapshot(row)
  }

  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    options?.signal?.throwIfAborted()
    // dsh 的工作区登记表只在启动时 list 一次，失败了要重启 dsh 才恢复；所以首次就绪前一直等，不报错
    await this.gate.wait(options?.signal, true)
    // 先记下未落库的，再查库：查询期间落库的会话不会两边都漏
    const pending = this.tracker.pendingEntries()
    const rows = await this.store.list()
    options?.signal?.throwIfAborted()
    const result: SessionPersistenceSnapshot[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      seen.add(row.id)
      try {
        result.push(this.snapshot(row))
      } catch (error) {
        // 一条读不懂的会话不能让整个列表打不开；直接打开它时仍会报错
        if (!this.warned.has(row.id)) this.warn(`session-postgres: 列表跳过会话 ${row.id}：${String(error)}`)
        this.warned.add(row.id)
      }
    }
    for (const [id, entry] of pending) if (!seen.has(id)) result.push({ header: entry.header, revision: entry.revision })
    return result
  }

  /** 句柄写入的唯一入口。events 为空表示只落会话头 */
  async persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string, answering: boolean): Promise<void> {
    try {
      await this.store.append(header.id, writer, state.cursor, events.map(event => JSON.stringify(event)), state.materialized ? undefined : {
        id: header.id, workspace: header.cwd, header: JSON.stringify(header), formatVersion: SESSION_FORMAT_VERSION, inheritedEventCount: state.inheritedEventCount,
      }, answering)
    } catch (error) {
      if (error instanceof WriterReplacedError) throw new SessionOwnershipLostError(header.id)
      if (error instanceof SessionExistsError) throw new SessionAlreadyExistsError(header.id)
      throw error
    }
    // 落库成功才报；dsh 自己合并后通知搜索索引
    this.notifyFlushed(header.id)
  }

  /** 子会话继承的前缀。父会话在本进程有写句柄时，先等它把收下的事件写完 */
  private async forkPrefix(parentId: SessionId, endSeq: number, signal?: AbortSignal): Promise<readonly SessionEvent[]> {
    await this.tracker.settleWriter(parentId)
    signal?.throwIfAborted()
    const row = await this.store.get(parentId)
    const stored = row && await this.readEvents(parseHeader(row), 0, endSeq, signal)
    if (stored === undefined) throw new SessionPersistenceNotFoundError(parentId)
    if (endSeq > stored.eventCount) {
      throw new HarnessError(`Parent Session "${parentId}" is not persisted through ${endSeq} events`, 'SESSION_FORK_PREFIX_NOT_PERSISTED')
    }
    return stored.events
  }

  async readEvents(header: SessionHeader, offset: number, length: number, signal?: AbortSignal): Promise<{ eventCount: number; events: SessionEvent[] } | undefined> {
    const stored = await this.store.read(header.id, offset, length)
    signal?.throwIfAborted()
    if (stored === undefined) return undefined
    const expected = Math.max(0, Math.min(stored.eventCount - offset, length))
    if (stored.events.length !== expected || stored.events.some((e, i) => e.seq !== offset + i)) {
      throw new SessionPersistenceCorruptionError(`session "${header.id}": stored events are not contiguous`, {
        cause: new Error(`expected ${expected} events from seq ${offset}, got ${stored.events.length}`),
      })
    }
    const events: SessionEvent[] = []
    for (const row of stored.events) {
      let event: SessionEvent
      try {
        event = JSON.parse(row.data) as SessionEvent
      } catch (error) {
        throw new SessionPersistenceCorruptionError(`session "${header.id}": event ${row.seq} is not valid JSON`, { cause: error })
      }
      if (event.seq !== row.seq) {
        throw new SessionPersistenceCorruptionError(`session "${header.id}": row ${row.seq} holds event ${String(event.seq)}`, { cause: new Error('seq mismatch') })
      }
      events.push(event)
    }
    return { eventCount: stored.eventCount, events: validateStoredEvents(header, events) }
  }

  private snapshot(row: SessionRow): SessionPersistenceSnapshot {
    return { header: parseHeader(row), formatStatus: 'current', revision: revisionOf(row), eventCount: row.eventCount }
  }

  private adopt(header: SessionHeader, access: SessionAccess, state: HandleState, writer?: string): PgSessionHandle {
    return this.tracker.adopt(new PgSessionHandle({
      storage: this, tracker: this.tracker, header, access, state, batchDelayMs: this.batchDelayMs, ...writer === undefined ? {} : { writer },
    }))
  }
}
