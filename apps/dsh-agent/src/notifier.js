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

function notification(item) {
  const { id, revision, category, status, occurrences } = item
  if (
    item.kind !== 'notification' ||
    Object.keys(item).length !== 6 ||
    typeof id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(id) ||
    typeof category !== 'string' ||
    !Object.hasOwn(categories, category) ||
    typeof status !== 'string' ||
    !Object.hasOwn(states, status) ||
    ![revision, occurrences].every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw Error('invalid_notification')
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
    probe = async (url) => (await https(url)).trim() === 'ok',
    probeMs = 10000,
    backoffMs = 1000,
    spacingMs = 3500,
  },
) {
  validate(config)
  const { url, host, stateDir, healthUrl } = config
  const healthFile = join(stateDir, 'health.json')
  const status = { socket: 'idle', health: 'unknown', lastProbe: 0, lastSent: 0 }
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
  function send(text, key) {
    const action = queued.then(async () => {
      if (nextSend > Date.now()) await sleep(nextSend - Date.now(), null, { signal })
      signal.throwIfAborted()
      const hook = publish ? undefined : await resolve('WEARBASE_WECOM_WEBHOOK')
      signal.throwIfAborted()
      nextSend = Date.now() + spacingMs
      if (publish) await publish(text, key)
      else await deliver(hook, text)
      status.lastSent = Date.now()
    })
    queued = action.catch(() => {})
    return action
  }
  async function health() {
    try {
      const ok = await probe(healthUrl).catch(() => false)
      if (signal.aborted) return
      status.lastProbe = Date.now()
      const state = await load(healthFile, { failures: 0, down: false, pending: [] })
      const previous = state.failures
      state.failures = ok ? 0 : Math.min(3, previous + 1)
      const down = state.failures === 3
      status.health = down ? 'down' : ok ? 'ok' : 'suspect'
      if (down !== state.down) {
        state.down = down
        // Keep both edges of the latest outages even across a prolonged messaging failure.
        state.pending.push({ down, at: Date.now() })
        if (state.pending.length > 64) state.pending.splice(0, 2)
      }
      if (previous !== state.failures) await persist(healthFile, state)
      if (state.pending.length) {
        const event = state.pending[0]
        await send(
          'WearBase · 本机探测站点' +
            (event.down ? '不可达（连续三次失败）' : '已恢复') +
            '\n' +
            new Date(event.at).toISOString(),
          'probe:' + event.at + ':' + Number(event.down),
        )
        state.pending.shift()
        await persist(healthFile, state)
      }
    } catch {
      /* Keep the durable edge for the next probe. */
    }
    if (!signal.aborted) healthTimer = setTimeout(startProbe, probeMs)
  }
  function startProbe() {
    probing = health()
  }
  async function handle(socket, item) {
    const text = notification(item)
    const file = join(stateDir, item.id + '.json')
    const seen = await load(file, 0)
    if (!Number.isSafeInteger(seen) || seen < 0) throw Error('invalid_state')
    if (item.revision > seen) {
      await send(
        text + (await resultSuffix(config.diagnosisDir, item)),
        'incident:' + item.id + ':' + item.revision,
      )
      await persist(file, item.revision)
    }
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ kind: 'notification_ack', id: item.id, revision: item.revision }))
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
      const socket = (ws = new WebSocket(url, {
        headers: { 'X-Agent-Token': token, ...(host ? { Host: host } : {}) },
        maxPayload: 16384,
        followRedirects: false,
        perMessageDeflate: false,
        handshakeTimeout: 8000,
        rejectUnauthorized: true,
      }))
      socket.on('open', () => {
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
          running = handle(socket, msg)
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
      await Promise.all([running, probing, queued])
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
