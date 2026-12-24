import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkInputs, userAllowed, type DebugParamsConfig } from '../src/debug-params.ts'

const config = (over: Partial<DebugParamsConfig> = {}): DebugParamsConfig => ({
  enabled: true, users: ['test-1'], anyUser: false, allowCustom: false,
  fields: [{ key: 'user_id' }, { key: 'model' }, { key: 'language', options: [{ value: 'zh' }, { value: 'en' }] }], ...over,
})
const status = (inputs: unknown, over?: Partial<DebugParamsConfig>): number | undefined => {
  try { checkInputs(inputs, config(over)); return undefined } catch (e) { return (e as { status?: number }).status }
}

test('去空格，空值等于没填', () => {
  assert.deepEqual(checkInputs({ user_id: ' test-1 ', model: '  ', language: 'zh' }, config()), { user_id: 'test-1', language: 'zh' })
})

test('用户：默认只收名单里的，anyUser 放开', () => {
  assert.equal(status({ user_id: 'someone' }), 403)
  assert.equal(status({ user_id: 'someone' }, { anyUser: true }), undefined)
  assert.equal(userAllowed('test-1', config()), true)
  assert.equal(userAllowed('someone', config()), false)
})

test('自定义参数：默认不收；放开后校验名字，用户仍按名单', () => {
  assert.equal(status({ site: 'A' }), 400)
  assert.deepEqual(checkInputs({ site: 'A' }, config({ allowCustom: true })), { site: 'A' })
  for (const key of ['1a', 'a b', 'a:b', '中文', 'a\nb', '__proto__x', 'x'.repeat(65)]) assert.equal(status({ [key]: 'v' }, { allowCustom: true }), 400, key)
  assert.equal(status({ user_id: 'someone' }, { allowCustom: true, fields: [] }), 403)
  assert.equal(status(Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['k' + i, 'v'])), { allowCustom: true }), 400)
})

test('不合法的取值被拒', () => {
  for (const bad of [null, [], 'x', { language: 'fr' }, { model: 1 }, { model: 'a\nuser_id: b' }, { model: 'x'.repeat(501) }]) assert.equal(status(bad), 400)
})
