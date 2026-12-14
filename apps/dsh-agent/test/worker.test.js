import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, incident, patch, task, sha } from './fixture.js'
import { createWorker } from '../src/worker.js'

test('只读诊断，跨租约和进程重启复用结果。验证隔离副本并准备私有 MR 产物', async (t) => {
  const { config, git, base, approve, run } = await fixture(t)
  let calls = 0
  let checks = 0
  const deps = {
    async run(options) {
      calls++
      assert.equal(options.permissions, 'read-only')
      assert.equal(options.worktree.repository, config.repository)
      assert.equal(options.outputSchema.additionalProperties, false)
      return run()
    },
    async verify(dir, target) {
      checks++
      assert.equal(target, 'web')
      assert.notEqual(dir, config.repository)
      assert.match(await readFile(join(dir, 'apps/web/src/index.ts'), 'utf8'), /true/)
    },
  }
  const worker = createWorker(config, deps)
  await assert.rejects(worker(task(approve, 'validate')), /unapproved_patch/)
  const [out, duplicate] = await Promise.all([worker(task(incident)), worker(task(incident))])
  assert.deepEqual(out, duplicate)
  assert.deepEqual(out, { base_commit: base, ...(await run()).output })
  assert.equal(calls, 1)
  assert.equal(checks, 0)
  const restarted = createWorker(config, deps)
  assert.deepEqual(await restarted(task(incident)), out)
  assert.equal(calls, 1)
  for (const change of [
    { base_commit: sha('bad').slice(0, 40) },
    { patch_sha256: sha('other') },
    { patch: patch + '\n', patch_sha256: sha(patch + '\n') },
    { command: 'foo' },
    { incident_id: 'other' },
  ]) {
    await assert.rejects(restarted(task({ ...approve, ...change }, 'validate')))
  }
  assert.equal(checks, 0)
  const result = await restarted(task(approve, 'validate'))
  assert.match(result.mr_body, new RegExp(base))
  assert.deepEqual(await worker(task(approve, 'validate')), result)
  assert.equal(checks, 1)
  const receipt = JSON.parse(
    await readFile(join(config.stateDir, incident.incident_id, 'validation.json'), 'utf8'),
  )
  assert.equal(receipt.status, 'passed')
  assert.match(receipt.command, /npm --offline/)
  assert.equal(receipt.patch_sha256, approve.patch_sha256)
  assert.equal(git('status', '--porcelain'), '')
  const path = join(config.stateDir, incident.incident_id, 'change.patch')
  assert.equal(await readFile(path, 'utf8'), patch)
  assert.equal((await stat(path)).mode & 0o077, 0)
})

test('拒绝路径注入、元数据修改、不可应用的补丁、敏感及超限内容', async (t) => {
  const { config } = await fixture(t)
  for (const unsafe of [
    patch.slice(patch.indexOf('--- ')),
    patch.replaceAll('src/', 'src/../'),
    patch.replaceAll('index.ts', '.env'),
    patch.replace('--- a/', 'new file mode 100755\n--- a/'),
    patch.replace('false', 'wrong'),
    patch.replace('true', '"-----BEGIN PRIVATE KEY-----"'),
    '大'.repeat(3000),
  ]) {
    const worker = createWorker(config, {
      run: async () => ({ output: { patch: unsafe, diagnosis: 'test' } }),
    })
    await assert.rejects(worker(task(incident)))
  }
  const worker = createWorker(config, { run: async () => assert.fail('unexpected') })
  await assert.rejects(worker(task({ ...incident, command: 'untrusted' })), /invalid_event/)
  await assert.rejects(worker(task({ ...incident, incident_id: '../escape' })), /invalid_event/)
  await assert.rejects(worker(task(incident, 'exec')), /invalid_event/)
})

test('缺失验证镜像时不产生成功记录', async (t) => {
  const { config, run, approve } = await fixture(t)
  const worker = createWorker({ ...config, image: '' }, { run })
  await worker(task(incident))
  await assert.rejects(worker(task(approve, 'validate')), /verification_unavailable/)
  await assert.rejects(stat(join(config.stateDir, incident.incident_id, 'MR.md')))
  const receipt = JSON.parse(
    await readFile(join(config.stateDir, incident.incident_id, 'validation.json'), 'utf8'),
  )
  assert.equal(receipt.status, 'verification_unavailable')
})

test('拒绝未匹配到本地基线的部署提交。无修复建议时可仅回传诊断', async (t) => {
  const { config, base } = await fixture(t)
  const worker = createWorker(config, { run: async () => ({ output: { diagnosis: '只诊断', patch: '' } }) })
  await assert.rejects(worker(task({ ...incident, version: 'f'.repeat(40) })), /base_changed/)
  assert.deepEqual(await worker(task(incident)), { base_commit: base, diagnosis: '只诊断', patch: '' })
})

test('同一事件 ID 不能跨部署版本或不同服务复用代码提案', async (t) => {
  const { config, run, approve } = await fixture(t)
  const worker = createWorker(config, { run })
  const proposal = await worker(task(incident))
  assert.deepEqual(await worker(task({ ...incident, occurrences: 20 })), proposal)
  await assert.rejects(worker(task({ ...approve, version: 'another' }, 'validate')), /unapproved_patch/)
  await assert.rejects(
    createWorker({ ...config, url: 'wss://other.example/api/v1/agent/stream' }, { run })(task(incident)),
    /invalid_event/,
  )
})
