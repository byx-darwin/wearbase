// Preset-local metrics access. No diagnostic worker, kit, repository or shell.
import { readMetrics } from './metrics.js'
export { readMetrics } from './metrics.js'
import { registerMetrics } from './tools.js'

export const name = 'wearbase-reader'
export const inject = ['tools', 'credentials']

export function apply(ctx) {
  registerMetrics(ctx, async (args) => {
    const record = await ctx.credentials.resolve('WEARBASE_METRICS')
    return readMetrics(args, record?.value)
  })
}
