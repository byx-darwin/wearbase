// Dedicated DSH group plugin. No model, shell or incident execution capability.
import { readMetrics } from './metrics.js'
import { createNotifier } from './notifier.js'

export const name = 'wearbase-wecom'
export const inject = ['credentials', 'wecom', 'notify']
const labels = {
  business: '业务接口',
  miniapp: '小程序',
  device: '设备',
  app: 'App',
  other: '其他业务',
  admin: '管理端',
  all: '全服务',
  postgres: 'PostgreSQL',
  redis: 'Redis',
}
const aliases = {
  业务接口: 'business',
  业务: 'business',
  小程序: 'miniapp',
  设备: 'device',
  app: 'app',
  其他业务: 'other',
  其他业务接口: 'other',
  管理端: 'admin',
  后台: 'admin',
  全服务: 'all',
  全部接口: 'all',
  全部: 'all',
  pg: 'postgres',
  postgresql: 'postgres',
  postgres: 'postgres',
  redis: 'redis',
}
const help =
  'WearBase 只读查询示例\n最近5分钟全服务 P95、P99 和错误率\n小程序 各接口 第1页\n管理端 接口 GET /路径\nPG 15分钟 或 Redis 60分钟\n默认业务接口（不含管理端），支持5、15、60分钟。'
const endpointPattern = /^[A-Za-z0-9_.:{}*/ -]{1,256}$/

export function parseQuestion(input) {
  if (typeof input !== 'string' || input.length > 340 || /[\r\n]/.test(input)) return null
  let text = input.trim().replace(/[?？。！!]+$/, '')
  const endpoint = text.match(/(?:^|\s)接口\s+(.+)$/)?.[1]
  if (endpoint) {
    if (!endpointPattern.test(endpoint)) return null
    text = text.slice(0, text.lastIndexOf('接口'))
  }
  const args = { audience: 'business', window_minutes: 5, scope: 'summary' }
  let audience = false,
    minutes = false,
    page = false,
    metric = false
  const tokens = text
    .toLowerCase()
    .replace(/一个小时|1小时/g, '60分钟')
    .replace(/[\s，,、和与的]/g, '')
    .replace(/^(?:请)?(?:帮我)?(?:查询|查一下|查|看一下|看看)?/, '')
  const rest = tokens.replace(
    /最近|近|过去|([0-9]+)(?:分钟|min|m)|第([0-9]+)页|各接口|每个接口|分接口|业务接口|其他业务接口|其他业务|业务|小程序|设备|app|管理端|后台|全服务|全部接口|全部|postgresql|postgres|pg|redis|p95|p99|qps|4xx|5xx|错误率|失败率|请求量|平均耗时|延迟|连接数|命中率|内存|指标|多少|是多少|怎么样|如何/g,
    (word, window, num) => {
      if (window) {
        if (minutes || ![5, 15, 60].includes(+window)) return '?'
        minutes = true
        args.window_minutes = +window
      } else if (num) {
        if (page || +num < 1 || +num > 1000) return '?'
        page = true
        args.offset = (+num - 1) * 25
      } else if (Object.hasOwn(aliases, word)) {
        if (audience) return '?'
        audience = true
        args.audience = aliases[word]
      } else if (['各接口', '每个接口', '分接口'].includes(word)) {
        args.scope = 'by_endpoint'
      } else if (!['最近', '近', '过去', '多少', '是多少', '怎么样', '如何'].includes(word)) metric = true
      return ''
    },
  )
  if (
    rest ||
    (!audience && !metric && !endpoint && args.scope === 'summary') ||
    (page && args.scope !== 'by_endpoint')
  )
    return null
  if (endpoint) {
    if (args.scope !== 'summary') return null
    args.scope = 'endpoint'
    args.endpoint = endpoint
  }
  if (args.scope !== 'summary' && ['postgres', 'redis'].includes(args.audience)) return null
  return args
}
function num(v) {
  if (!Number.isFinite(v) || v < 0) return '—'
  // Preserve low-volume rates such as a single request in a 5-minute window.
  return String(+(v > 0 && v < 0.01 ? v.toPrecision(2) : v.toFixed(2)))
}
function measure(value, unit) {
  const n = num(value)
  return n === '—' ? n : n + unit
}
function rate(label, row, count, failures) {
  const value = row.error_rate_pct
  const known = Number.isFinite(count) && count > 0 && Number.isFinite(value) && value >= 0
  const dot = !known ? '⚪' : value > 0 || failures > 0 ? '🟠' : '🟢'
  return `${dot} **${label} ${known ? measure(value, '%') : '—'}**`
}
function latency(row, label) {
  return [
    `**${label}**　平均 ${measure(row.avg_ms, ' ms')}`,
    `P95 ${measure(row.p95_ms, ' ms')}　·　P99 ${measure(row.p99_ms, ' ms')}`,
  ]
}
function databaseBlock(row, audience) {
  if (row.probes === 0) return ['无探测样本']
  const redis = audience === 'redis'
  const memory = Number.isFinite(row.memory_bytes_avg) ? row.memory_bytes_avg / 1048576 : null
  return [
    rate('失败率', row, row.probes, row.failures) +
      `　探测 ${num(row.probes)} 次，失败 ${num(row.failures)} 次`,
    '',
    ...latency(row, '探测延迟'),
    '',
    redis ? '**连接与内存**' : '**连接与事务**',
    `平均连接 ${num(row.connections_avg)}　·　缓存命中率 ${measure(row.cache_hit_pct, '%')}`,
    ...(redis
      ? [
          `平均内存 ${measure(memory, ' MiB')}`,
          `命令 ${measure(row.commands_per_second, '/s')}　·　淘汰 ${measure(row.evictions_per_second, '/s')}`,
        ]
      : [
          `提交 ${measure(row.commits_per_second, '/s')}　·　回滚 ${measure(row.rollbacks_per_second, '/s')}　·　死锁 ${measure(row.deadlocks_per_second, '/s')}`,
        ]),
  ]
}
function httpBlock(row, compact) {
  const title =
    typeof row.endpoint === 'string' && endpointPattern.test(row.endpoint) ? ['`' + row.endpoint + '`'] : []
  if (row.requests === 0) return [...title, '无请求样本']
  return [
    ...title,
    rate('5xx 错误率', row, row.requests, row.errors_5xx),
    `请求 ${num(row.requests)}　·　QPS ${num(row.qps)}`,
    `4xx ${num(row.errors_4xx)}　·　5xx ${num(row.errors_5xx)}`,
    ...(compact ? [] : ['']),
    ...latency(row, '请求耗时'),
  ]
}
export function formatMetrics({ audience, window_minutes, items, next_offset, scope }) {
  const lines = [`**${labels[audience]} · 近 ${window_minutes} 分钟**`]
  const database = audience === 'postgres' || audience === 'redis'
  for (const row of items) {
    if (lines.length > 1 || scope === 'by_endpoint') lines.push('')
    lines.push(...(database ? databaseBlock(row, audience) : httpBlock(row, scope === 'by_endpoint')))
  }
  if (!items.length) lines.push('窗口内无样本')
  if (scope === 'by_endpoint' && Number.isSafeInteger(next_offset))
    lines.push('', `下一页　${labels[audience]} ${window_minutes}分钟 各接口 第${next_offset / 25 + 1}页`)
  lines.push('', '> WearBase 测试站 · Traceway')
  return lines.join('\n')
}

export function bindGroup(wecom, chatId, read) {
  if (typeof chatId !== 'string' || !chatId.trim()) throw Error('group_required')
  let busy = false,
    last = 0
  return wecom.onMessage({ conversationId: chatId }, async (msg, { reply }) => {
    if (msg.chatType !== 'group' || msg.conversationId !== chatId || msg.messageType !== 'text') return
    const args = parseQuestion(msg.content)
    let text = help
    if (args) {
      if (busy || Date.now() - last < 3000) text = '查询频繁，请稍后再试。'
      else {
        busy = true
        last = Date.now()
        try {
          text = formatMetrics(await read(args))
        } catch {
          text = '指标查询失败，请检查接口名、时间范围或稍后重试。'
        } finally {
          busy = false
        }
      }
    }
    const response = await reply({ markdown: text })
    if (!response?.results?.[0]?.ok) throw Error('wecom_reply_failed')
  })
}

export async function sendAlert(notify, chatId, text, key) {
  const { deliveries } = await notify.send({ targets: { wecom: { chatId } }, text, idempotencyKey: key })
  const receipt = deliveries?.[0]
  if (
    deliveries?.length !== 1 ||
    receipt.channel !== 'wecom' ||
    receipt.results?.length !== 1 ||
    !receipt.results[0]?.ok ||
    !receipt.results[0].messageId
  )
    throw Error('wecom_delivery_unconfirmed')
}

export function apply(ctx, { chatId, notifier }) {
  const resolve = async (ref) => (await ctx.credentials.resolve(ref))?.value
  const inbox = bindGroup(ctx.wecom, chatId, async (args) =>
    readMetrics(args, await resolve('WEARBASE_METRICS')),
  )
  const client =
    notifier &&
    createNotifier(notifier, {
      resolve,
      // The subscription's ready promise only covers the initial login, not reconnects.
      isOnline: async () => (await ctx.wecom.status()).online === true,
      publish: (text, key) => sendAlert(ctx.notify, chatId, text, key),
    })
  ctx.provide('wearbaseWecom', { ready: inbox.ready, status: () => client?.status() })
  ctx.effect(() => {
    if (client) void client.start()
    return async () => {
      await inbox.close()
      await client?.stop()
    }
  }, 'wearbase-wecom')
}
