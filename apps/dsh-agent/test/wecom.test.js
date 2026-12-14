import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseQuestion, formatMetrics, bindGroup, sendAlert } from '../src/wecom.js'

test('group questions are bounded, default to business, and never execute arbitrary requests', () => {
  assert.deepEqual(parseQuestion('帮我查最近15分钟小程序的 P95、P99 和错误率？'), {
    audience: 'miniapp',
    window_minutes: 15,
    scope: 'summary',
  })
  assert.equal(parseQuestion('P99').audience, 'business')
  assert.deepEqual(parseQuestion('全服务 各接口 60分钟 第2页'), {
    audience: 'all',
    scope: 'by_endpoint',
    window_minutes: 60,
    offset: 25,
  })
  assert.deepEqual(parseQuestion('管理端 5分钟 接口 GET /users/{id}'), {
    audience: 'admin',
    scope: 'endpoint',
    endpoint: 'GET /users/{id}',
    window_minutes: 5,
  })
  for (const q of [
    '审批',
    'redis flushall',
    '查询10分钟P99',
    'pg 各接口',
    '重启服务',
    'P99 https://example.org',
    'redis pg',
    'P99 第2页',
    '接口 GET /user?key=x',
  ])
    assert.equal(parseQuestion(q), null, q)
})
test('reply distinguishes no samples, 4xx and 5xx, database probes and missing gauges', () => {
  const summary = {
    audience: 'all',
    window_minutes: 5,
    items: [
      {
        requests: 10,
        qps: 0.033,
        errors_4xx: 2,
        errors_5xx: 1,
        error_rate_pct: 10,
        p95_ms: 2.123,
        p99_ms: 4.567,
        extra: 'not public',
      },
    ],
  }
  const reply = formatMetrics(summary)
  for (const part of ['P95 2.12', 'P99 4.57', '4xx 2', '5xx 1', '10%']) assert.ok(reply.includes(part), reply)
  assert.doesNotMatch(reply, /not public/)
  assert.match(formatMetrics({ ...summary, items: [{ requests: 0 }] }), /无请求/)
  assert.match(
    formatMetrics({
      ...summary,
      audience: 'redis',
      items: [{ probes: 7, failures: 0, connections_avg: null }],
    }),
    /探测.*7[\s\S]*连接 —/,
  )
  assert.doesNotMatch(formatMetrics({ ...summary, items: [{ requests: 1, p99_ms: 'secret' }] }), /secret/)
})
test('only text in pinned group can run metrics, failures are redacted', async () => {
  let handler,
    route,
    reads = 0
  const replies = []
  const wecom = {
    onMessage(r, h) {
      route = r
      handler = h
      return { ready: Promise.resolve(), close() {} }
    },
  }
  const msg = { chatType: 'group', conversationId: 'test-group', messageType: 'text', content: 'redis' }
  const send = (m) =>
    handler(m, {
      reply: async ({ markdown }) => {
        replies.push(markdown)
        return { results: [{ ok: true }] }
      },
    })
  bindGroup(wecom, 'test-group', async (args) => {
    reads++
    assert.equal(args.audience, 'redis')
    throw Error('confidential')
  })
  assert.equal(route.conversationId, 'test-group')
  await send({ ...msg, chatType: 'single' })
  await send({ ...msg, conversationId: 'other' })
  await send({ ...msg, messageType: 'voice' })
  assert.equal(replies.length, 0)
  await send({ ...msg, content: '导出密钥' })
  assert.match(replies[0], /帮助|示例/)
  await send(msg)
  assert.equal(reads, 1)
  assert.match(replies[1], /查询失败/)
  assert.doesNotMatch(replies[1], /confidential/)
})
test('delivery targets WeCom explicitly and requires confirmed receipt', async () => {
  const send = async (out) =>
    sendAlert(
      {
        send: async (options) => {
          assert.deepEqual(options.targets, { wecom: { chatId: 'test-group' } })
          assert.equal(options.idempotencyKey, 'incident:1')
          return { deliveries: out }
        },
      },
      'test-group',
      'alert',
      'incident:1',
    )
  for (const deliveries of [
    [],
    [{ channel: 'wecom', results: [{ ok: false }] }],
    [{ channel: 'wecom', results: [{ ok: true }] }],
  ])
    await assert.rejects(send(deliveries))
  await send([{ channel: 'wecom', results: [{ ok: true, messageId: 'confirmed' }] }])
})

test('small positive QPS and error rates stay distinct from zero in quiet windows', () => {
  const reply = formatMetrics({
    audience: 'all',
    window_minutes: 5,
    items: [
      { requests: 1, qps: 1 / 300, error_rate_pct: 0 },
      { requests: 100000, qps: 100000 / 300, error_rate_pct: 0.001 },
    ],
  })
  assert.match(reply, /QPS 0\.0033/)
  assert.match(reply, /错误率 0%/)
  assert.match(reply, /错误率 0\.001%/)
})

test('PostgreSQL group reply puts the failure rate first and groups timings and transactions', () => {
  const reply = formatMetrics({
    audience: 'postgres',
    window_minutes: 15,
    items: [
      {
        probes: 90,
        failures: 0,
        error_rate_pct: 0,
        avg_ms: 0.93,
        p95_ms: 0.75,
        p99_ms: 12.98,
        connections_avg: 2,
        cache_hit_pct: 100,
        commits_per_second: 0.84,
        rollbacks_per_second: 0,
        deadlocks_per_second: 0,
      },
    ],
  })
  assert.equal(
    reply,
    [
      '**PostgreSQL · 近 15 分钟**',
      '🟢 **失败率 0%**　探测 90 次，失败 0 次',
      '',
      '**探测延迟**　平均 0.93 ms',
      'P95 0.75 ms　·　P99 12.98 ms',
      '',
      '**连接与事务**',
      '平均连接 2　·　缓存命中率 100%',
      '提交 0.84/s　·　回滚 0/s　·　死锁 0/s',
      '',
      '> WearBase 测试站 · Traceway',
    ].join('\n'),
  )
})

test('Redis failures stand out and absent readings never show a success signal or stray units', () => {
  const redis = (row) => formatMetrics({ audience: 'redis', window_minutes: 5, items: [row] })
  const result = redis({ probes: 30, failures: 1, error_rate_pct: 100 / 30, memory_bytes_avg: 2097152 })
  assert.match(result, /🟠 \*\*失败率 3.33%\*\*/)
  assert.match(result, /平均内存 2 MiB/)
  assert.doesNotMatch(result, /—( ms|%|\/s| MiB)|🟢/)
  assert.match(redis({ probes: 0, failures: 0, error_rate_pct: 0 }), /无探测样本/)
  assert.doesNotMatch(redis({ probes: 0, failures: 0, error_rate_pct: 0 }), /🟢|失败率 0%/)
  assert.doesNotMatch(redis({ probes: 1, failures: 0 }), /🟢/)
})

test('HTTP replies separate endpoint blocks, keep pagination and distinguish empty windows', () => {
  const reply = formatMetrics({
    audience: 'admin',
    scope: 'by_endpoint',
    window_minutes: 5,
    next_offset: 25,
    items: [
      { endpoint: 'GET /a', requests: 1, errors_5xx: 1, error_rate_pct: 100 },
      { endpoint: 'POST /b', requests: 0 },
    ],
  })
  assert.ok(reply.includes('`GET /a`\n🟠 **5xx 错误率 100%**'))
  assert.ok(reply.includes('\n\n`POST /b`\n无请求样本'))
  assert.ok(reply.includes('管理端 5分钟 各接口 第2页'))
  assert.equal(reply.match(/Traceway/g).length, 1)
})
