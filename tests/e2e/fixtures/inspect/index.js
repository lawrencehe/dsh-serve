// 题目用：从 dsh 进程里直接看状态，不经过被测的接口
export const name = 'e2e-inspect'
export const inject = ['webServer', 'agents', 'sessions']

export function apply(ctx) {
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const id = url.searchParams.get('id')
    let out
    try {
      if (url.pathname.endsWith('/live')) out = { live: !!ctx.agents.get(id) }
      else {   // /child：给会话 id 造一个子 agent 会话，写进日志后留在内存里
        const child = url.searchParams.get('child')
        const { agent } = await ctx.agents.create({ sessionId: child, meta: { cwd: url.searchParams.get('cwd'), origin: 'subagent', parentSession: id, delegationDepth: 1 }, agentOptions: {}, setup: async () => {} })
        await ctx.sessions.flush(agent.session)
        out = { child }
      }
    } catch (e) { out = { error: String(e?.stack ?? e) } }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out))
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/e2e-inspect', auth: 'anonymous', handler }), 'e2e-inspect')
}
