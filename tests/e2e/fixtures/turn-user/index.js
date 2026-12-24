// 题目用的假业务插件：照业务插件该有的写法，在工具执行时按会话取本轮用户
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'e2e-turn-user'
export const inject = ['tools']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'whoami',
    description: '返回本轮用户',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: '本轮用户[' + value.user + ']' + (value.inputs?.device_model ? '机型[' + value.inputs.device_model + ']' : '') + (value.inputs ? '字段[' + Object.keys(value.inputs).join() + ']' : '') }] },
    async execute(_args, exec) {
      await new Promise((resolve) => setTimeout(resolve, 500))   // 留出时间，让两个用户的调用重叠
      return { user: ctx.get('dshServeTurnUser')?.getUser(exec.agent.id) ?? '无', inputs: ctx.get('dshServeTurnUser')?.getInputs?.(exec.agent.id) ?? null }
    },
  }))
}
