import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import * as reader from '../src/reader.js'

const url = 'wss://metrics.example.test/api/v1/agent/metrics'
const token = randomBytes(32).toString('hex')
const secret = JSON.stringify({ url, token })

test('独立指标预设只依赖宿主工具和凭据，缺少凭据时不发请求', async () => {
  const ctx = new Context()
  let tool
  ctx.provide('tools', {
    register(value) {
      tool = value
    },
  })
  ctx.provide('credentials', { resolve: async () => undefined })
  const plugin = await ctx.plugin(reader)
  try {
    assert.equal(tool.name, 'wearbase_metrics')
    await assert.rejects(tool.execute({ scope: 'summary' }), /metrics_not_configured/)
  } finally {
    await plugin.dispose()
  }
})

test('只读查询只发一帧，校验原始请求、目标与响应，不接收诊断事件', async () => {
  let sent = 0,
    closed = 0
  let reply = (frame) => ({ ...frame, kind: 'metrics_result', source: 'traceway', items: [{ probes: 3 }] })
  class Socket extends EventEmitter {
    constructor(endpoint, opts) {
      super()
      assert.equal(endpoint, url)
      assert.ok(opts.headers['X-Agent-Token'] === token)
      assert.equal(opts.followRedirects, false)
      assert.equal(opts.rejectUnauthorized, true)
      queueMicrotask(() => this.emit('open'))
    }
    send(data) {
      const frame = JSON.parse(data)
      assert.equal(frame.kind, 'metrics_query')
      assert.equal(frame.audience, 'redis')
      sent++
      queueMicrotask(() => this.emit('message', JSON.stringify(reply(frame)), false))
    }
    terminate() {
      closed++
    }
  }
  const read = (val = secret) => reader.readMetrics({ scope: 'summary', audience: 'redis' }, val, Socket)
  assert.equal((await read()).items[0].probes, 3)
  for (const bad of [
    url.replace('wss:', 'ws:'),
    url.replace('metrics.example', 'user@metrics.example'),
    url.replace('agent/metrics', 'agent/stream'),
    url + '?query',
  ]) {
    await assert.rejects(read(JSON.stringify({ url: bad, token })), /metrics_not_configured/)
  }
  for (const invalid of [
    { kind: 'event' },
    { request_id: 'another' },
    { audience: 'device' },
    { items: [] },
  ]) {
    reply = (f) => ({ ...f, kind: 'metrics_result', source: 'traceway', items: [{}], ...invalid })
    await assert.rejects(read(), /invalid_metrics/)
  }
  assert.equal(sent, 5)
  assert.equal(closed, 5)
})
