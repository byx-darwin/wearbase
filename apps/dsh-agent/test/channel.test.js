import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { channel, checkUrl } from '../src/channel.js'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import * as tools from '../src/tools.js'
import { task, frame, incident, fixture, token } from './fixture.js'

const path = '/api/v1/agent/stream'
async function server(t) {
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0, path })
  await once(ws, 'listening')
  t.after(() => ws.close())
  return { ws, url: 'ws://127.0.0.1:' + ws.address().port + path }
}

function receive(socket) {
  const queue = [],
    pending = []
  socket.on('message', (data) => {
    const next = pending.shift()
    if (next) next(JSON.parse(data))
    else queue.push(JSON.parse(data))
  })
  return () =>
    queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => pending.push(resolve))
}

test('禁止 URL 凭据、非回环明文、错误路径或查询串', () => {
  const local = 'ws://127.0.0.1' + path
  assert.doesNotThrow(() => checkUrl(local, true))
  assert.doesNotThrow(() => checkUrl('wss://wearbase.example' + path))
  assert.throws(() => checkUrl(local))
  for (const url of [
    local + '?',
    local + '#',
    local + '?a=b',
    'ws://remote' + path,
    'wss://user@remote' + path,
    'wss://remote/',
  ]) {
    assert.throws(() => checkUrl(url, true))
  }
})

test('真实回环 WebSocket 双回执、心跳、事件去重、降噪错误和替换', { timeout: 5000 }, async (t) => {
  const { ws, url } = await server(t)
  let calls = 0
  const client = channel(
    { url, allowInsecure: true },
    {
      readToken: async () => token,
      heartbeatMs: 100,
      backoffMs: 10,
      async worker() {
        calls++
        throw Error(token)
      },
    },
  )
  t.after(() => client.stop())
  client.start()
  const [socket, req] = await once(ws, 'connection')
  const recv = receive(socket)
  assert.ok(req.headers['x-agent-token'] === token)
  assert.equal(req.headers.origin, undefined)
  const ping = task({}, 'ping')
  socket.send(frame(ping))
  assert.deepEqual(await recv(), { kind: 'ack', event_id: ping.event_id })
  assert.deepEqual(JSON.parse((await recv()).result_json), { ok: true })
  assert.deepEqual(await recv(), { kind: 'heartbeat' })
  socket.send(JSON.stringify({ kind: 'heartbeat' }))
  const evt = task(incident)
  socket.send(frame(evt))
  socket.send(frame(evt))
  const replies = await Promise.all([recv(), recv(), recv(), recv()])
  assert.equal(calls, 1)
  assert.equal(replies.filter((r) => r.kind === 'ack').length, 2)
  assert.equal(replies.filter((r) => r.kind === 'failed').length, 2)
  assert.ok(!JSON.stringify(replies).includes(token))
  socket.close(4409)
  await sleep(160)
  assert.equal(client.status(), 'replaced')
  assert.equal(ws.clients.size, 0)
})

test('断线取消旧任务，等工作位释放后才重连领取下一任务', { timeout: 3000 }, async (t) => {
  const { ws, url } = await server(t)
  let busy = false
  const first = task(incident)
  const next = task({ ...incident, incident_id: 'b'.repeat(32) })
  const client = channel(
    { url, allowInsecure: true },
    {
      readToken: async () => token,
      backoffMs: 5,
      async worker(event, signal) {
        if (busy) throw Error('busy')
        if (event.event_id === first.event_id) {
          busy = true
          await once(signal, 'abort')
          await sleep(80)
          busy = false
          throw Error('cancelled')
        }
        return { diagnosis: 'ok' }
      },
    },
  )
  t.after(() => client.stop())
  client.start()
  const [old] = await once(ws, 'connection')
  const oldRecv = receive(old)
  old.send(frame(first))
  assert.equal((await oldRecv()).kind, 'ack')
  const reconnect = once(ws, 'connection')
  old.terminate()
  const [socket] = await reconnect
  const recv = receive(socket)
  socket.send(frame(next))
  assert.deepEqual(await recv(), { kind: 'ack', event_id: next.event_id })
  assert.deepEqual(await recv(), {
    kind: 'result',
    event_id: next.event_id,
    result_json: JSON.stringify({ diagnosis: 'ok' }),
  })
})

test('重连后使用新令牌，指标有默认值、请求关联、错误、超时和分页', { timeout: 5000 }, async (t) => {
  const { ws, url } = await server(t)
  let reads = 0
  const client = channel(
    { url, allowInsecure: true },
    {
      readToken: async () => {
        reads++
        return token
      },
      backoffMs: 5,
      queryTimeoutMs: 100,
    },
  )
  t.after(() => client.stop())
  client.start()
  const [first] = await once(ws, 'connection')
  first.terminate()
  const [socket] = await once(ws, 'connection')
  const recv = receive(socket)
  await once(client.events, 'ready')
  assert.equal(reads, 2)
  const pending = client.metrics({ scope: 'by_endpoint', offset: 25 })
  const q = await recv()
  assert.equal(q.audience, 'business')
  assert.equal(q.window_minutes, 5)
  assert.equal(q.offset, 25)
  await assert.rejects(client.metrics({ scope: 'summary' }), /busy/)
  socket.send(JSON.stringify({ kind: 'metrics_error', request_id: 'unknown', code: 'timeout' }))
  socket.send(
    JSON.stringify({ ...q, kind: 'metrics_result', source: 'traceway', next_offset: 50, items: [] }),
  )
  assert.equal((await pending).next_offset, 50)
  for (const args of [
    { scope: 'other' },
    { scope: 'summary', offset: 25 },
    { scope: 'by_endpoint', offset: 1 },
    { scope: 'summary', window_minutes: 1 },
    { scope: 'summary', sql: 'select' },
    { scope: 'endpoint', endpoint: '?a=1' },
  ]) {
    await assert.rejects(client.metrics(args), /invalid_query/)
  }
  const error = client.metrics({ scope: 'endpoint', audience: 'device', endpoint: 'POST /device/v1/sync' })
  const device = await recv()
  assert.equal(device.audience, 'device')
  socket.send(
    JSON.stringify({ kind: 'metrics_error', request_id: device.request_id, code: 'not_configured' }),
  )
  await assert.rejects(error, /not_configured/)
  await assert.rejects(client.metrics({ scope: 'summary' }), /timeout/)
})

test('dsh-agent 入口、服务注入、工具注册、宿主资源回收', { timeout: 5000 }, async (t) => {
  const { ws, url } = await server(t)
  const { config, run, incident } = await fixture(t)
  const host = new Context()
  let tool, entry
  host.provide('agentTasks', { run })
  host.provide('credentials', { resolve: async () => ({ value: token }) })
  host.provide('agentKitAdmin', {
    registerEntry(value) {
      entry = value
    },
  })
  host.provide('tools', {
    register(value) {
      tool = value
    },
  })
  const connection = once(ws, 'connection')
  const service = await host.plugin(plugin, { ...config, url, allowInsecure: true })
  const preset = await host.plugin(tools)
  t.after(async () => {
    await preset.dispose()
    await service.dispose()
  })
  assert.equal(tool.name, 'wearbase_metrics')
  assert.ok(tool.parameters.properties.audience.enum.includes('postgres'))
  const [socket] = await connection
  const recv = receive(socket)
  socket.send(frame(task({}, 'ping')))
  assert.equal((await recv()).kind, 'ack')
  assert.equal((await recv()).kind, 'result')
  assert.equal(entry.health().status, 'ok')
  socket.send(frame(task(incident)))
  assert.equal((await recv()).kind, 'ack')
  assert.deepEqual(JSON.parse((await recv()).result_json).patch, (await run()).output.patch)
  const pending = tool.execute({ scope: 'summary' })
  const q = await recv()
  socket.send(
    JSON.stringify({ ...q, kind: 'metrics_result', source: 'traceway', next_offset: null, items: [] }),
  )
  assert.equal((await pending).source, 'traceway')
})

test('受控凭据缺失和拒绝握手停止重试', { timeout: 3000 }, async (t) => {
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0, path, verifyClient: () => false })
  await once(ws, 'listening')
  t.after(() => ws.close())
  for (const [value, reason] of [
    [undefined, 'invalid_credential'],
    [token, 'denied'],
  ]) {
    const client = channel(
      { url: 'ws://127.0.0.1:' + ws.address().port + path, allowInsecure: true },
      { readToken: async () => value, backoffMs: 5 },
    )
    client.start()
    assert.deepEqual(await once(client.events, 'stopped'), [reason])
    assert.equal(client.status(), reason)
  }
})

test('宿主配置拦截仓库内状态目录并给出可定位的校验错误', async () => {
  const { entry } = await import('../src/agent-kit-entry.js')
  const errors = entry.validate(
    plugin.Config({ url: 'ws://remote' + path, repository: '/opt/repo', stateDir: '/opt/repo/state' }),
  )
  assert.deepEqual(
    errors.map((e) => e.path),
    ['url', 'stateDir'],
  )
})

test('双点开头的目录名不能绕过状态目录与仓库的双向隔离', async () => {
  const { entry } = await import('../src/agent-kit-entry.js')
  const check = (repository, stateDir) =>
    entry.validate(plugin.Config({ url: 'wss://wearbase.example' + path, repository, stateDir }))
  const repo = '/opt/repo'
  for (const child of [repo, repo + '/..private', repo + '/..private/sub']) {
    assert.deepEqual(
      check(repo, child).map((e) => e.path),
      ['stateDir'],
    )
    assert.deepEqual(
      check(child, repo).map((e) => e.path),
      ['stateDir'],
    )
  }
  assert.deepEqual(check(repo, '/opt/..private'), [])
})

test('外层事件与内层 ID 不符时断开，不执行任务', { timeout: 3000 }, async (t) => {
  const { ws, url } = await server(t)
  let calls = 0
  const client = channel(
    { url, allowInsecure: true },
    { readToken: async () => token, worker: async () => calls++ },
  )
  t.after(() => client.stop())
  client.start()
  const [socket] = await once(ws, 'connection')
  const message = JSON.parse(frame(task(incident)))
  message.event_id = '0'.repeat(32)
  socket.send(JSON.stringify(message))
  await once(socket, 'close')
  assert.equal(calls, 0)
})

test('PostgreSQL、Redis 只查询整窗汇总，不发送接口或分页参数', { timeout: 3000 }, async (t) => {
  const { ws, url } = await server(t)
  const client = channel({ url, allowInsecure: true }, { readToken: async () => token })
  t.after(() => client.stop())
  client.start()
  const [socket] = await once(ws, 'connection')
  const recv = receive(socket)
  await once(client.events, 'ready')
  for (const audience of ['postgres', 'redis']) {
    for (const extra of [
      { scope: 'by_endpoint' },
      { scope: 'endpoint', endpoint: 'GET /' },
      { offset: 0 },
      { endpoint: 'GET /' },
    ]) {
      await assert.rejects(client.metrics({ audience, ...extra }), /invalid_query/)
    }
    const pending = client.metrics({ scope: 'summary', audience, window_minutes: 60 })
    const q = await recv()
    assert.equal(q.audience, audience)
    assert.equal(q.window_minutes, 60)
    assert.ok(!('offset' in q || 'endpoint' in q))
    const row = {
      probes: 60,
      failures: 0,
      error_rate_pct: 0,
      avg_ms: 1,
      p95_ms: 2,
      p99_ms: 3,
      connections_avg: 4,
      cache_hit_pct: 95,
      ...(audience === 'postgres'
        ? { commits_per_second: 2, rollbacks_per_second: 0, deadlocks_per_second: 0 }
        : { memory_bytes_avg: 16384, commands_per_second: 3, evictions_per_second: 0 }),
    }
    socket.send(
      JSON.stringify({ ...q, kind: 'metrics_result', source: 'traceway', items: [row], next_offset: null }),
    )
    assert.deepEqual((await pending).items, [row])
  }
})

test('诊断通道只有显式回环隧道能指定虚拟主机', { timeout: 5000 }, async (t) => {
  const { ws, url } = await server(t)
  const host = 'site.example'
  const client = channel({ url, host, allowInsecure: true }, { readToken: async () => token })
  t.after(() => client.stop())
  client.start()
  const [, req] = await once(ws, 'connection')
  assert.equal(req.headers.host, host)
  assert.throws(() => checkUrl('wss://remote.example' + path, true, host))
  for (const bad of ['site.example:123', 'user@site.example', 'a\r\nX: y', 'a..b', '../x'])
    assert.throws(() => checkUrl(url, true, bad))
})
