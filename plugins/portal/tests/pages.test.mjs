import assert from 'node:assert/strict'
import test from 'node:test'
import { createPages, toPage } from '../lib/pages.js'

test('按分组排好，空分组不出现，认不出的分组归到其他', () => {
  const pages = createPages()
  pages.register({ path: '/b/', title: '乙', group: 'monitor', order: 20 })
  pages.register({ path: '/a/', title: '甲', group: 'monitor', order: 10 })
  pages.register({ path: 'https://example.com/x', title: '外部', group: '没有这个组' })
  assert.deepEqual(pages.groups().map((g) => [g.id, g.pages.map((p) => p.title)]), [['monitor', ['甲', '乙']], ['other', ['外部']]])
})

test('撤销后不再列出；同一地址重复登记只留最后一次，撤掉后一次前一次还在', () => {
  const pages = createPages()
  const first = pages.register({ path: '/a/', title: '旧' })
  const second = pages.register({ path: '/a/', title: '新' })
  const titles = () => pages.groups().flatMap((g) => g.pages.map((p) => p.title))
  assert.deepEqual(titles(), ['新'])
  second()
  assert.deepEqual(titles(), ['旧'])
  first()
  assert.deepEqual(titles(), [])
})

test('缺名称、地址不是本站路径或 http(s) 的不收', () => {
  assert.throws(() => toPage({ path: '/a/' }), /title/)
  for (const path of ['', 'a/', '//example.com', '/\\example.com', 'javascript:alert(1)']) assert.throws(() => toPage({ path, title: 'x' }), /path/, path)
})
