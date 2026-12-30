// 题目用的假业务插件：不用 dsh-serve/component，而是用自己的事件名发组件（沿用旧事件名的业务插件就是这样）
export const name = 'e2e-emit-component'

export function apply(ctx) {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'chunk' || frame.chunk.type !== 'text-delta' || !frame.chunk.text?.includes('看到')) return
    ctx.emit('my-app/component', { sessionId: agent.session.id, scene: 'ask', type: 'card', data: { a: 1 } })
  })
}
