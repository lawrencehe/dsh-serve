import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig, parseInstanceUrls } from '../src/config.ts'
import {
  RouteCache, bearerMatches, capacityStatus, forwardHeaders, instanceBase, isClientApiPath, isInactive, isStaticPath, logPath, seenDue, userIdOf,
  type InstanceLoad,
} from '../src/logic.ts'

test('Bearer key：常量时间比较，大小写不敏感的前缀，空 key 一律拒绝', () => {
  assert.equal(bearerMatches('Bearer abc', 'abc'), true)
  assert.equal(bearerMatches('bearer   abc ', 'abc'), true)
  assert.equal(bearerMatches('Bearer abcd', 'abc'), false)
  assert.equal(bearerMatches('abc', 'abc'), false)
  assert.equal(bearerMatches(undefined, 'abc'), false)
  assert.equal(bearerMatches('Bearer ', ''), false)
  assert.equal(bearerMatches('Bearer x', ''), false)
})

test('X-User-Id：没有为空串，重复、过长、控制字符都不合法', () => {
  assert.deepEqual(userIdOf({}), { user: '' })
  assert.deepEqual(userIdOf({ 'x-user-id': ' u1 ' }), { user: 'u1' })
  assert.ok('invalid' in userIdOf({ 'x-user-id': ['a', 'b'] as unknown as string }))
  assert.ok('invalid' in userIdOf({ 'x-user-id': 'x'.repeat(257) }))
  assert.ok('invalid' in userIdOf({ 'x-user-id': 'a\tb' }))
  assert.deepEqual(userIdOf({ 'x-user-id': '用户-1_A' }), { user: '用户-1_A' })
})

test('路由缓存核对：正在迁移的删掉，换了实例的换成新的，其余不动', () => {
  const cache = new RouteCache(1000)
  for (const u of ['stay', 'moving', 'moved']) cache.set(u, 'dsh-0', 0, 0)
  cache.reconcile([
    { user: 'stay', instance: 'dsh-0', state: 'active' }, { user: 'moving', instance: 'dsh-0', state: 'moving' },
    { user: 'moved', instance: 'dsh-1', state: 'active' }, { user: 'other', instance: 'dsh-1', state: 'active' },
  ], 5000)
  assert.equal(cache.get('stay', 5000)?.route.instance, 'dsh-0')
  assert.equal(cache.get('stay', 5000)?.fresh, false)
  assert.equal(cache.get('moving', 5000), undefined)
  assert.equal(cache.get('moved', 5000)?.route.instance, 'dsh-1')
  assert.equal(cache.get('other', 5000), undefined)
})

test('只有 GET /v1/parameters 和 /v1/info 可以不带用户', () => {
  assert.equal(isStaticPath('GET', '/v1/parameters?user=x'), true)
  assert.equal(isStaticPath('GET', '/v1/info/'), true)
  assert.equal(isStaticPath('POST', '/v1/info'), false)
  assert.equal(isStaticPath('GET', '/v1/conversations'), false)
  assert.equal(isStaticPath('GET', '/v1/info-x'), false)
  assert.equal(isClientApiPath('/v1/chat-messages'), true)
  assert.equal(isClientApiPath('/v10'), false)
  assert.equal(isClientApiPath('/api/x'), false)
  assert.equal(logPath('/v1/messages?user=u&conversation_id=c'), '/v1/messages')
})

test('实例地址：固定地址表优先，其次模板', () => {
  assert.equal(instanceBase('dsh-0', 'http://{instance}.h.ns.svc:3080', {}), 'http://dsh-0.h.ns.svc:3080')
  assert.equal(instanceBase('dsh-0', 'http://{instance}.h:1', { 'dsh-0': 'http://svc:80' }), 'http://svc:80')
  assert.equal(instanceBase('dsh-1', '', { 'dsh-0': 'http://svc:80' }), undefined)
  assert.deepEqual(parseInstanceUrls('{"a":"http://x:1/"}'), { a: 'http://x:1' })
  assert.throws(() => parseInstanceUrls('{"a":"ftp://x"}'))
  assert.throws(() => parseInstanceUrls('[1]'))
})

const load = (instance: string, state: InstanceLoad['state'], capacity: number, active: number): InstanceLoad => ({ instance, state, capacity, active, total: active })

test('容量：剩余低于比例预警，剩余为 0 为满，没有 open 实例单独报；超容量的实例不抵别的实例的空位', () => {
  assert.equal(capacityStatus([load('a', 'open', 100, 50), load('b', 'open', 100, 50)], 0.2).level, 'ok')
  assert.equal(capacityStatus([load('a', 'open', 100, 85), load('b', 'open', 100, 85)], 0.2).level, 'low')   // 剩 30 < 40
  assert.equal(capacityStatus([load('a', 'open', 100, 80), load('b', 'open', 100, 80)], 0.2).level, 'ok')    // 剩 40 不低于 40
  assert.equal(capacityStatus([load('a', 'open', 100, 100), load('b', 'open', 100, 130)], 0.2).level, 'full')
  const mixed = capacityStatus([load('a', 'open', 100, 150), load('b', 'open', 100, 10)], 0.2)
  assert.equal(mixed.remaining, 90)
  assert.equal(capacityStatus([load('a', 'closed', 100, 0)], 0.2).level, 'none')
  // closed / draining 的实例不算进总容量
  assert.equal(capacityStatus([load('a', 'open', 10, 9), load('b', 'closed', 1000, 0)], 0.2).level, 'low')
  // 比例可配：0 表示只在满的时候告警
  assert.equal(capacityStatus([load('a', 'open', 100, 99)], 0).level, 'ok')
})

test('缓存：过期后仍可取到（库不可用时用），标记为不新鲜；超出上限丢最久没用的', () => {
  const c = new RouteCache(1000, 2)
  c.set('u1', 'a', 0, 0)
  assert.deepEqual(c.get('u1', 500)?.fresh, true)
  assert.deepEqual(c.get('u1', 1500)?.fresh, false)
  assert.equal(c.get('u1', 1500)?.route.instance, 'a')
  c.set('u2', 'b', 0, 0)
  c.get('u1', 0)            // u1 最近用过
  c.set('u3', 'c', 0, 0)    // 挤掉 u2
  assert.equal(c.get('u2', 0), undefined)
  assert.equal(c.get('u1', 0)?.route.instance, 'a')
  assert.equal(c.size, 2)
  c.delete('u1')
  assert.equal(c.get('u1', 0), undefined)
})

test('last_seen_at 低频写、活跃天数判断', () => {
  assert.equal(seenDue(0, 3_599_000, 3600), false)
  assert.equal(seenDue(0, 3_600_000, 3600), true)
  assert.equal(seenDue(0, 0, 0), true)
  const day = 86_400_000
  assert.equal(isInactive(0, 30 * day, 30), false)
  assert.equal(isInactive(0, 30 * day + 1, 30), true)
})

test('转发头：去掉逐跳头和 Connection 点名的头，保留重复头，Host 换成上游', () => {
  const raw = ['Host', 'router:8080', 'Authorization', 'Bearer k', 'Connection', 'keep-alive, X-Drop', 'X-Drop', '1', 'Transfer-Encoding', 'chunked', 'X-User-Id', 'u', 'Cookie', 'a', 'Cookie', 'b', 'Keep-Alive', 'timeout=5']
  assert.deepEqual(forwardHeaders(raw, 'dsh-0:3080'), ['Authorization', 'Bearer k', 'X-User-Id', 'u', 'Cookie', 'a', 'Cookie', 'b', 'Host', 'dsh-0:3080'])
  assert.deepEqual(forwardHeaders(['Content-Type', 'text/event-stream', 'Transfer-Encoding', 'chunked', 'Set-Cookie', 'a', 'Set-Cookie', 'b']), ['Content-Type', 'text/event-stream', 'Set-Cookie', 'a', 'Set-Cookie', 'b'])
})

const baseEnv = { DSH_SERVE_CLIENT_API_KEY: 'k', DSH_SERVE_SESSION_PG_HOST: 'db', DSH_SERVE_SESSION_PG_USER: 'u', DSH_SERVE_SESSION_PG_PASSWORD: 'p', DSH_SERVE_ROUTER_INSTANCE_URL: 'http://{instance}.h:3080' }

test('配置：默认值、必填项、三个已定的可配项', () => {
  const c = loadConfig(baseEnv)
  assert.equal(c.alertRatio, 0.2)
  assert.equal(c.activeDays, 30)
  assert.equal(c.reassignInactive, false)
  assert.equal(c.pg.database, 'dsh_serve')
  // Node http 服务端：不截断长时间上传（默认 300 秒会截断，见 docs/DSH-Serve.md）
  assert.equal(c.requestTimeoutMs, 0)
  // /readyz 只读后台探库结果：探测超时要小于 K8S 就绪探针的默认 1 秒以外的间隔，且有上限
  assert.deepEqual([c.probeSeconds, c.probeTimeoutMs], [5, 2000])
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_PROBE_TIMEOUT_MS: '50' }), /PROBE_TIMEOUT_MS/)
  assert.ok(c.keepAliveTimeoutMs > 5000)
  const c2 = loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_ALERT_RATIO: '0.3', DSH_SERVE_ROUTER_ACTIVE_DAYS: '7', DSH_SERVE_ROUTER_REASSIGN_INACTIVE: '1' })
  assert.deepEqual([c2.alertRatio, c2.activeDays, c2.reassignInactive], [0.3, 7, true])
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_CLIENT_API_KEY: '' }), /DSH_SERVE_CLIENT_API_KEY/)
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_CLIENT_API_KEY: 'a\nb' }), /换行/)
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_INSTANCE_URL: '' }), /INSTANCE_URL/)
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_INSTANCE_URL: 'http://fixed:1' }), /\{instance\}/)
  assert.throws(() => loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_ALERT_RATIO: '20' }), /ALERT_RATIO/)
  assert.doesNotThrow(() => loadConfig({ ...baseEnv, DSH_SERVE_ROUTER_INSTANCE_URL: '', DSH_SERVE_ROUTER_INSTANCE_URLS: '{"dsh-0":"http://svc:80"}' }))
  // 管理脚本不要求 key 和实例地址
  assert.doesNotThrow(() => loadConfig({ ...baseEnv, DSH_SERVE_CLIENT_API_KEY: '', DSH_SERVE_ROUTER_INSTANCE_URL: '' }, { forAdmin: true }))
})
