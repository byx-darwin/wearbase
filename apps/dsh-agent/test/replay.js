// Local-only process replay. No real DSH credentials, model or WearBase checkout.
import { execFileSync } from 'node:child_process'
import { appendFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fixture } from './fixture.js'
import { channel } from '../src/channel.js'
import { createNotifier } from '../src/notifier.js'
import { createWorker } from '../src/worker.js'

const url = process.env.WEARBASE_AGENT_URL
if (!/^ws:\/\/(127\.0\.0\.1|\[::1\]):\d+\/api\/v1\/agent\/stream$/.test(url)) throw Error('loopback_required')
const seconds = Number(process.env.WEARBASE_REPLAY_SECONDS ?? '0')
if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 3600) throw Error('invalid_duration')
let cleanup
const { config, run, base } = await fixture({
  after: (fn) => {
    cleanup = fn
  },
})
try {
  if (seconds) {
    config.image = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', 'node:22-bookworm-slim'], {
      encoding: 'utf8',
    }).trim()
  }
  const worker = createWorker(config, { run })
  const client = channel(
    { url, allowInsecure: true },
    {
      readToken: async () => process.env.WEARBASE_AGENT_TOKEN,
      async worker(event, signal) {
        const output = await worker(event, signal)
        console.log('mock_host', event.event_type, 'completed')
        return output
      },
    },
  )
  const stop = new AbortController()
  const receipts = new Map()
  let confirmed = false,
    queried = false
  function done() {
    if (!seconds && confirmed && queried) stop.abort()
  }
  client.events.on('accepted', (id) => {
    const n = (receipts.get(id) ?? 0) + 1
    receipts.set(id, n)
    if (n === 2) {
      console.log('ack_result_accepted')
      confirmed = true
      done()
    }
  })
  client.events.on('ready', async () => {
    try {
      const audiences =
        process.env.WEARBASE_REPLAY_DEPENDENCIES === '1' ? ['business', 'postgres', 'redis'] : ['business']
      for (const audience of audiences) {
        const result = await client.metrics({ scope: 'summary', audience })
        console.log(
          audience === 'business' ? 'traceway_summary' : 'traceway_' + audience,
          JSON.stringify(result.items),
        )
      }
      queried = true
    } catch (error) {
      console.log('metrics_error', error.message)
      queried = error.message === 'not_configured' && process.env.WEARBASE_REPLAY_DEPENDENCIES !== '1'
    }
    done()
  })
  client.events.on('rejected', () => {
    process.exitCode = 1
    stop.abort()
  })
  client.events.on('stopped', () => stop.abort())
  process.once('SIGINT', () => stop.abort())
  process.once('SIGTERM', () => stop.abort())
  if (process.env.WEARBASE_REPLAY_COMMIT_FILE)
    await writeFile(process.env.WEARBASE_REPLAY_COMMIT_FILE, base, { flag: 'wx', mode: 0o600 })
  const deliveryFile = process.env.WEARBASE_REPLAY_DELIVERY_FILE
  let notifier
  if (deliveryFile) {
    let failedOnce = false
    notifier = createNotifier(
      {
        url: url.replace(/stream$/, 'notifications'),
        allowInsecure: true,
        healthUrl: 'https://replay.invalid/health',
        stateDir: config.stateDir + '-notifications',
      },
      {
        resolve: async () => process.env.WEARBASE_NOTIFY_TOKEN,
        probe: async () => true,
        backoffMs: 50,
        spacingMs: 100,
        async publish(text, key) {
          // Lose the first approval delivery. Validation must not overtake its retry.
          const failed = key.endsWith(':4') && !failedOnce
          await appendFile(deliveryFile, JSON.stringify({ key, text, failed }) + '\n', { mode: 0o600 })
          if (failed) {
            failedOnce = true
            throw Error('simulated_delivery_failure')
          }
        },
      },
    )
    await notifier.start()
  }
  client.start()
  try {
    await sleep((seconds || 30) * 1000, null, { signal: stop.signal }).catch(() => {})
    if (!confirmed || !queried) process.exitCode = 1
  } finally {
    client.stop()
    await notifier?.stop()
  }
} finally {
  await cleanup()
}
