import { readCredential } from '@baoyx/dsh-agent-kit'
import { Config, entry } from './agent-kit-entry.js'
import { channel } from './channel.js'
import { createWorker } from './worker.js'

export { Config }
export const name = 'wearbase-agent'
export const inject = ['agentTasks']

export function apply(ctx, raw) {
  const config = Config(raw)
  let client
  ctx.inject(['agentKitAdmin'], (ctx) =>
    ctx.agentKitAdmin.registerEntry({
      ...entry,
      health: () => {
        const detail = client?.status() ?? 'invalid_config'
        return { status: detail === 'connected' ? 'ok' : 'failed', detail }
      },
    }),
  )
  if (entry.validate(config).length) return
  client = channel(config, {
    async readToken() {
      const ref = config.tokenEnv
      return (await ctx.get('credentials')?.resolve(ref))?.value ?? (await readCredential(ref))
    },
    worker: createWorker(config, { run: (options) => ctx.agentTasks.run(options) }),
  })
  ctx.provide('wearbaseAgent', { metrics: client.metrics })
  ctx.effect(() => {
    client.start()
    return () => client.stop()
  }, 'wearbase-agent/channel')
}
