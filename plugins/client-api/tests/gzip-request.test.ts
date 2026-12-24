import assert from 'node:assert/strict'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import { gzipFetch, installGzipRequest, urlMatcher } from '../src/gzip-request.ts'

const URLS = ['https://llm.example.com/openai/v1']
const unzip = (body: unknown) => gunzipSync(body as Uint8Array).toString()
const json = { 'content-type': 'application/json' }
/** 记下真正发出去的请求 */
function spy() {
  const calls: { input: unknown; init?: RequestInit }[] = []
  const next = (async (input: unknown, init?: RequestInit) => { calls.push({ input, init }); return new Response('ok') }) as typeof fetch
  return { calls, next }
}

test('地址按来源和整段路径匹配', () => {
  const m = urlMatcher(URLS)
  assert.ok(m('https://llm.example.com/openai/v1/chat/completions?x=1'))
  assert.ok(m('https://llm.example.com/openai/v1'))
  for (const u of ['https://llm.example.com/openai/v10/x', 'https://llm.example.com/other', 'http://llm.example.com/openai/v1/x', 'https://llm.example.com.evil.com/openai/v1/x', '/openai/v1/x']) assert.equal(m(u), false, u)
  assert.ok(urlMatcher(['https://llm.example.com/'])('https://llm.example.com/any'))
  assert.throws(() => urlMatcher(['llm.example.com']))
  assert.throws(() => urlMatcher(['ftp://llm.example.com']))
})

test('命中的请求只换正文；鉴权头、中断信号原样，过时的长度去掉', async () => {
  const { calls, next } = spy(), signal = new AbortController().signal
  await gzipFetch(next, urlMatcher(URLS))(URLS[0] + '/chat/completions', { method: 'POST', body: '{"m":"你好"}', signal, headers: { ...json, authorization: 'Bearer k', 'content-length': '14' } })
  const init = calls[0]!.init!, headers = new Headers(init.headers)
  assert.equal(unzip(init.body), '{"m":"你好"}'); assert.equal(headers.get('content-encoding'), 'gzip'); assert.equal(init.signal, signal); assert.equal(init.method, 'POST')
  assert.equal(headers.get('authorization'), 'Bearer k'); assert.equal(headers.has('content-length'), false)
})

test('其他地址、非 JSON、非字符串正文、已经压缩过、没有正文：连参数对象都不换', async () => {
  const { calls, next } = spy(), f = gzipFetch(next, urlMatcher(URLS)), hit = URLS[0] + '/x'
  const cases: [string, RequestInit | undefined][] = [
    ['https://other.example.com/x', { method: 'POST', body: '{"m":"你好"}', headers: json }],
    [hit, { method: 'POST', body: '你好', headers: { 'content-type': 'text/plain' } }],
    [hit, { method: 'POST', body: Buffer.from('{"m":"你好"}'), headers: json }],
    [hit, { method: 'POST', body: '{"m":"你好"}', headers: { ...json, 'content-encoding': 'br' } }],
    [hit, undefined],
  ]
  for (const [u, init] of cases) await f(u, init)
  assert.deepEqual(calls.map((c) => c.init), cases.map((c) => c[1]))
  calls.forEach((c, i) => assert.equal(c.init, cases[i]![1]))
})

test('没配地址不碰全局 fetch；卸载后恢复，被别人又包了一层时不再改请求', async (t) => {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const { calls, next } = spy()
  globalThis.fetch = next
  let undo = () => {}
  const ctx = { effect: (f: () => () => void) => { undo = f() } } as unknown as Context
  installGzipRequest(ctx, []); assert.equal(globalThis.fetch, next)
  installGzipRequest(ctx, URLS); assert.notEqual(globalThis.fetch, next)
  undo(); assert.equal(globalThis.fetch, next)

  installGzipRequest(ctx, URLS)
  const inner = globalThis.fetch, outer = ((i: string, init?: RequestInit) => inner(i, init)) as typeof fetch
  globalThis.fetch = outer; undo()
  assert.equal(globalThis.fetch, outer)
  await fetch(URLS[0] + '/x', { method: 'POST', body: '{"m":"你好"}', headers: json })
  assert.equal(calls.at(-1)!.init!.body, '{"m":"你好"}')
})

test('正文里的特殊字符和大正文解压后一字不差；已中断的请求照常报中断', async () => {
  const { calls, next } = spy(), f = gzipFetch(next, urlMatcher(URLS))
  const body = JSON.stringify({ 键: '泵车 😀 "引号" ' + String.fromCharCode(92, 10, 0x2028), big: 'or# 9=1 '.repeat(200000) })
  await f(URLS[0] + '/x', { method: 'POST', body, headers: json })
  assert.equal(unzip(calls[0]!.init!.body), body)
  const aborted = gzipFetch(globalThis.fetch, urlMatcher(URLS))
  await assert.rejects(aborted(URLS[0] + '/x', { method: 'POST', body, headers: json, signal: AbortSignal.abort() }), { name: 'AbortError' })
})
