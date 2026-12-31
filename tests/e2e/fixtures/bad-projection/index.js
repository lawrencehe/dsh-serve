// 题目用的假业务插件：照业务插件注册会话投影的写法，但故意犯一个真实出现过的错——
// 用 `字段: undefined` 清空可选字段。dsh 存投影缓存时整份校验，有这样的字段就整份拒写。
// 只有用户提问里带「坏投影」的会话才变坏，别的会话状态是合规的。
import * as z from 'zod'

export const name = 'e2e-bad-projection'
export const inject = ['sessionProjections']

const schema = z.object({ asked: z.number(), note: z.string().optional() })

export async function apply(ctx) {
  await ctx.sessionProjections.register({
    key: 'e2e.badProjection',
    stateVersion: 1,
    stateSchema: schema,
    init: () => ({ asked: 0 }),
    apply(state, event) {
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return state
      const text = event.data.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ')
      return text.includes('坏投影') ? { asked: state.asked + 1, note: undefined } : { ...state, asked: state.asked + 1 }
    },
    wire: { viewSchema: schema, view: (state) => state, summary: false },
  })
}
