// Desktop-only delivery. No monitor credentials, diagnostic jobs, AI or shell access.
import { request } from 'node:https'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { resultSuffix } from './brief.js'

export const name = 'wearbase-notifier'
export const inject = ['credentials']

const categories = {
  'server.crash': '服务异常退出',
  'server.down': '服务不可用',
  'server.restart': '服务已重启',
  'server.recovered': '服务已恢复',
  'resource.cpu': 'CPU 使用率超限',
  'resource.memory': '内存使用率超限',
  'resource.disk': '磁盘使用率超限',
  'resource.recovered': '资源使用率已恢复',
  'postgres.down': 'PostgreSQL 本机协议探测失败',
  'postgres.recovered': 'PostgreSQL 本机协议探测已恢复',
  'redis.down': 'Redis 本机协议探测失败',
  'redis.recovered': 'Redis 本机协议探测已恢复',
  'postgres.probe_failed': 'PostgreSQL 应用探测失败',
  'postgres.probe_recovered': 'PostgreSQL 应用探测已恢复',
  'redis.probe_failed': 'Redis 应用探测失败',
  'redis.probe_recovered': 'Redis 应用探测已恢复',
  'http.5xx': '接口服务错误',
  'rust.panic': '服务发生 panic',
}
const states = {
  pending: '等待诊断',
  diagnosing: '诊断中',
  diagnosed: '已诊断',
  awaiting_review: '等待审批',
  approved: '已批准',
  rejected: '已拒绝',
  validating: '验证中',
  prepared: '已准备变更',
  failed: '处理失败',
}

const retryWarning = '\n上次投递结果未确认，本条可能重复。'
const thresholdSources = { http: 'HTTP', postgres: 'PostgreSQL', redis: 'Redis' }
const thresholdStates = { triggered: '阈值告警触发', recovered: '阈值告警已恢复' }

function thresholdNotification(item) {
  const { id, rule, revision, source, status, possible_duplicate: duplicate } = item
  if (
    item.kind !== 'threshold_notification' ||
    Object.keys(item).length !== 7 ||
    typeof id !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(id) ||
    typeof rule !== 'string' ||
    !/^[a-f0-9]{32}$/.test(rule) ||
    !Number.isSafeInteger(revision) ||
    revision <= 0 ||
    typeof source !== 'string' ||
    typeof status !== 'string' ||
    typeof duplicate !== 'boolean'
  )
    throw Error('invalid_notification')
  // As with incidents, decline future labels without dropping the shared channel.
  if (!Object.hasOwn(thresholdSources, source) || !Object.hasOwn(thresholdStates, status)) return null
  return `WearBase · ${thresholdSources[source]} · ${thresholdStates[status]}\n规则 ${rule.slice(0, 12)}  事件 ${id}`
}

function notification(item) {
  const { id, revision, category, status, occurrences } = item
  if (
    item.kind !== 'notification' ||
    Object.keys(item).length !== 6 ||
    typeof id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(id) ||
    typeof category !== 'string' ||
    typeof status !== 'string' ||
    ![revision, occurrences].every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw Error('invalid_notification')
  // A newer server may know more labels. Never forward an unrecognized value.
  if (!Object.hasOwn(categories, category) || !Object.hasOwn(states, status)) return null
  return (
    'WearBase · ' +
    categories[category] +
    ' · ' +
    states[status] +
    '\n事件 ' +
    id.slice(0, 12) +
    '  第 ' +
    revision +
    ' 版  共 ' +
    occurrences +
    ' 次'
  )
}

// No redirects, credentials in errors, ambient proxy or shared cookies.
async function https(url, body) {
  try {
    return await new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method: body ? 'POST' : 'GET',
          headers: body ? { 'Content-Type': 'application/json' } : { 'Cache-Control': 'no-cache' },
          agent: false,
          rejectUnauthorized: true,
          signal: AbortSignal.timeout(5000),
        },
        (res) => {
          let data = ''
          res.on('error', reject)
          res.setEncoding('utf8')
          res.on('data', (part) => {
            data += part
            if (data.length > 8192) res.destroy(Error('oversize'))
          })
          res.once('end', () =>
            res.complete && res.statusCode === 200 ? resolve(data) : reject(Error('failed')),
          )
        },
      )
      req.once('error', reject)
      req.end(body)
    })
  } catch {
    throw Error('request_failed')
  }
}

export async function sendWeCom(url, text) {
  if (
    typeof url !== 'string' ||
    !/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]{16,128}$/.test(url)
  )
    throw Error('invalid_webhook')
  const raw = await https(url, JSON.stringify({ msgtype: 'text', text: { content: text } }))
  try {
    if (JSON.parse(raw)?.errcode === 0) return
  } catch {
    /* never echo provider output */
  }
  throw Error('webhook_rejected')
}

async function load(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw Error('invalid_state')
  }
}
async function persist(file, value) {
  const tmp = file + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true })
  await rename(tmp, file)
}
function validate({ url, host, allowInsecure, healthUrl, stateDir }) {
  try {
    const socket = new URL(url),
      site = new URL(healthUrl)
    const local =
      allowInsecure === true && socket.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(socket.hostname)
    if (
      (local || socket.protocol === 'wss:') &&
      socket.pathname === '/api/v1/agent/notifications' &&
      site.protocol === 'https:' &&
      site.pathname === '/health' &&
      socket.href === url &&
      site.href === healthUrl &&
      !/[@?#\\\s]/.test(url + healthUrl) &&
      (!host || (local && host === site.host)) &&
      isAbsolute(stateDir)
    )
      return
  } catch {
    /* invalid configuration */
  }
  throw Error('invalid_notifier_config')
}

export function createNotifier(
  config,
  {
    resolve,
    deliver = sendWeCom,
    publish,
    isOnline,
    probe = async (url) => (await https(url)).trim() === 'ok',
    probeMs = 10000,
    backoffMs = 1000,
    spacingMs = 3500,
    sendTimeoutMs = 25000,
  },
) {
  validate(config)
  const { url, host, stateDir, healthUrl } = config
  const healthFile = join(stateDir, 'health.json')
  const status = {
    socket: 'idle',
    health: 'unknown',
    lastProbe: 0,
    lastSent: 0,
    consecutiveFailures: 0,
    probePending: 0,
    oldestProbeAt: 0,
    pending: null,
    oldestSeconds: null,
    maxFailures: null,
    queueSampleAt: 0,
  }
  let draining,
    healthUpdates = Promise.resolve()
  const abort = new AbortController()
  const signal = abort.signal
  let ws,
    retry,
    watchdog,
    healthTimer,
    probing,
    attempt = 0,
    running,
    nextSend = 0
  let queued = Promise.resolve()
  // The two independent producers share a single robot budget, including retries.
  function send(text, key, markAttempt) {
    const action = queued.then(async () => {
      if (nextSend > Date.now()) await sleep(nextSend - Date.now(), null, { signal })
      signal.throwIfAborted()
      // The Kit cannot cancel an already submitted message. Treat a late receipt as uncertain.
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('delivery_timeout')), sendTimeoutMs)
      })
      try {
        const hook = publish ? undefined : await Promise.race([resolve('WEARBASE_WECOM_WEBHOOK'), timeout])
        // Backlog can arrive before the bot authenticates. Share the delivery deadline
        // and leave the attempt marker untouched until a send is actually possible.
        while (isOnline && !(await Promise.race([isOnline(), timeout]))) {
          await Promise.race([sleep(200, null, { signal }), timeout])
        }
        signal.throwIfAborted()
        await Promise.race([markAttempt(), timeout])
        signal.throwIfAborted()
        nextSend = Date.now() + spacingMs
        await Promise.race([publish ? publish(text, key) : deliver(hook, text), timeout])
      } finally {
        clearTimeout(timer)
      }
      status.lastSent = Date.now()
      status.consecutiveFailures = 0
    })
    queued = action.catch(() => {
      if (!signal.aborted) status.consecutiveFailures++
    })
    return action
  }
  // Serialize only file mutations. Never wait for the robot while holding this queue.
  function updateHealth(edit) {
    const change = healthUpdates.then(async () => {
      const state = await load(healthFile, { failures: 0, down: false, pending: [] })
      if (edit(state)) await persist(healthFile, state)
      status.probePending = state.pending.length
      status.oldestProbeAt = state.pending[0]?.at ?? 0
      return state.pending[0]
    })
    healthUpdates = change.catch(() => {})
    return change
  }
  async function drainProbe(event) {
    const retrying = event.attempted
    await send(
      'WearBase · 本机探测站点' +
        (event.down ? '不可达（连续三次失败）' : '已恢复') +
        '\n' +
        new Date(event.at).toISOString() +
        (retrying ? retryWarning : ''),
      'probe:' + event.at + ':' + Number(event.down),
      () =>
        !retrying &&
        updateHealth((state) => {
          state.pending[0].attempted = true
          return true
        }),
    )
    await updateHealth((state) => {
      const head = state.pending[0]
      if (head.at !== event.at || head.down !== event.down) throw Error('invalid_state')
      state.pending.shift()
      return true
    })
  }
  async function health() {
    try {
      const ok = await probe(healthUrl).catch(() => false)
      if (signal.aborted) return
      status.lastProbe = Date.now()
      const event = await updateHealth((state) => {
        const previous = state.failures
        state.failures = ok ? 0 : Math.min(3, previous + 1)
        const down = state.failures === 3
        status.health = down ? 'down' : ok ? 'ok' : 'suspect'
        if (down !== state.down) {
          state.down = down
          state.pending.push({ down, at: Date.now() })
          return true
        }
        return previous !== state.failures
      })
      if (event && !draining && !signal.aborted) {
        draining = drainProbe(event)
          .catch(() => {
            // Keep this transition for the next probe, including across restarts.
          })
          .finally(() => {
            draining = undefined
          })
      }
    } catch {
      status.health = 'unknown'
    }
    if (!signal.aborted) healthTimer = setTimeout(startProbe, probeMs)
  }
  function startProbe() {
    probing = health()
  }
  async function deliverRevision(item, text) {
    const file = join(stateDir, item.id + '.json')
    const record = await load(file, 0)
    const seen = Number.isSafeInteger(record) ? record : record?.delivered
    if (!Number.isSafeInteger(seen) || seen < 0) throw Error('invalid_state')
    if (typeof record === 'object' && (!Number.isSafeInteger(record.attempting) || record.attempting <= seen))
      throw Error('invalid_state')
    if (item.revision <= seen) return
    if (record.attempting && record.attempting !== item.revision) throw Error('out_of_order')
    const suffix = await resultSuffix(config.diagnosisDir, item)
    // A crash during publication leaves an uncertain attempt, never a false ACK.
    await send(
      text + suffix + (record.attempting ? retryWarning : ''),
      'incident:' + item.id + ':' + item.revision,
      () => !record.attempting && persist(file, { delivered: seen, attempting: item.revision }),
    )
    await persist(file, item.revision)
  }
  async function deliverThreshold(item, text) {
    // A threshold revision is a delivery lease, not a new state. Retrying the
    // same event must acknowledge the current lease without publishing again.
    const file = join(stateDir, 'threshold-' + item.id + '.json')
    const state = await load(file, 'pending')
    if (state === 'delivered') return
    if (state !== 'pending' && state !== 'attempting') throw Error('invalid_state')
    await send(
      text + (item.possible_duplicate || state === 'attempting' ? retryWarning : ''),
      'threshold:' + item.id,
      () => state === 'pending' && persist(file, 'attempting'),
    )
    await persist(file, 'delivered')
  }
  async function handle(socket, item, negotiated) {
    const threshold = item?.kind === 'threshold_notification'
    if (threshold && !negotiated) throw Error('invalid_notification')
    const text = threshold ? thresholdNotification(item) : notification(item)
    let kind = threshold ? 'threshold_ack' : 'notification_ack'
    try {
      if (text === null) throw Error('unsupported_notification')
      if (threshold) await deliverThreshold(item, text)
      else await deliverRevision(item, text)
    } catch (error) {
      if (!negotiated) throw error
      kind = threshold ? 'threshold_nack' : 'notification_nack'
    }
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ kind, id: item.id, revision: item.revision }))
    attempt = 0
  }
  function stop(reason = 'stopped') {
    if (signal.aborted) return
    status.socket = reason
    abort.abort()
    clearTimeout(retry)
    clearTimeout(watchdog)
    clearTimeout(healthTimer)
    ws?.terminate()
  }
  function reconnect() {
    if (signal.aborted) return
    status.socket = 'backoff'
    retry = setTimeout(connect, Math.min(60000, backoffMs * 2 ** Math.min(attempt++, 6)))
  }
  function touch(socket) {
    clearTimeout(watchdog)
    watchdog = setTimeout(() => socket.terminate(), 65000)
  }
  async function connect() {
    if (signal.aborted) return
    status.socket = 'connecting'
    try {
      const token = await resolve('WEARBASE_NOTIFY_TOKEN')
      if (signal.aborted) return
      if (typeof token !== 'string' || !/^[!-~]{32,256}$/.test(token)) return reconnect()
      let negotiated = false
      const socket = (ws = new WebSocket(url, {
        headers: { 'X-Agent-Token': token, 'X-Notification-Version': '3', ...(host ? { Host: host } : {}) },
        maxPayload: 16384,
        followRedirects: false,
        perMessageDeflate: false,
        handshakeTimeout: 8000,
        rejectUnauthorized: true,
      }))
      socket.on('open', () => {
        Object.assign(status, { pending: null, oldestSeconds: null, maxFailures: null, queueSampleAt: 0 })
        status.socket = 'connected'
        touch(socket)
      })
      socket.on('message', (data, binary) => {
        if (signal.aborted) return
        try {
          if (binary) return socket.terminate()
          const msg = JSON.parse(data)
          touch(socket)
          if (msg?.kind === 'heartbeat' && Object.keys(msg).length === 1)
            return socket.send('{"kind":"heartbeat"}')
          if (running) return socket.terminate()
          if (msg?.kind === 'notification_status') {
            const { pending, oldestSeconds, maxFailures } = msg
            if (
              Object.keys(msg).length !== 4 ||
              ![pending, oldestSeconds, maxFailures].every((v) => Number.isSafeInteger(v) && v >= 0)
            )
              return socket.terminate()
            negotiated = true
            Object.assign(status, { pending, oldestSeconds, maxFailures, queueSampleAt: Date.now() })
            return
          }
          running = handle(socket, msg, negotiated)
            .catch(() => socket.terminate())
            .finally(() => {
              running = undefined
            })
        } catch {
          socket.terminate()
        }
      })
      socket.on('error', () => socket.terminate())
      socket.on('unexpected-response', (_, res) => {
        res.destroy()
        if ([401, 403].includes(res.statusCode)) status.socket = 'denied'
        socket.terminate()
      })
      socket.on('close', async (code) => {
        clearTimeout(watchdog)
        if (code === 4409) return stop('replaced')
        if (code === 4403) return stop('denied')
        await running
        reconnect()
      })
    } catch {
      reconnect()
    }
  }
  async function start() {
    if (status.socket !== 'idle') return
    status.socket = 'connecting'
    try {
      await mkdir(stateDir, { recursive: true, mode: 0o700 })
      const info = await lstat(stateDir)
      if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid())
        throw Error('unsafe_state')
      if (!signal.aborted) {
        startProbe()
        void connect()
      }
    } catch {
      stop('unsafe_state')
    }
  }
  return {
    start,
    stop: async () => {
      stop()
      await Promise.all([running, probing, draining, queued])
    },
    status: () => ({ ...status }),
  }
}
export function apply(ctx, config) {
  const notifier = createNotifier(config, {
    resolve: async (ref) => (await ctx.get('credentials').resolve(ref))?.value,
  })
  ctx.provide('wearbaseNotifier', { status: notifier.status })
  ctx.effect(() => {
    void notifier.start()
    return () => notifier.stop()
  }, 'wearbase-notifier/channel')
}
