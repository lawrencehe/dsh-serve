/**
 * 把业务插件发的组件整理成一条调试记录，并按 client-api 的规则判断它能不能下发。只有纯函数，不依赖 dsh。
 *
 * 规则与 plugins/client-api/src/protocol.ts 的 emittedComponent / parseComponent 相同。各插件单独安装，不能互相引用，
 * 所以这里另写一份；tests/record.test.ts 拿两边逐例对比，client-api 改了规则而这里没跟上时测试会失败。
 */

/** 会话记录里的事件名，网页端按它识别 */
export const RECORD_TYPE = 'plugin:dsh-serve/component'

export interface ComponentRecord {
  /** 插件给的 type 原样显示；不是字符串时转成文字 */
  type: string
  scene?: string
  data: unknown
  /** 本地浏览器展示进度时用的轮次。 */
  turn?: number
  /** 有值表示 client-api 不会下发，内容是原因 */
  problem?: string
  /** 会下发，但有内容对不上：多余字段被去掉、scene 无效、内容过长没有完整记录等 */
  notes?: string[]
}

export const RESERVED_EVENTS: ReadonlySet<string> = new Set([
  'message', 'message_end', 'message_replace', 'message_file', 'agent_message', 'agent_thought', 'agent_log',
  'error', 'ping', 'tts_message', 'tts_message_end', 'workflow_started', 'workflow_finished', 'workflow_paused',
  'node_started', 'node_finished', 'human_input_required',
])
const EVENT_NAME = /^[a-z][a-z0-9_]*$/
const FIELDS = new Set(['sessionId', 'type', 'scene', 'data'])

function typeProblem(type: unknown): string | undefined {
  if (typeof type !== 'string' || !type) return '缺少 type'
  if (!EVENT_NAME.test(type)) return 'type 不合法：只能用小写字母、数字、下划线，字母开头'
  if (RESERVED_EVENTS.has(type)) return 'type 与保留事件名冲突'
  return undefined
}

/** 整理一个组件。不抛错；data 先转一遍 JSON，记录的就是前端会收到的内容 */
export function toRecord(payload: Record<string, unknown>, maxDataChars: number): ComponentRecord {
  const { type, scene } = payload
  const notes: string[] = []
  let problem = typeProblem(type)
  let data: unknown = {}
  try {
    const json = JSON.stringify(payload.data)
    if (json !== undefined) {
      if (json.length > maxDataChars) {
        data = json.slice(0, maxDataChars)
        notes.push('data 共 ' + json.length + ' 个字符，这里只记录前 ' + maxDataChars + ' 个；下发给前端的是完整内容')
      } else data = JSON.parse(json)
    }
  } catch {
    problem ??= 'data 不能转成 JSON'
    data = null
  }
  const extra = Object.keys(payload).filter(k => !FIELDS.has(k))
  if (extra.length) notes.push('最外层多余的字段不会下发，要放进 data：' + extra.join('、'))
  const validScene = typeof scene === 'string' && scene !== ''
  if (!validScene) notes.push('没有有效的 scene，前端可能不知道怎么显示')
  return {
    type: typeof type === 'string' ? type : String(type),
    ...(validScene ? { scene } : {}),
    data,
    ...(problem ? { problem } : {}),
    ...(notes.length ? { notes } : {}),
  }
}
