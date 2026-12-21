/**
 * 启动闸门：连库、建表、导入在后台做，失败自动重试；没就绪前，用到库的操作在这里等。
 *
 * 为什么不等就绪了再提供服务：dsh 没有 sessionPersistence 时新建会话不报错，只存内存，重启就丢。
 * 对外接口往往比会话后端先就绪，所以服务必须先占住位置，让早到的请求等待或明确失败。
 */
export class Gate {
  private ready = false
  private stopped = false
  private lastError: Error | undefined
  private readonly deadline: number
  private readonly waiters = new Set<() => void>()
  private readonly running: Promise<void>
  private wake: (() => void) | undefined

  /** graceMs 内失败也继续等（给库一点恢复时间）；过了之后只要最近一次是失败的，就立刻报错 */
  constructor(init: () => Promise<void>, graceMs: number, onFailure: (error: Error, nextRetryMs: number) => void) {
    this.deadline = Date.now() + graceMs
    this.running = this.run(init, onFailure)
  }

  /** patient：不受宽限期限制，一直等到就绪 */
  async wait(signal?: AbortSignal, patient = false): Promise<void> {
    while (!this.ready) {
      signal?.throwIfAborted()
      if (this.stopped) throw new Error('session-postgres 正在停止')
      if (!patient && this.lastError && Date.now() >= this.deadline) {
        throw new Error('会话库不可用，这次操作没有执行：' + this.lastError.message, { cause: this.lastError })
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          this.waiters.delete(done)
          resolve()
        }
        const timer = patient ? undefined : setTimeout(done, Math.max(50, this.deadline - Date.now()))
        signal?.addEventListener('abort', done, { once: true })
        this.waiters.add(done)
      })
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.wake?.()
    this.notify()
    await this.running
  }

  private async run(init: () => Promise<void>, onFailure: (error: Error, nextRetryMs: number) => void): Promise<void> {
    for (let delay = 500; !this.stopped; delay = Math.min(delay * 2, 10_000)) {
      try {
        await init()
        this.ready = true
        this.notify()
        return
      } catch (error) {
        if (this.stopped) return
        this.lastError = error instanceof Error ? error : new Error(String(error))
        onFailure(this.lastError, delay)
        this.notify()
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay)
        this.wake = () => { clearTimeout(timer); resolve() }
      })
    }
  }

  private notify(): void { for (const waiter of [...this.waiters]) waiter() }
}
