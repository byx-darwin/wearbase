// Only trusted local labels cross into the group. The full report stays in WearBase.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const labels = {
  finding: {
    configuration: '疑似配置异常',
    dependency: '疑似依赖连接异常',
    pressure: '存在资源压力',
    restart: '检测到实例更换，原因待核实',
    crash: '疑似进程异常退出',
    unavailable: '服务探测失败',
    recovered: '探测恢复，需观察稳定性',
    logic: '疑似代码逻辑异常',
    unknown: '现有证据无法确定原因',
  },
  confidence: { high: '高', medium: '中', low: '低' },
  action: {
    config: '核对近期配置与启动校验结果',
    probe: '复查依赖探测、连接数和延迟',
    capacity: '核对资源水位及负载变化',
    release: '核对发布记录和服务退出状态',
    request: '按请求标识核对错误记录和调用路径',
    observe: '观察错误率与延迟是否恢复',
    review: '在后台核对源码位置与修复建议',
  },
}
export function validBrief(data) {
  return Object.entries(labels).every(
    ([key, options]) => typeof data?.[key] === 'string' && Object.hasOwn(options, data[key]),
  )
}
export async function resultSuffix(dir, item) {
  if (!dir || !['diagnosed', 'awaiting_review'].includes(item.status) || !/^[a-f0-9]{32}$/.test(item.id))
    return ''
  try {
    const data = JSON.parse(await readFile(join(dir, item.id + '.brief.json'), 'utf8'))
    if (!validBrief(data) || data.category !== item.category) return ''
    const review = item.status === 'awaiting_review' ? '\n此版本等待人工审批，最新状态以后台为准' : ''
    return (
      '\nAI 判断 · ' +
      labels.finding[data.finding] +
      '（置信度' +
      labels.confidence[data.confidence] +
      '）' +
      '\n建议 · ' +
      labels.action[data.action] +
      review +
      '\n详情 · 管理后台 → 审计记录 → 故障事件'
    )
  } catch {
    // Missing local evidence must never block the original status notification.
    return ''
  }
}
