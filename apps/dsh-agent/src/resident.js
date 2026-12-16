import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { untrusted } from '@baoyx/dsh-agent-kit'
import { labels, validBrief } from './brief.js'
import { createWorker } from './worker.js'

const fields = Object.entries(labels).map(([k, v]) => [k, { type: 'string', enum: Object.keys(v) }])
const category =
  /^(?:server\.(?:down|crash|restart|recovered)|resource\.(?:cpu|memory|disk|recovered)|(?:postgres|redis)\.(?:down|recovered|probe_failed|probe_recovered)|http\.5xx|rust\.panic)$/

// The provider only receives a projection plus excerpts selected by the trusted host.
export function createResident(config, { run, context = async () => ({}) }) {
  return createWorker(
    { ...config, eventOnlyOnMismatch: true },
    {
      async run(options, p) {
        if (!category.test(p.category)) throw Error('invalid_event')
        const { worktree, outputSchema, prompt, ...rest } = options
        const evidence = worktree ? await context(p, options.signal) : {}
        const { output } = await run({
          ...rest,
          prompt: [
            ...prompt.slice(0, -1),
            '本次只能使用给定证据。禁止调用工具。用中文简明分析，缺少日志或代码时不要推断具体根因。诊断不超过 900 字。仅在证据充分时提出补丁，补丁交人工审批。群摘要按枚举选择，字段含义如下。',
            JSON.stringify(labels),
            untrusted('evidence', { category: p.category, occurrences: p.occurrences, evidence }),
          ],
          outputSchema: {
            ...outputSchema,
            required: [...outputSchema.required, ...Object.keys(labels)],
            properties: { ...outputSchema.properties, ...Object.fromEntries(fields) },
          },
        })
        if (!validBrief(output)) throw Error('invalid_output')
        const { finding, confidence, action, diagnosis, patch } = output
        await mkdir(config.diagnosisDir, { recursive: true, mode: 0o700 })
        const tmp = join(config.diagnosisDir, randomUUID())
        await writeFile(tmp, JSON.stringify({ category: p.category, finding, confidence, action }), {
          mode: 0o600,
          flag: 'wx',
          flush: true,
        })
        await rename(tmp, join(config.diagnosisDir, p.incident_id + '.brief.json'))
        return { output: { diagnosis, patch } }
      },
    },
  )
}
