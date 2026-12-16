import Schema from '@deepseek-ai/schemastery'
import { isAbsolute, relative, sep } from 'node:path'
import { checkUrl } from './channel.js'
import { digestPattern } from './isolation.js'

export const Config = Schema.object({
  url: Schema.string().default(''),
  host: Schema.string().default(''),
  allowInsecure: Schema.boolean().default(false),
  tokenEnv: Schema.string().default('WEARBASE_AGENT_TOKEN'),
  repository: Schema.string().default(''),
  stateDir: Schema.string().default(''),
  image: Schema.string().default(''),
})

function outside(parent, child) {
  const path = relative(parent, child)
  return path === '..' || path.startsWith('..' + sep) || isAbsolute(path)
}

export const entry = {
  id: 'wearbase-agent',
  label: 'WearBase 故障与指标',
  schema: (value) => Config(value),
  validate(config) {
    const errors = []
    const report = (path, message) => errors.push({ path, message })
    try {
      checkUrl(config.url, config.allowInsecure, config.host)
    } catch {
      report('url', '请检查 WearBase WebSocket 地址')
    }
    if (!/^WEARBASE_AGENT_TOKEN(?:_[A-Z0-9_]+)?$/.test(config.tokenEnv))
      report('tokenEnv', '请指定 WearBase 专用凭据名')
    if (!isAbsolute(config.repository)) report('repository', '仓库必须使用绝对路径')
    if (
      !isAbsolute(config.stateDir) ||
      !outside(config.repository, config.stateDir) ||
      !outside(config.stateDir, config.repository)
    )
      report('stateDir', '状态目录必须独立于仓库且使用绝对路径')
    if (config.image && !digestPattern.test(config.image)) report('image', '指定本地 sha256 镜像 ID')
    return errors
  },
  fields: [
    { path: 'url', label: 'WearBase WebSocket 地址' },
    { path: 'host', label: '回环隧道的服务端域名（可选）' },
    { path: 'allowInsecure', label: '仅回环测试允许 ws', kind: 'boolean' },
    { path: 'tokenEnv', label: '专用凭据名' },
    { path: 'repository', label: '独立干净 Git 仓库' },
    { path: 'stateDir', label: '私有状态及 MR 目录' },
    { path: 'image', label: '离线验证镜像 ID' },
  ],
  secrets: [{ label: 'WearBase Agent 令牌', refFrom: 'tokenEnv', ref: 'WEARBASE_AGENT_TOKEN' }],
  dependsOn: ['agent-kit-agent-tasks'],
}
export default entry
