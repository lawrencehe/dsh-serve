// 题目用的假业务插件：在工具里用公共的写日志接口记日志（业务插件该有的写法：用的时候现取，没有就算了）
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'e2e-log-user'
export const inject = ['tools']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'whoami',
    description: '返回本轮用户',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: '日志服务[' + value.log + ']' }] },
    async execute(_args, exec) {
      const service = ctx.get('dshServeLog')
      const log = service?.logger('e2e-biz', 'tool').with({ sessionId: exec.agent.id })
      log?.debug('tool.detail', { hidden: 'DEBUG-MARK' })
      log?.info('tool.start', { apiKey: 'LEAKCHECK-field', note: 'token=LEAKCHECK-text' })
      await new Promise((resolve) => setTimeout(resolve, 500))   // 留出时间，让两个用户的调用重叠
      log?.error('tool.failed', { error: new Error('假的外部接口连不上', { cause: { code: 'ECONNREFUSED' } }), big: 'x'.repeat(100_000), list: Array(1000).fill('y'.repeat(500)) })
      return { log: service ? '有' : '无' }
    },
  }))
}
