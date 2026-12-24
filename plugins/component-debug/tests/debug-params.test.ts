import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collect, createStore, customOf, optionsOf, reusable, summarize, type Catalog } from '../src/debug-params.ts'

const catalog: Catalog = {
  enabled: true, users: ['test-1'], allowCustom: true,
  fields: [{ key: 'user_id', label: '用户' }, { key: 'model', label: '机型' }, { key: 'language', label: '语种', options: [{ value: 'zh', label: '中文' }] }],
}

test('用户：有名单时是下拉，放开时自己填', () => {
  assert.deepEqual(optionsOf(catalog.fields[0]!, catalog), [{ value: 'test-1' }])
  assert.equal(optionsOf(catalog.fields[0]!, { ...catalog, anyUser: true }), undefined)
})

test('摘要按清单顺序，自定义的在后', () => {
  assert.equal(summarize({ site: 'A', language: 'zh', user_id: 'test-1' }, catalog), '用户：test-1 · 语种：中文 · site：A')
  assert.deepEqual(customOf({ site: 'A', model: 'M' }, catalog), [{ key: 'site', value: 'A' }])
})

test('表单合成参数：空行忽略，名字不对或重复给出原因', () => {
  assert.deepEqual(collect({ model: ' M ', language: '' }, [{ key: '', value: '' }, { key: ' site ', value: 'A' }, { key: 'b', value: '' }], catalog), { model: 'M', site: 'A' })
  assert.match(collect({}, [{ key: '工地', value: 'A' }], catalog) as string, /字母开头/)
  assert.match(collect({}, [{ key: 'model', value: 'A' }], catalog) as string, /重复/)
  assert.match(collect({}, [{ key: 'a', value: '1' }, { key: 'a', value: '2' }], catalog) as string, /重复/)
})

test('上次的参数只留现在还能用的', () => {
  const last = { user_id: 'gone', model: 'M', language: 'fr', site: 'A' }
  assert.deepEqual(reusable(last, catalog), { model: 'M', site: 'A' })
  assert.deepEqual(reusable(last, { ...catalog, allowCustom: false, anyUser: true }), { user_id: 'gone', model: 'M' })
})

test('接口不存在（返回网页）时当作没开；保存失败把原因带回来', async () => {
  const html = createStore(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }))
  await html.loadCatalog()
  assert.equal(html.catalog(), undefined)
  const refused = createStore(async () => Response.json({ message: '不行' }, { status: 409 }))
  assert.equal(await refused.save('s', {}), '不行')
})
