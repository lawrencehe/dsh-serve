/**
 * 模型请求通道上的旁路观察：把 source 的每一片原样交给下游，只在旁边叫一声 onChunk，结束时叫一次 onEnd。
 *
 * 这是 metrics 里唯一「站在路上」的代码：它坏了，影响的是所有人的回答，而不是少记几行。所以：
 *   - 不改、不丢、不攒、不重排任何一片；source 的返回值、抛出的错误原样传下去（同一个对象）
 *   - 下游中途不要了（return / throw），source 一定被关掉，而且只关一次
 *   - onChunk / onEnd 自己出错只交给 onError，绝不影响流
 * 改这个文件之前先读 README「站在路上的那段代码」；改完 tests/passthrough.test.mjs 和 tests/e2e/metrics.mjs 必须全过。
 *
 * @param source  AsyncIterable 或 Iterable
 * @param hooks.wrap     (fn) => fn()：每次碰 source（next / return）都经过它，用来带上异步上下文；默认直接调
 * @param hooks.onChunk  (chunk) => void，同步
 * @param hooks.onEnd    ({ error }) => void，同步；正常结束、source 出错、下游中途不要了都会叫，且只叫一次
 * @param hooks.onError  (where, e) => void
 */
export async function* passThrough(source, { wrap = (fn) => fn(), onChunk, onEnd, onError } = {}) {
  const it = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()
  let ended = false, error
  try {
    for (;;) {
      let step
      try { step = await wrap(() => it.next()) } catch (e) { ended = true; error = e; throw e }
      if (step.done) { ended = true; return step.value }
      if (onChunk) { try { onChunk(step.value) } catch (e) { try { onError?.('chunk', e) } catch { /* 不影响流 */ } } }
      try { yield step.value } catch (e) { error = e; throw e }   // 下游用 throw() 塞进来的错
    }
  } finally {
    if (!ended) { try { await wrap(() => it.return?.()) } catch (e) { try { onError?.('return', e) } catch { /* 不影响流 */ } } }
    if (onEnd) { try { onEnd({ error }) } catch (e) { try { onError?.('end', e) } catch { /* 不影响流 */ } } }
  }
}
