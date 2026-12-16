import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'

const limit = 16384
const path = '/api/v1/agent/stream'
const dependencies = ['postgres', 'redis']
export const audiences = [...dependencies, 'business', 'miniapp', 'app', 'device', 'other', 'admin', 'all']
export const scopes = ['summary', 'by_endpoint', 'endpoint']

export function checkUrl(url, allowInsecure = false, host = '') {
  const u = new URL(url)
  const local = allowInsecure && u.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(u.hostname)
  if (
    host !== '' &&
    (!local ||
      typeof host !== 'string' ||
      host.length > 253 ||
      !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))
  )
    throw Error('invalid_host')
  if ((!local && u.protocol !== 'wss:') || /[@?#\\\s]/.test(url) || u.pathname !== path) {
    throw Error('invalid_url')
  }
}

// No arbitrary upstream queries. The server independently checks registered route names.
export function query(args) {
  const {
    scope = 'summary',
    audience = 'business',
    window_minutes = 5,
    offset = 0,
    endpoint,
    ...extra
  } = args
  const dependency = dependencies.includes(audience)
  if (
    (dependency && (scope !== 'summary' || args.offset !== undefined || endpoint !== undefined)) ||
    !scopes.includes(scope) ||
    !audiences.includes(audience) ||
    ![5, 15, 60].includes(window_minutes) ||
    Object.keys(extra).length ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset % 25 ||
    (scope !== 'by_endpoint' && offset) ||
    (scope === 'endpoint'
      ? typeof endpoint !== 'string' || !/^[A-Za-z0-9_.:{}*/ -]{1,256}$/.test(endpoint)
      : endpoint !== undefined)
  )
    throw Error('invalid_query')
  return {
    kind: 'metrics_query',
    request_id: randomUUID(),
    scope,
    audience,
    window_minutes,
    ...(dependency ? {} : { offset, endpoint }),
  }
}

export function validMetrics(msg, pending) {
  return (
    msg?.kind === 'metrics_result' &&
    msg.source === 'traceway' &&
    msg.request_id === pending.request_id &&
    Array.isArray(msg.items) &&
    msg.items.length <= 25 &&
    (!dependencies.includes(pending.audience) || msg.items.length === 1) &&
    msg.scope === pending.scope &&
    msg.audience === pending.audience &&
    msg.window_minutes === pending.window_minutes
  )
}

function failed(event_id, error) {
  const codes = [
    'invalid_event',
    'base_changed',
    'invalid_patch',
    'invalid_output',
    'busy',
    'unsafe_state',
    'unapproved_patch',
    'verification_unavailable',
    'verification_failed',
  ]
  const code = codes.includes(error?.message) ? error.message : 'task_unavailable'
  return {
    kind: 'failed',
    event_id,
    error_message: code,
    retryable: ['busy', 'task_unavailable'].includes(code),
  }
}

export function channel(
  { url, allowInsecure, host },
  { readToken, worker, heartbeatMs = 30000, queryTimeoutMs = 7000, backoffMs = 1000 },
) {
  checkUrl(url, allowInsecure, host)
  const events = new EventEmitter()
  let socket,
    retry,
    pending,
    attempt = 0,
    state = 'idle'
  const controller = new AbortController()

  function stop(reason = 'stopped') {
    state = reason
    controller.abort()
    clearTimeout(retry)
    pending?.reject(Error('disconnected'))
    socket?.terminate()
    events.emit('stopped', reason)
  }

  function reconnect() {
    if (controller.signal.aborted) return
    state = 'backoff'
    const delay = Math.min(30000, backoffMs * 2 ** Math.min(5, attempt++))
    retry = setTimeout(connect, delay * (0.75 + Math.random() * 0.5))
  }

  async function connect() {
    state = 'connecting'
    let token
    try {
      token = await readToken()
    } catch {
      return reconnect()
    }
    if (controller.signal.aborted) return
    if (typeof token !== 'string' || !/^[!-~]{32,256}$/.test(token)) return stop('invalid_credential')
    const ws = (socket = new WebSocket(url, {
      headers: { 'X-Agent-Token': token, ...(host ? { Host: host } : {}) },
      maxPayload: limit,
      followRedirects: false,
      perMessageDeflate: false,
      handshakeTimeout: 10000,
      rejectUnauthorized: true,
    }))
    let heartbeat,
      last = Date.now()
    const receipts = new Map()
    const connection = new AbortController()
    const inFlight = new Set()
    function send(message) {
      const encoded = JSON.stringify(message)
      if (ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > 4 * limit || Buffer.byteLength(encoded) > limit) return ws.terminate()
      ws.send(encoded)
    }
    function onEvent({ event_id, event }) {
      if (
        !event ||
        typeof event_id !== 'string' ||
        !/^[a-f0-9]{32}$/.test(event_id) ||
        event.event_id !== event_id ||
        event.source !== 'wearbase' ||
        event.reply_required !== true ||
        typeof event.payload_json !== 'string'
      )
        return ws.terminate()
      const cached = receipts.get(event_id)
      const identity = JSON.stringify(event)
      if (cached && cached.identity !== identity) return ws.terminate()
      send({ kind: 'ack', event_id })
      const result =
        cached?.result ??
        Promise.resolve()
          .then(async () => {
            const data =
              event.event_type === 'wearbase.ping'
                ? { ok: true }
                : await worker(
                    event,
                    AbortSignal.any([controller.signal, connection.signal, AbortSignal.timeout(550000)]),
                  )
            return { kind: 'result', event_id, result_json: JSON.stringify(data) }
          })
          .catch((error) => failed(event_id, error))
      if (!cached) {
        inFlight.add(result)
        result.then(() => inFlight.delete(result))
        if (receipts.size >= 32) receipts.delete(receipts.keys().next().value)
        receipts.set(event_id, { identity, result })
      }
      result.then(send)
    }
    ws.on('open', () => {
      state = 'connected'
      last = Date.now()
      heartbeat = setInterval(() => {
        if (Date.now() - last >= heartbeatMs * 3) return ws.terminate()
        send({ kind: 'heartbeat' })
      }, heartbeatMs)
      events.emit('ready')
    })
    ws.on('message', (data, binary) => {
      if (binary || controller.signal.aborted) return ws.terminate()
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        return ws.terminate()
      }
      if (
        !msg ||
        !['event', 'accepted', 'heartbeat', 'metrics_result', 'metrics_error', 'error'].includes(msg.kind)
      ) {
        return ws.terminate()
      }
      last = Date.now()
      attempt = 0
      if (msg.kind === 'event') onEvent(msg)
      else if (msg.kind === 'accepted') events.emit('accepted', msg.event_id)
      else if (msg.kind === 'error') events.emit('rejected')
      else if (pending && msg.request_id === pending.request_id) {
        if (msg.kind === 'metrics_error') {
          pending.reject(Error(/^[a-z_]{1,40}$/.test(msg.code) ? msg.code : 'query_failed'))
        } else if (msg.kind === 'metrics_result') {
          if (!validMetrics(msg, pending)) pending.reject(Error('invalid_metrics'))
          else pending.resolve(msg)
        }
      }
    })
    ws.on('unexpected-response', (_req, res) => {
      res.destroy()
      if ([400, 401, 403, 404].includes(res.statusCode)) stop('denied')
      else ws.terminate()
    })
    ws.on('error', () => ws.terminate())
    ws.on('close', async (code) => {
      clearInterval(heartbeat)
      connection.abort()
      pending?.reject(Error('disconnected'))
      if (controller.signal.aborted) return
      if (code === 4409 || code === 4403) return stop(code === 4409 ? 'replaced' : 'denied')
      // The next connection may receive a different task immediately after its ping.
      state = 'backoff'
      await Promise.all(inFlight)
      reconnect()
    })
  }

  async function metrics(args = {}) {
    const frame = query(args)
    if (socket?.readyState !== WebSocket.OPEN) throw Error('disconnected')
    if (pending) throw Error('busy')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => pending.reject(Error('timeout')), queryTimeoutMs)
      const finish = (done) => (value) => {
        clearTimeout(timer)
        pending = undefined
        done(value)
      }
      pending = { ...frame, resolve: finish(resolve), reject: finish(reject) }
      socket.send(JSON.stringify(frame))
    })
  }
  return {
    events,
    metrics,
    start() {
      if (state === 'idle') void connect()
    },
    stop,
    status: () => state,
  }
}
