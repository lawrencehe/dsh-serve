/**
 * 会话句柄、实时事件缓冲和进程内的写者登记。
 * 行为照 dsh 自带 JSONL 后端的 storage.ts（dsh-v0.4.0-rc.1，MIT），去掉了文件锁和半截尾巴修复。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import {
  assertContiguous, materializeAppendBatch, SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionHandleClosedError,
  SessionOwnershipLostError, SessionPersistenceNotFoundError, SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess, SessionHandle, SessionHandleAppendOptions, SessionHandleFlushOptions, SessionHandleReadOptions,
  SessionHandleReadResult, SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'

export interface HandleState {
  /** 下一条要写的 seq */
  cursor: number
  /** 库里是否已有这个会话 */
  materialized: boolean
  inheritedEventCount: SessionLogOffset
  /** 打开写时已读出并校验过的完整日志，给紧接着的第一次整份读用，用完即丢 */
  primed?: SessionEvent[] | undefined
}

/** 句柄用到的存储操作，由服务实现 */
export interface HandleStorage {
  /** answering：写完这一批后是否仍在回答中 */
  persistBatch(header: SessionHeader, events: readonly SessionEvent[], state: HandleState, writer: string, answering: boolean): Promise<void>
  renewWrite(id: SessionId, writer: string): Promise<boolean>
  releaseWrite(id: SessionId, writer: string): Promise<void>
  readEvents(header: SessionHeader, offset: number, length: number, signal?: AbortSignal): Promise<{ eventCount: number; events: SessionEvent[] } | undefined>
}

const toError = (e: unknown): Error => e instanceof Error ? e : new Error(String(e))

export class PgSessionHandle implements SessionHandle {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly access: SessionAccess
  readonly writer: string
  private readonly storage: HandleStorage
  private readonly tracker: Tracker
  private readonly state: HandleState
  private readonly batchDelayMs: number
  private chain: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined
  private observed = 0
  private buffered: SessionEvent[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private paused = false
  private draining: Promise<void> | undefined
  private lost = false
  /** 实时事件里已写到 turn/start、还没写到 turn/end */
  private inTurn = false
  /** 接入层要开始一轮了，turn/start 还没来 */
  private held = false

  constructor(init: {
    storage: HandleStorage; tracker: Tracker; header: SessionHeader; access: SessionAccess; state: HandleState; batchDelayMs: number; writer?: string
  }) {
    this.storage = init.storage
    this.tracker = init.tracker
    this.id = init.header.id
    this.header = init.header
    this.access = init.access
    this.state = init.state
    this.batchDelayMs = init.batchDelayMs
    this.writer = init.writer ?? randomUUID()
  }

  get inheritedEventCount(): SessionLogOffset { return this.state.inheritedEventCount }
  get closeCompletion(): Promise<void> | undefined { return this.closing }

  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    this.assertOpen('read')
    for (const [label, value] of [['offset', offset], ['length', length]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`read ${label} must be a non-negative safe integer, got ${String(value)}`)
    }
    options?.signal?.throwIfAborted()
    const primed = this.state.primed
    if (primed !== undefined && offset === 0 && length >= primed.length) {
      this.state.primed = undefined
      this.observed = Math.max(this.observed, primed.length)
      return { eventState: 'detached', events: primed }
    }
    if (this.tracker.pendingOf(this.id) !== undefined) return { eventState: 'detached', events: [] }
    const stored = await this.storage.readEvents(this.header, offset, length, options?.signal)
    if (stored === undefined) {
      // 创建者已关闭、从未落库的会话等于不存在
      throw new SessionPersistenceNotFoundError(this.id)
    }
    if (stored.eventCount < this.observed) {
      throw new Error(`session "${this.id}": stored log shrank below a previously observed prefix (${stored.eventCount} < ${this.observed})`)
    }
    this.observed = stored.eventCount
    return { eventState: 'detached', events: stored.events }
  }

  async append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    this.assertOpen('append')
    // 排队之前就校验并复制，保证校验过的就是写进去的
    const batch = materializeAppendBatch(events)
    return this.run('append', async () => {
      options?.signal?.throwIfAborted()
      await this.persist(batch)
    })
  }

  flush(options?: SessionHandleFlushOptions): Promise<void> {
    return this.run('flush', async () => {
      options?.signal?.throwIfAborted()
      if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
      // append 返回时已经提交，这里只需保证空会话也落库
      if (!this.state.materialized) await this.write([])
    })
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      let failure: unknown
      for (;;) {
        try {
          await this.drainLive()
        } catch (error) {
          failure = error
          break
        }
        await this.chain
        if (this.buffered.length === 0) break
      }
      await this.chain
      // 关闭时还占着（回答到一半就关）就放开；放不开也不影响关闭，到期后别的实例自然能接管
      if (this.held || this.inTurn) await this.releaseLease().catch(() => {})
      this.tracker.release(this, this.state.materialized)
      if (failure !== undefined) throw toError(failure)
    })()
  }

  [Symbol.asyncDispose](): Promise<void> { return this.close() }

  /**
   * 准备开始一轮回答：确认写入权还在，同时占住会话。返回 false 表示已被别的实例接管，这个句柄再也写不进去。
   * 恢复会话本身不占（工作台点开看也会恢复），所以由真正要提问的一方来调。
   */
  holdForTurn(): Promise<boolean> {
    return this.run('hold', async () => {
      if (this.access !== 'write' || this.lost) return false
      // 还没落库的新会话没有行可更新：落库那一批会带上占住的时间
      if (this.state.materialized && !await this.storage.renewWrite(this.id, this.writer)) {
        this.lost = true
        return false
      }
      this.held = true
      return true
    })
  }

  /** 这一轮没走到 turn/end 就结束了：不再占住。正常结束的在写 turn/end 时已经释放，这里什么都不做 */
  releaseTurn(): Promise<void> {
    return this.enqueueChain(async () => {
      if (!this.held) return
      this.held = false
      if (!this.inTurn) await this.releaseLease()
    })
  }

  /** 收下一条实时事件，最多攒 batchDelayMs 写一批 */
  enqueueLive(event: SessionEvent, onBackgroundFailure: (error: unknown) => void): void {
    this.buffered.push(structuredClone(event))
    if (this.timer !== undefined || this.paused) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.drainLive().catch(onBackgroundFailure)
    }, this.batchDelayMs)
  }

  /** 立刻写完缓冲；失败时按原顺序保留，等下一次 flush 或 close 重试 */
  drainLive(): Promise<void> {
    return this.draining ??= this.drain().finally(() => { this.draining = undefined })
  }

  private async drain(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.paused = false
    while (this.buffered.length > 0) {
      await this.enqueueChain(async () => {
        const batch = this.buffered.splice(0)
        try {
          await this.persist(materializeAppendBatch(batch), true)
        } catch (error) {
          this.buffered = batch.concat(this.buffered)
          this.paused = true
          throw error
        }
      })
    }
  }

  /** live：实时事件。只有它们决定是否在回答中；恢复会话时补写的收尾事件、fork 复制的前缀都不算 */
  private async persist(batch: readonly SessionEvent[], live = false): Promise<void> {
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (batch.length === 0) return
    assertContiguous(this.id, batch, this.state.cursor)
    await this.write(batch, live)
  }

  private async write(batch: readonly SessionEvent[], live = false): Promise<void> {
    if (this.lost) throw new SessionOwnershipLostError(this.id)
    let { inTurn, held } = this
    if (live) {
      for (const { type } of batch) {
        if (type === 'turn/start') inTurn = true
        else if (type === 'turn/end') inTurn = held = false
      }
    }
    try {
      await this.storage.persistBatch(this.header, batch, this.state, this.writer, inTurn || held)
    } catch (error) {
      if (error instanceof SessionOwnershipLostError) this.lost = true
      throw error
    }
    this.inTurn = inTurn
    this.held = held
    this.state.materialized = true
    this.state.cursor += batch.length
    this.state.primed = undefined
    this.observed = this.state.cursor
    this.tracker.materialized(this.id)
  }

  private async releaseLease(): Promise<void> {
    if (this.lost || !this.state.materialized) return
    await this.storage.releaseWrite(this.id, this.writer)
  }

  private enqueueChain<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op)
    this.chain = next.catch(() => {})
    return next
  }

  private async run<T>(operation: string, op: () => Promise<T>): Promise<T> {
    this.assertOpen(operation)
    return this.enqueueChain(async () => {
      this.assertOpen(operation)
      return op()
    })
  }

  private assertOpen(operation: string): void {
    if (this.closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
  }
}

export interface PendingSession { header: SessionHeader; revision: SessionPersistenceRevision; inheritedEventCount: SessionLogOffset }

/** 进程内登记：每个会话一个写者、全部打开的句柄、已创建但还没落库的会话 */
export class Tracker {
  private readonly open = new Set<PgSessionHandle>()
  /** null 表示已占位、句柄还在构造 */
  private readonly writers = new Map<SessionId, PgSessionHandle | null>()
  private readonly pending = new Map<SessionId, PendingSession>()
  private counter = 0

  registerCreated(header: SessionHeader, inheritedEventCount: SessionLogOffset): void {
    if (this.writers.has(header.id)) throw new SessionAlreadyExistsError(header.id)
    this.writers.set(header.id, null)
    this.pending.set(header.id, { header, inheritedEventCount, revision: `memory:${++this.counter}` as SessionPersistenceRevision })
  }

  claimWrite(id: SessionId): void {
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    this.writers.set(id, null)
  }

  releaseClaim(id: SessionId): void { this.writers.delete(id) }
  /** 登记了新会话、句柄还没建就失败了 */
  releaseCreated(id: SessionId): void {
    this.writers.delete(id)
    this.pending.delete(id)
  }
  pendingOf(id: SessionId): PendingSession | undefined { return this.pending.get(id) }
  pendingEntries(): [SessionId, PendingSession][] { return [...this.pending.entries()] }
  writerOf(id: SessionId): PgSessionHandle | undefined { return this.writers.get(id) ?? undefined }
  materialized(id: SessionId): void { this.pending.delete(id) }
  closeCompletion(id: SessionId): Promise<void> | undefined { return this.writers.get(id)?.closeCompletion }

  adopt(handle: PgSessionHandle): PgSessionHandle {
    this.open.add(handle)
    if (handle.access === 'write') this.writers.set(handle.id, handle)
    return handle
  }

  release(handle: PgSessionHandle, materialized: boolean): void {
    this.open.delete(handle)
    if (handle.access !== 'write') return
    this.writers.delete(handle.id)
    if (!materialized) this.pending.delete(handle.id)
  }

  /** 等这个会话在本进程的写句柄把收下的事件写完；正在关闭的等它关完 */
  async settleWriter(id: SessionId): Promise<void> {
    const writer = this.writers.get(id)
    if (!writer) return
    if (writer.closeCompletion === undefined) {
      try {
        await writer.drainLive()
        await writer.flush()
        return
      } catch (error) {
        if (!(error instanceof SessionHandleClosedError)) throw error
      }
    }
    await writer.closeCompletion
  }

  async flushAll(): Promise<void> {
    const errors: unknown[] = []
    await Promise.all([...this.writers.values()].map(async (writer) => {
      if (writer === null) return
      try {
        await writer.drainLive()
        await writer.flush()
      } catch (error) {
        // 正在关闭的句柄自己会写完
        if (!(error instanceof SessionHandleClosedError)) errors.push(error)
      }
    }))
    if (errors.length > 0) throw new AggregateError(errors, 'session-postgres flush failed')
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...this.open].map(handle => handle.close()))
    const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason as unknown] : [])
    if (errors.length > 0) throw new AggregateError(errors, 'session-postgres dispose failed')
  }

  /** dsh 不会替后端调 append：会话事件要自己接。返回的清理函数先摘监听，再写完并关闭全部句柄 */
  install(ctx: Context): () => Promise<void> {
    const { writers } = this
    const closeAll = (): Promise<void> => this.closeAll()
    return ctx.effect(function* () {
      yield closeAll
      yield ctx.on('session/event', (session: Session, event: SessionEvent) => {
        writers.get(session.id)?.enqueueLive(event, (error) => {
          ctx.logger.warn(`session-postgres: background write for session "${session.id}" failed (buffered events retained): ${String(error)}`)
        })
      })
      yield ctx.on('session/flush', (session: Session) => {
        const writer = writers.get(session.id)
        if (!writer) return undefined
        return (async () => {
          await writer.drainLive()
          await writer.flush()
        })()
      })
      yield ctx.on('session/disposed', (session: Session) => {
        writers.get(session.id)?.close().catch((error: unknown) => {
          ctx.logger.warn(`session-postgres: final drain for session "${session.id}" failed: ${String(error)}`)
        })
      })
    }, 'session-postgres live routing and open handles') as () => Promise<void>
  }
}
