import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { createNotifier, sendWeCom } from '../src/notifier.js'
import { apply as applyWecom } from '../src/wecom.js'

const frame = {
  kind: 'notification',
  id: randomBytes(16).toString('hex'),
  revision: 7,
  category: 'postgres.probe_failed',
  status: 'awaiting_review',
  occurrences: 2,
}
const ack = { kind: 'notification_ack', id: frame.id, revision: 7 }
const token = randomBytes(32).toString('hex')
async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'wb-notify-'))
  const ws = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(ws, 'listening')
  const config = {
    url: 'ws://127.0.0.1:' + ws.address().port + '/api/v1/agent/notifications',
    host: 'site.example',
    allowInsecure: true,
    stateDir,
    healthUrl: 'https://site.example/health',
  }
  const resolve = async (ref) => (ref === 'WEARBASE_NOTIFY_TOKEN' ? token : 'mock')
  const notifiers = []
  t.after(async () => {
    await Promise.all(notifiers.map((n) => n.stop()))
    for (const s of ws.clients) s.terminate()
    ws.close()
    await rm(stateDir, { recursive: true, force: true })
  })
  const start = async (deps) => {
    const notifier = createNotifier(config, {
      resolve,
      probe: async () => true,
      backoffMs: 10,
      spacingMs: 0,
      ...deps,
    })
    notifiers.push(notifier)
    const opened = once(ws, 'connection')
    notifier.start()
    const [socket, req] = await opened
    assert.equal(req.headers.host, config.host)
    assert.ok(req.headers['x-agent-token'] === token)
    return { notifier, socket, version: req.headers['x-notification-version'] }
  }
  return { ws, config, start }
}
async function exchange(s, obj) {
  const next = once(s, 'message')
  s.send(JSON.stringify(obj))
  return JSON.parse((await next)[0])
}

test('通知经本机发送成功后确认，重启去重，修订号隔离，心跳独立', { timeout: 5000 }, async (t) => {
  const { start, config } = await fixture(t)
  const messages = []
  let release
  const hold = new Promise((r) => (release = r))
  const deliver = async (hook, text) => {
    assert.equal(hook, 'mock')
    messages.push(text)
    await hold
  }
  const { socket, notifier } = await start({ deliver })
  socket.send(JSON.stringify(frame))
  const heartbeat = { kind: 'heartbeat' }
  assert.deepEqual(await exchange(socket, heartbeat), heartbeat)
  const receipt = once(socket, 'message')
  release()
  assert.deepEqual(JSON.parse((await receipt)[0]), ack)
  assert.match(messages[0], /PostgreSQL.*等待审批/)
  await notifier.stop()
  const { socket: again } = await start({ deliver })
  assert.deepEqual(await exchange(again, frame), ack)
  assert.equal(messages.length, 1)
  assert.deepEqual(await exchange(again, { ...frame, revision: 8 }), { ...ack, revision: 8 })
  assert.equal(messages.length, 2)
  assert.equal(JSON.parse(await readFile(join(config.stateDir, frame.id + '.json'), 'utf8')), 8)
  const closed = once(again, 'close')
  again.send(JSON.stringify({ ...frame, revision: 9, summary: 'private' }))
  await closed
  assert.equal(messages.length, 2)
})

test('投递成功前连接中断，重连补确认并单独推送下一版', { timeout: 5000 }, async (t) => {
  const { ws, start } = await fixture(t)
  const keys = []
  const { socket } = await start({
    publish: async (_text, key) => {
      keys.push(key)
      if (keys.length === 1) {
        // The provider accepts the message after the original socket is gone.
        const closed = once(socket, 'close')
        socket.terminate()
        await closed
      }
    },
  })
  const retry = once(ws, 'connection')
  socket.send(JSON.stringify(frame))
  const [resumed] = await retry
  assert.deepEqual(await exchange(resumed, frame), ack)
  assert.deepEqual(await exchange(resumed, { ...frame, revision: 8, status: 'approved' }), {
    ...ack,
    revision: 8,
  })
  assert.deepEqual(await exchange(resumed, frame), ack)
  assert.deepEqual(keys, [`incident:${frame.id}:7`, `incident:${frame.id}:8`])
})

test('企微失败不确认，重连重试，4409 后不抢占', { timeout: 5000 }, async (t) => {
  const { ws, start } = await fixture(t)
  let calls = 0
  const { socket } = await start({
    deliver: async () => {
      if (++calls === 1) throw Error('errcode')
    },
  })
  const retry = once(ws, 'connection')
  socket.on('message', () => assert.fail('premature receipt'))
  socket.send(JSON.stringify(frame))
  const [resumed] = await retry
  assert.deepEqual(await exchange(resumed, frame), ack)
  assert.equal(calls, 2)
  resumed.close(4409)
  await once(resumed, 'close')
  await sleep(90)
  assert.equal(ws.clients.size, 0)
})

test('连续三次失败才本机报站点不可达，发送失败跨重启补发和恢复', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const samples = [false, false, true, false, false, false]
  let attempts = 0
  const { notifier } = await start({
    probeMs: 15,
    probe: async () => samples.shift() ?? false,
    deliver: async () => {
      attempts++
      throw Error('offline')
    },
  })
  while (!attempts) await sleep(10)
  assert.equal(samples.length, 0)
  await notifier.stop()
  const messages = []
  await start({ probeMs: 15, probe: async () => true, deliver: async (_, text) => messages.push(text) })
  while (messages.length < 2) await sleep(10)
  await sleep(70)
  assert.equal(messages.length, 2)
  assert.match(messages[0], /本机.*不可达/)
  assert.match(messages[1], /本机.*恢复/)
})

test('长时间离线后新探活状态不能挤掉尚未发送的故障与恢复', { timeout: 5000 }, async (t) => {
  const { config, start } = await fixture(t)
  const file = join(config.stateDir, 'health.json')
  const pending = Array.from({ length: 64 }, (_, i) => ({ down: i % 2 === 0, at: i + 1 }))
  await writeFile(file, JSON.stringify({ failures: 2, down: false, pending }))
  const sent = []
  const { notifier } = await start({
    probe: async () => false,
    publish: async (_, key) => sent.push(key),
  })
  while (!sent.length) await sleep(10)
  await notifier.stop()
  assert.deepEqual(sent, ['probe:1:1'])
  const remaining = JSON.parse(await readFile(file, 'utf8')).pending
  assert.deepEqual(remaining.slice(0, -1), pending.slice(1))
  assert.equal(remaining.at(-1).down, true)
})

test('拒绝非回环明文、不受信任的机器人地址及非 HTTPS 探活', async (t) => {
  const { config } = await fixture(t)
  for (const override of [
    { url: 'ws://site.example/api/v1/agent/notifications' },
    { url: config.url + '?x' },
    { host: 'other\r\nHost:' },
    { healthUrl: 'http://site.example/health' },
  ]) {
    assert.throws(() => createNotifier({ ...config, ...override }, {}))
  }
  await assert.rejects(sendWeCom('https://example.invalid/', 'x'), /invalid_webhook/)
})

test('Cordis 独立插件只用通知凭据，探活与企微返回内容都必须匹配', { timeout: 5000 }, async (t) => {
  const { Context } = await import('@deepseek-ai/cordis')
  const plugin = await import('../src/notifier.js')
  const { EventEmitter } = await import('node:events')
  const { default: https } = await import('node:https')
  const { syncBuiltinESMExports } = await import('node:module')
  const { ws, config } = await fixture(t)
  const host = new Context()
  const hook = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=' + randomBytes(16).toString('hex')
  const refs = []
  host.provide('credentials', {
    async resolve(ref) {
      refs.push(ref)
      return { value: ref === 'WEARBASE_NOTIFY_TOKEN' ? token : hook }
    },
  })
  let accepted = false
  const calls = []
  const mock = t.mock.method(https, 'request', (url, opts, cb) => {
    const req = new EventEmitter()
    req.end = (body) => {
      calls.push([new URL(url).host, opts.method])
      const res = new EventEmitter()
      res.statusCode = 200
      res.complete = true
      res.setEncoding = () => {}
      cb(res)
      res.emit('data', body ? JSON.stringify({ errcode: accepted ? 0 : 40001 }) : 'ok')
      res.emit('end')
    }
    return req
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(sendWeCom(hook, 'test'), /webhook_rejected/)
  accepted = true
  const opened = once(ws, 'connection')
  const service = await host.plugin(plugin, config)
  try {
    const [socket] = await opened
    assert.deepEqual(await exchange(socket, frame), ack)
    assert.deepEqual(refs, ['WEARBASE_NOTIFY_TOKEN', 'WEARBASE_WECOM_WEBHOOK'])
    assert.equal(host.get('wearbaseNotifier').status().health, 'ok')
    assert.equal(host.get('wearbaseNotifier').status().socket, 'connected')
    assert.deepEqual(calls, [
      ['qyapi.weixin.qq.com', 'POST'],
      ['site.example', 'GET'],
      ['qyapi.weixin.qq.com', 'POST'],
    ])
  } finally {
    await service.dispose()
  }
})

test('Kit 发布使用稳定的事件版本键，不读取 Webhook，失败时不确认', { timeout: 5000 }, async (t) => {
  const { start, ws } = await fixture(t)
  const keys = [],
    refs = []
  const { socket } = await start({
    resolve: async (ref) => {
      refs.push(ref)
      return token
    },
    publish: async (text, key) => {
      assert.match(text, /PostgreSQL/)
      keys.push(key)
      if (keys.length === 1) throw Error('unconfirmed')
    },
  })
  const retry = once(ws, 'connection')
  socket.send(JSON.stringify(frame))
  const [next] = await retry
  assert.deepEqual(await exchange(next, frame), ack)
  assert.deepEqual(keys, Array(2).fill('incident:' + frame.id + ':7'))
  assert.deepEqual([...new Set(refs)], ['WEARBASE_NOTIFY_TOKEN'])
})

test('仅在结果通知中追加受控的 AI 判断，拒绝模型原文与错配结果', async (t) => {
  const { config, start } = await fixture(t)
  const { writeFile } = await import('node:fs/promises')
  config.diagnosisDir = config.stateDir
  const file = join(config.stateDir, frame.id + '.brief.json')
  const brief = { category: frame.category, finding: 'dependency', confidence: 'medium', action: 'probe' }
  await writeFile(file, JSON.stringify(brief))
  const sent = []
  const { socket } = await start({ publish: async (s) => sent.push(s) })
  await exchange(socket, { ...frame, status: 'diagnosing', revision: 6 })
  assert.equal(await exchange(socket, frame).then((a) => a.revision), 7)
  assert.doesNotMatch(sent[0], /AI/)
  assert.match(sent[1], /AI.*依赖.*中/)
  assert.match(sent[1], /探测/)
  assert.match(sent[1], /人工审批/)
  for (const data of [
    { ...brief, finding: 'private' },
    { ...brief, category: 'redis.down' },
    { ...brief, action: ['probe'] },
  ]) {
    await writeFile(file, JSON.stringify(data))
    await exchange(socket, { ...frame, revision: 6 + sent.length })
    assert.doesNotMatch(sent.at(-1), /private|AI/)
  }
})

test('企微慢回执不阻塞探活，发送期间恢复也保留并按顺序投递', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  let release,
    count = 0
  const hold = new Promise((r) => {
    release = r
  })
  const { notifier } = await start({
    probeMs: 10,
    probe: async () => ++count > 3,
    publish: async (text) => {
      sent.push(text)
      await hold
    },
  })
  try {
    while (!sent.length) await sleep(10)
    for (let i = 0; i < 40 && count < 6; i++) await sleep(10)
    assert.ok(count >= 6)
    assert.equal(notifier.status().health, 'ok')
    assert.equal(notifier.status().probePending, 2)
    assert.equal(sent.length, 1)
  } finally {
    release()
  }
  while (notifier.status().probePending) await sleep(10)
  assert.equal(sent.length, 2)
  assert.match(sent[1], /恢复/)
})

const backlog = { kind: 'notification_status', pending: 3, oldestSeconds: 60, maxFailures: 2 }

test('企微离线超时只退回队列，恢复后的首次投递不误标重复', { timeout: 5000 }, async (t) => {
  const { start, config } = await fixture(t)
  const sent = []
  let online = false
  const { socket } = await start({
    sendTimeoutMs: 80,
    isOnline: async () => online,
    publish: async (text) => sent.push(text),
  })
  socket.send(JSON.stringify(backlog))
  assert.deepEqual(await exchange(socket, frame), { ...ack, kind: 'notification_nack' })
  await assert.rejects(readFile(join(config.stateDir, frame.id + '.json')), { code: 'ENOENT' })
  online = true
  assert.deepEqual(await exchange(socket, frame), ack)
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /可能重复/)
})

test('企微未认证时探活继续采样，恢复连接后分开发送故障与恢复', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  let online = false
  let probes = 0
  const sent = []
  const { notifier } = await start({
    isOnline: async () => online,
    probeMs: 15,
    probe: async () => ++probes > 3,
    publish: async (text) => sent.push(text),
  })
  while (notifier.status().probePending < 2) await sleep(10)
  assert.deepEqual(sent, [])
  online = true
  while (notifier.status().probePending) await sleep(10)
  assert.equal(sent.length, 2)
  assert.match(sent[0], /不可达/)
  assert.match(sent[1], /已恢复/)
  assert.doesNotMatch(sent.join(''), /可能重复/)
})

test('企微重连等待期间仍能处理心跳，停止后不会迟发', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const checking = Promise.withResolvers()
  const sent = []
  let online = false
  const { socket, notifier } = await start({
    isOnline: async () => {
      checking.resolve()
      return online
    },
    publish: async (text) => sent.push(text),
  })
  socket.send(JSON.stringify(frame))
  await checking.promise
  const heartbeat = { kind: 'heartbeat' }
  assert.deepEqual(await exchange(socket, heartbeat), heartbeat)
  await notifier.stop()
  online = true
  assert.deepEqual(sent, [])
})

test('企微冷启动时等待认证，首次补发保留重复提示并直接确认', { timeout: 5000 }, async (t) => {
  const { ws, config } = await fixture(t)
  const file = join(config.stateDir, frame.id + '.json')
  await writeFile(file, JSON.stringify({ delivered: 6, attempting: 7 }))
  const auth = Promise.withResolvers()
  const first = Promise.withResolvers()
  const sent = []
  let online = false
  const opened = once(ws, 'connection')
  applyWecom(
    {
      credentials: { resolve: async () => ({ value: token }) },
      wecom: {
        onMessage: () => ({ ready: auth.promise, close() {} }),
        status: async () => {
          first.resolve()
          return { online }
        },
      },
      notify: {
        async send(options) {
          first.resolve()
          sent.push(options)
          const result = online
            ? { ok: true, messageId: 'confirmed' }
            : { ok: false, error: { code: 'not_connected' } }
          return { deliveries: [{ channel: 'wecom', results: [result] }] }
        },
      },
      provide() {},
      effect(start) {
        t.after(start())
      },
    },
    {
      chatId: 'test-group',
      notifier: { ...config, host: undefined, healthUrl: 'https://127.0.0.1:1/health' },
    },
  )
  const [socket] = await opened
  socket.send(JSON.stringify(backlog))
  const receipt = exchange(socket, frame)
  await first.promise
  const premature = sent.length
  online = true
  auth.resolve()
  assert.deepEqual(await receipt, ack)
  assert.equal(premature, 0)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /本条可能重复/)
  assert.equal(sent[0].idempotencyKey, 'incident:' + frame.id + ':7')
  assert.equal(JSON.parse(await readFile(file, 'utf8')), 7)
})
test('队列状态与失败回执只在协商后启用，失败事件不影响其他事件', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const { notifier, socket } = await start({
    publish: async (_, key) => {
      if (key.includes(frame.id)) throw Error('offline')
    },
  })
  socket.send(JSON.stringify(backlog))
  assert.deepEqual(await exchange(socket, frame), { ...ack, kind: 'notification_nack' })
  assert.equal(notifier.status().pending, 3)
  assert.equal(notifier.status().oldestSeconds, 60)
  assert.equal(notifier.status().maxFailures, 2)
  assert.equal(notifier.status().consecutiveFailures, 1)
  const id = randomBytes(16).toString('hex')
  assert.deepEqual(await exchange(socket, { ...frame, id }), { ...ack, id })
  assert.equal(notifier.status().consecutiveFailures, 0)
  const closed = once(socket, 'close')
  socket.send(JSON.stringify({ ...backlog, pending: -1 }))
  await closed
})

test('重启遇到未完成的投递标记，逐条提醒可能重复，收到回执后不再发送', { timeout: 5000 }, async (t) => {
  const { start, config } = await fixture(t)
  const file = join(config.stateDir, frame.id + '.json')
  await writeFile(file, JSON.stringify({ delivered: 6, attempting: 7 }))
  await writeFile(
    join(config.stateDir, 'health.json'),
    JSON.stringify({ failures: 0, down: false, pending: [{ at: 1, down: false, attempted: true }] }),
  )
  const sent = new Map()
  const { socket, notifier } = await start({
    publish: async (text, key) => {
      sent.set(key, text)
    },
  })
  assert.deepEqual(await exchange(socket, frame), ack)
  while (sent.size < 2) await sleep(10)
  for (const text of sent.values()) assert.match(text, /可能重复/)
  assert.deepEqual(await exchange(socket, { ...frame, revision: 8 }), { ...ack, revision: 8 })
  assert.doesNotMatch(sent.get('incident:' + frame.id + ':8'), /可能重复/)
  await notifier.stop()
  const { socket: next } = await start({ publish: async () => assert.fail('duplicate') })
  assert.deepEqual(await exchange(next, { ...frame, revision: 8 }), { ...ack, revision: 8 })
})

test('调用机器人之前必须已持久化本次投递标记', { timeout: 5000 }, async (t) => {
  const { start, config } = await fixture(t)
  let mark
  const { socket } = await start({
    publish: async () => {
      mark = JSON.parse(await readFile(join(config.stateDir, frame.id + '.json'), 'utf8').catch(() => 'null'))
    },
  })
  assert.deepEqual(await exchange(socket, frame), ack)
  assert.deepEqual(mark, { delivered: 0, attempting: 7 })
})

test('机器人不返回也会超时，继续投递下一事件并标出不确定的重试', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  let release
  const hold = new Promise((r) => {
    release = r
  })
  const { socket } = await start({
    sendTimeoutMs: 50,
    publish: async (text) => {
      sent.push(text)
      if (sent.length === 1) await hold
    },
  })
  socket.send(JSON.stringify(backlog))
  try {
    const reply = await Promise.race([exchange(socket, frame), sleep(300, 'timeout')])
    assert.deepEqual(reply, { ...ack, kind: 'notification_nack' })
    const id = randomBytes(16).toString('hex')
    assert.deepEqual(await exchange(socket, { ...frame, id }), { ...ack, id })
    assert.deepEqual(await exchange(socket, frame), ack)
    assert.match(sent[2], /可能重复/)
  } finally {
    release()
  }
})

test('新事件分类暂不识别时隔离该版，不投递未知内容或阻塞后续事件', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  const { socket } = await start({ publish: async (text) => sent.push(text) })
  socket.send(JSON.stringify(backlog))
  const response = await Promise.race([
    exchange(socket, { ...frame, category: 'unsupported' }),
    once(socket, 'close').then(() => null),
  ])
  assert.deepEqual(response, { ...ack, kind: 'notification_nack' })
  assert.equal(sent.length, 0)
  const id = randomBytes(16).toString('hex')
  assert.deepEqual(await exchange(socket, { ...frame, id }), { ...ack, id })
  assert.equal(sent.length, 1)
})

const threshold = {
  kind: 'threshold_notification',
  id: '9007199254740993',
  revision: 1,
  rule: randomBytes(16).toString('hex'),
  source: 'postgres',
  status: 'triggered',
  possible_duplicate: false,
}
function thresholdReceipt(item, kind = 'threshold_ack') {
  return { kind, id: item.id, revision: item.revision }
}

test(
  'v3 阈值触发和恢复逐条发送，重连按事件而非领取代数去重，旧通知继续单独确认',
  { timeout: 5000 },
  async (t) => {
    const { start } = await fixture(t)
    const sent = []
    const publish = async (text, key) => sent.push({ text, key })
    const { socket, notifier, version } = await start({ publish })
    assert.equal(version, '3')
    socket.send(JSON.stringify(backlog))
    assert.deepEqual(await exchange(socket, threshold), thresholdReceipt(threshold))
    assert.match(sent[0].text, /PostgreSQL.*触发/)
    assert.doesNotMatch(sent[0].text, /可能重复/)
    assert.equal(sent[0].key, 'threshold:' + threshold.id)
    await notifier.stop()
    const { socket: again } = await start({ publish })
    again.send(JSON.stringify(backlog))
    const retry = { ...threshold, revision: 2, possible_duplicate: true }
    assert.deepEqual(await exchange(again, retry), thresholdReceipt(retry))
    assert.equal(sent.length, 1)
    const recovery = { ...threshold, id: '9007199254740994', status: 'recovered' }
    assert.deepEqual(await exchange(again, recovery), thresholdReceipt(recovery))
    assert.match(sent[1].text, /PostgreSQL.*恢复/)
    assert.deepEqual(await exchange(again, frame), ack)
    assert.equal(sent.length, 3)
  },
)

test('v3 阈值失败回执、崩溃后和服务端不确定的重试都标记可能重复', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  const publish = async (text, key) => {
    sent.push({ text, key })
    if (sent.length === 1) throw Error('offline')
  }
  const { socket, notifier } = await start({ publish })
  socket.send(JSON.stringify(backlog))
  assert.deepEqual(await exchange(socket, threshold), thresholdReceipt(threshold, 'threshold_nack'))
  await notifier.stop()
  const { socket: again } = await start({ publish })
  again.send(JSON.stringify(backlog))
  const retry = { ...threshold, revision: 2 }
  assert.deepEqual(await exchange(again, retry), thresholdReceipt(retry))
  assert.match(sent[1].text, /可能重复/)
  assert.equal(sent[0].key, sent[1].key)
  const next = { ...retry, id: '26', source: 'redis', possible_duplicate: true }
  assert.deepEqual(await exchange(again, next), thresholdReceipt(next))
  assert.match(sent[2].text, /Redis.*触发/)
  assert.match(sent[2].text, /可能重复/)
})

test('v3 未知阈值标签只退回对应事件，连接继续处理故障通知', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  const { socket } = await start({ publish: async (text) => sent.push(text) })
  socket.send(JSON.stringify(backlog))
  for (const future of [{ source: 'private' }, { status: 'private' }]) {
    const receipt = Promise.race([once(socket, 'message'), once(socket, 'close')])
    socket.send(JSON.stringify({ ...threshold, ...future }))
    const [result] = await receipt
    assert.ok(Buffer.isBuffer(result), 'unexpected disconnect')
    assert.deepEqual(JSON.parse(result), thresholdReceipt(threshold, 'threshold_nack'))
  }
  assert.deepEqual(sent, [])
  assert.deepEqual(await exchange(socket, frame), ack)
  assert.equal(sent.length, 1)
})

test('v3 未协商、异常字段或非法 ID 不发送任何内容', { timeout: 5000 }, async (t) => {
  const { start } = await fixture(t)
  const sent = []
  for (const invalid of [
    null,
    { rule: 'private' },
    { id: '../1' },
    { id: '0' },
    { revision: 0 },
    { source: null },
    { status: 1 },
    { possible_duplicate: 1 },
    { name: 'private' },
  ]) {
    const { socket, notifier } = await start({ publish: async (text) => sent.push(text) })
    if (invalid) socket.send(JSON.stringify(backlog))
    const closed = once(socket, 'close')
    socket.send(JSON.stringify({ ...threshold, ...invalid }))
    await closed
    await notifier.stop()
  }
  assert.deepEqual(sent, [])
})

test('v3 断电遗留的投递标记先补发再确认，下次领取只确认新代数', { timeout: 5000 }, async (t) => {
  const { config, start } = await fixture(t)
  const file = join(config.stateDir, 'threshold-' + threshold.id + '.json')
  await writeFile(file, JSON.stringify('attempting'))
  const sent = []
  const { socket } = await start({
    publish: async (text, key) => {
      assert.equal(JSON.parse(await readFile(file, 'utf8')), 'attempting')
      sent.push({ text, key })
    },
  })
  socket.send(JSON.stringify(backlog))
  const retry = { ...threshold, source: 'http', revision: 4 }
  assert.deepEqual(await exchange(socket, retry), thresholdReceipt(retry))
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /HTTP.*触发/)
  assert.match(sent[0].text, /可能重复/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')), 'delivered')
  const again = { ...retry, revision: 5 }
  assert.deepEqual(await exchange(socket, again), thresholdReceipt(again))
  assert.equal(sent.length, 1)
})
