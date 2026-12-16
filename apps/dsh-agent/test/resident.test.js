import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fixture, task, patch } from './fixture.js'
import { createResident } from '../src/resident.js'
import { resultSuffix } from '../src/brief.js'

const output = {
  diagnosis: '检查连接',
  patch: '',
  finding: 'dependency',
  confidence: 'medium',
  action: 'probe',
}
test('常驻诊断仅接收受控上下文，生成摘要，重放不重复推理，不自行验证', async (t) => {
  const { config, incident, approve } = await fixture(t)
  config.diagnosisDir = join(config.stateDir, 'briefs')
  let calls = 0
  const deps = {
    run: async (o) => {
      calls++
      assert(!o.worktree)
      assert.equal(o.permissions, 'read-only')
      assert.doesNotMatch(JSON.stringify(o.prompt), /untrusted-private/)
      return { output: { ...output, patch } }
    },
  }
  const event = task({ ...incident, request_id: 'untrusted-private', summary: 'untrusted-private' })
  const first = await createResident(config, deps)(event)
  assert.equal(first.patch, patch)
  assert.deepEqual(await createResident(config, deps)(event), first)
  assert.equal(calls, 1)
  assert.match(
    await resultSuffix(config.diagnosisDir, {
      id: incident.incident_id,
      status: 'awaiting_review',
      category: incident.category,
    }),
    /依赖[\s\S]*此版本等待人工审批，最新状态以后台为准/,
  )
  await assert.rejects(
    createResident(config, deps)(task({ ...approve, patch: patch + 'x' }, 'validate')),
    /unapproved_patch/,
  )
})
test('未同步的完整版本只做事件分析，不交付补丁', async (t) => {
  const { config, incident } = await fixture(t)
  config.diagnosisDir = join(config.stateDir, 'briefs')
  const run = async (o) => {
    assert.deepEqual(o.outputSchema.properties.patch.enum, [''])
    assert(!o.worktree)
    return { output: { ...output, patch } }
  }
  const result = await createResident(config, { run })(task({ ...incident, version: 'b'.repeat(40) }))
  assert.equal(result.base_commit, '')
  assert.equal(result.patch, '')
  assert.match(result.diagnosis, /部署版本未确认/)
})
