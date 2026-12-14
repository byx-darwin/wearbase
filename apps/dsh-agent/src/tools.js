import { defineTool } from '@deepseek-ai/dsh-tools'
import { audiences, scopes } from './channel.js'

export const name = 'wearbase-metrics'
export const inject = ['tools', 'wearbaseAgent']
export function apply(ctx) {
  registerMetrics(ctx, (args) => ctx.wearbaseAgent.metrics(args))
}

export function registerMetrics(ctx, execute) {
  ctx.tools.register(
    defineTool({
      name: 'wearbase_metrics',
      description:
        '查询 Traceway 的 WearBase 业务请求量、QPS、平均耗时、P95、P99、4xx 和 5xx 错误率。默认 5 分钟全部业务，排除管理端。by_endpoint 每页 25 条，使用 next_offset 继续。endpoint 只接受已注册接口名。时间窗只支持 5、15、60 分钟。postgres 和 redis 仅支持 summary，不传 endpoint 或 offset，可查探测失败率、延迟、平均连接数和缓存命中率。PostgreSQL 含提交、回滚和死锁速率，Redis 含平均内存字节数、命令和淘汰速率。',
      parameters: {
        scope: { type: 'string', enum: scopes, required: true },
        audience: { type: 'string', enum: audiences },
        window_minutes: { type: 'number' },
        offset: { type: 'number' },
        endpoint: { type: 'string' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute,
    }),
  )
}
