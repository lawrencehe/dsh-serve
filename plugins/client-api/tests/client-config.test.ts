import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkPatch, FIELDS, Rejected, warningsOf } from '../src/client-config.ts'
import { PAGE } from '../src/client-config-page.ts'
import { Config } from '../src/index.ts'

const PRESETS = [{ id: 'entry' }, { id: 'bad', broken: '在等某个服务' }]
const refused = (patch: unknown, message: RegExp, presets: typeof PRESETS | null = PRESETS): void => {
  assert.throws(() => checkPatch(patch, presets), (e: unknown) => e instanceof Rejected && e.status === 400 && message.test(e.message))
}

test('FIELDS 里的每一项都声明成了可在线修改，否则保存会失败', () => {
  const dict = (Config as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }).dict
  for (const { key } of FIELDS) assert.equal(dict[key]?.meta.volatile, true, key)
})

test('checkPatch：只收列出的项，去空白、去重', () => {
  assert.deepEqual(checkPatch({ agentPreset: ' entry ', contextKeys: ['a', ' a ', '', 'b.c'] }, PRESETS), { agentPreset: 'entry', contextKeys: ['a', 'b.c'] })
  refused({ apiKeyEnv: 'X' }, /不能在这里改/)
  refused({}, /没有要改的内容/)
  refused([], /必须是对象/)
})

test('checkPatch：预设要存在且可用；没有预设服务时不核对；可以清空', () => {
  refused({ agentPreset: 'nope' }, /没有这个预设/)
  refused({ agentPreset: 'bad' }, /不可用：在等某个服务/)
  assert.deepEqual(checkPatch({ agentPreset: 'nope' }, null), { agentPreset: 'nope' })
  assert.deepEqual(checkPatch({ agentPreset: '' }, PRESETS), { agentPreset: '' })
})

test('checkPatch：事件名要带斜杠；自带的那个去掉，免得同一个组件发两次', () => {
  assert.deepEqual(checkPatch({ componentEventAliases: ['my-app/component', 'dsh-serve/component'] }, PRESETS), { componentEventAliases: ['my-app/component'] })
  refused({ componentEventAliases: ['component'] }, /格式不对/)
  refused({ componentEventAliases: 'my-app/component' }, /必须是一组文字/)
  refused({ contextKeys: ['a\nb'] }, /格式不对/)
  refused({ contextKeys: Array.from({ length: 51 }, (_, i) => 'k' + i) }, /最多 50 项/)
})

test('warningsOf：预设没选、不存在、不可用都要提醒', () => {
  assert.deepEqual(warningsOf('entry', PRESETS), [])
  assert.match(warningsOf('', PRESETS)[0]!, /没有选预设模式/)
  assert.match(warningsOf('nope', PRESETS)[0]!, /不存在/)
  assert.match(warningsOf('bad', PRESETS)[0]!, /在等某个服务/)
})

test('页面里的脚本语法正确，且不把数据当 HTML 拼', () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(PAGE)![1]!
  assert.doesNotThrow(() => new Function(script))
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/)
})
