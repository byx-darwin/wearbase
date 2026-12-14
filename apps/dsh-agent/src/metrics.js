import WebSocket from 'ws'
import { query, validMetrics } from './channel.js'

// Store the trusted origin alongside its token. Neither can be supplied by a model.
function credentials(value) {
  try {
    const { url, token } = JSON.parse(value)
    const target = new URL(url)
    if (
      target.protocol === 'wss:' &&
      target.pathname === '/api/v1/agent/metrics' &&
      target.href === url &&
      !/[@?#\\\s]/.test(url) &&
      typeof token === 'string' &&
      /^[a-f0-9]{64}$/.test(token)
    )
      return { url, token }
  } catch {
    // Parsing exceptions can include fragments of the credential record.
  }
  throw Error('metrics_not_configured')
}

export async function readMetrics(args, value, Socket = WebSocket) {
  const frame = query(args)
  const { url, token } = credentials(value)
  return new Promise((resolve, reject) => {
    const ws = new Socket(url, {
      headers: { 'X-Agent-Token': token },
      maxPayload: 16384,
      followRedirects: false,
      perMessageDeflate: false,
      handshakeTimeout: 7000,
      rejectUnauthorized: true,
    })
    let done = false
    const timer = setTimeout(() => finish('timeout'), 13000)
    function finish(error, result) {
      if (done) return
      done = true
      clearTimeout(timer)
      ws.terminate()
      if (error) reject(Error(error))
      else resolve(result)
    }
    ws.once('open', () => ws.send(JSON.stringify(frame)))
    ws.once('error', () => finish('connection_failed'))
    ws.once('close', () => finish('disconnected'))
    ws.once('unexpected-response', (_req, res) => {
      res.destroy()
      finish(res.statusCode === 429 ? 'rate_limited' : 'denied')
    })
    ws.once('message', (data, binary) => {
      if (binary) return finish('invalid_metrics')
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        return finish('invalid_metrics')
      }
      if (msg?.kind === 'metrics_error' && msg.request_id === frame.request_id)
        return finish(/^[a-z_]{1,40}$/.test(msg.code) ? msg.code : 'query_failed')
      if (!validMetrics(msg, frame)) return finish('invalid_metrics')
      finish(null, msg)
    })
  })
}
