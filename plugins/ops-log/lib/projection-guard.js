/**
 * 会话投影守卫。**这段代码站在主流程上**：装上以后，每个会话的每条事件、每个投影的折叠结果都经过 clean()。
 * 它出错影响的是所有会话，所以单独一个文件、保持很小；要改先补题目，改完跑
 *   node --test plugins/ops-log/tests/projection-guard.test.mjs  和  tests/e2e/ops-log.mjs 第 3b 节。
 *
 * 为什么要有它：dsh 把一个会话的全部投影状态打成一份存盘，存之前整体校验是不是纯 JSON。
 * 任何一个插件的状态里有值为 undefined 的字段，整份拒写，这个会话的标题和列表信息落不了盘，
 * dsh 重启后它从工作台的会话列表里消失；同一入口下所有会话都受影响，而回答照常、表面上看不出来。
 * 守卫在每个投影的 init / apply 出口把这类键去掉（JSON 往返本来也会丢掉它们，含义不变），并报告是哪个投影的哪个字段。
 */

/**
 * 去掉值为 undefined 的键（含嵌套的普通对象和数组里的对象）。没有这类键时返回原对象，不产生新对象。
 * seen：已经确认干净的对象，下次遇到直接跳过——状态是不可变更新的，没变的子树还是原来那个对象。
 * found(path)：每发现一处调一次，path 形如 view.followups。
 */
export function clean(value, seen, found, path = '') {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  const proto = Object.getPrototypeOf(value)
  const list = Array.isArray(value)
  // 只处理普通对象和数组；Map、Date、类实例等原样放过（它们不合规，但不归这里管，上游会报）
  if (!list && proto !== Object.prototype && proto !== null) return value
  let out
  for (const key of Object.keys(value)) {
    const item = value[key]
    if (item === undefined && !list) {
      found(path + key)
      out ??= { ...value }
      delete out[key]
      continue
    }
    const next = clean(item, seen, found, list ? path : path + key + '.')
    if (next !== item) { out ??= list ? [...value] : { ...value }; out[key] = next }
  }
  const result = out ?? value
  seen.add(result)
  return result
}

/**
 * 给一个投影定义套上守卫，返回新的定义（只换 init 和 apply）。
 * report(key, path)：发现不合规字段时调；守卫自己出错时调 report(key, null, error)，并原样交出原函数的结果。
 * 原函数抛的错原样抛出（上游对它有自己的处理）。
 */
export function guardDefinition(definition, report, seen = new WeakSet()) {
  if (!definition || typeof definition.apply !== 'function' || definition.stateVersion === undefined) return definition
  const key = definition.key
  const tidy = (state) => {
    try { return clean(state, seen, (path) => report(key, path)) } catch (error) { try { report(key, null, error) } catch {} return state }
  }
  const { init, apply } = definition
  return {
    ...definition,
    ...(typeof init === 'function' ? { init: (...args) => tidy(init(...args)) } : {}),
    apply: (state, event) => { const next = apply(state, event); return next === state ? state : tidy(next) },
  }
}

/**
 * 把守卫装到 sessionData 服务上：之后注册的每个要存盘的状态都经过 guardDefinition。返回卸下的函数。
 * 装之前已经注册的包不到（dsh 自带的投影比插件先注册，它们是合规的）。
 */
export function installGuard(sessionData, report) {
  const seen = new WeakSet()
  const original = sessionData.register
  if (typeof original !== 'function') throw new Error('sessionData.register 不是函数，上游接口变了')
  const guarded = function (registration, ...rest) {
    let wrapped = registration
    try { wrapped = guardDefinition(registration, report, seen) } catch (error) { try { report(registration?.key, null, error) } catch {} }
    return original.call(this, wrapped, ...rest)
  }
  sessionData.register = guarded
  return () => { if (sessionData.register === guarded) sessionData.register = original }
}
