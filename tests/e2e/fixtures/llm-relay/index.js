// 题目用的假业务插件：在处理 llm/stream 时自己再发一次模型请求（入口插件先分类再回答的写法）
//   提问含「转述」：不放行原请求，自己发一次（不带会话号），把内层的每一片原样交出去
//   提问含「先问」：自己先发一次、丢掉结果，再放行原请求
export const name = 'e2e-llm-relay'
export const inject = ['llm']

const lastUser = (messages) => (messages ?? []).filter((m) => m.role === 'user').flatMap((m) => m.content ?? []).map((p) => p.text ?? '').join('\n')

export function apply(ctx) {
  ctx.on('llm/stream', async function* (options, next) {
    const q = options.purpose || !options.sessionId ? '' : lastUser(options.messages)   // 自己发的那次不带会话号，直接放行
    const inner = () => ctx.llm.stream({ provider: options.provider, model: options.model, messages: options.messages, signal: options.signal })
    if (q.includes('转述')) { yield* inner(); return }
    if (q.includes('先问')) { for await (const _ of inner()) { /* 丢掉 */ } }
    yield* next()
  }, { global: true })
}
