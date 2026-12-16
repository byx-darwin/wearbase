import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, patch, task, sha } from './fixture.js'
import { createWorker } from '../src/worker.js'

function advanceHead(git) {
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--no-gpg-sign',
    '--allow-empty',
    '-qm',
    'advance',
  )
}

test('只读诊断，跨租约和进程重启复用结果。验证隔离副本并准备私有 MR 产物', async (t) => {
  const { config, git, base, approve, run, incident } = await fixture(t)
  let calls = 0
  let checks = 0
  const deps = {
    async run(options) {
      calls++
      assert.equal(options.permissions, 'read-only')
      for (const term of ['现象', '证据', '置信', '未确认', '最小修复', '验证方法']) {
        assert.ok(
          options.prompt.some((line) => line.includes(term)),
          term,
        )
      }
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
  const { config, incident } = await fixture(t)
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
  const { config, run, approve, incident } = await fixture(t)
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
  const { config, base, incident } = await fixture(t)
  const worker = createWorker(config, { run: async () => ({ output: { diagnosis: '只诊断', patch: '' } }) })
  await assert.rejects(worker(task({ ...incident, version: 'f'.repeat(40) })), /base_changed/)
  assert.deepEqual(await worker(task(incident)), { base_commit: base, diagnosis: '只诊断', patch: '' })
})

test('同一事件 ID 不能跨部署版本或不同服务复用代码提案', async (t) => {
  const { config, run, approve, incident } = await fixture(t)
  const worker = createWorker(config, { run })
  const proposal = await worker(task(incident))
  assert.deepEqual(await worker(task({ ...incident, occurrences: 20 })), proposal)
  await assert.rejects(worker(task({ ...approve, version: 'another' }, 'validate')), /unapproved_patch/)
  await assert.rejects(
    createWorker({ ...config, url: 'wss://other.example/api/v1/agent/stream' }, { run })(task(incident)),
    /invalid_event/,
  )
})

test('标签、短 SHA 和缺失版本仅保留诊断，即使模型返回了可用补丁', async (t) => {
  const { config, base, incident, run } = await fixture(t)
  for (const version of ['unknown', 'v0.1.0', '', base.slice(0, 8), base + '-dirty']) {
    const input = { ...incident, version, incident_id: sha(version).slice(0, 32) }
    const worker = createWorker(config, {
      async run(options) {
        assert.deepEqual(options.outputSchema.properties.patch.enum, [''])
        return run()
      },
    })
    const result = await worker(task(input))
    assert.equal(result.patch, '')
    assert.equal(result.base_commit, '')
    assert.match(result.diagnosis, /版本未确认/)
    assert.deepEqual(await worker(task(input)), result)
    const cache = await readFile(join(config.stateDir, input.incident_id, 'diagnosis.json'), 'utf8')
    assert.ok(!cache.includes('diff --git'))
  }
})

test('无版本的长诊断保留提示和完整字符，符合字节上限', async (t) => {
  const { config, incident } = await fixture(t)
  const worker = createWorker(config, {
    run: async () => ({ output: { diagnosis: '现象' + '测'.repeat(1363), patch: '' } }),
  })
  const result = await worker(task({ ...incident, version: '' }))
  assert.match(result.diagnosis, /版本未确认.*现象测+…$/)
  assert.ok(Buffer.byteLength(result.diagnosis) <= 4096)
})

test('完整部署 SHA 忽略大小写，审批后仍按原始提交验证', async (t) => {
  const { config, incident, approve, run } = await fixture(t)
  const version = incident.version.toUpperCase()
  const worker = createWorker(config, { run, verify: async () => {} })
  assert.equal((await worker(task({ ...incident, version }))).patch, patch)
  assert.ok((await worker(task({ ...approve, version }, 'validate'))).report)
})

test('旧缓存中的未绑定版本补丁及验证回执不可重放', async (t) => {
  const { config, incident, approve, run, base } = await fixture(t)
  const old = { ...incident, version: 'release' }
  const worker = createWorker(config, { run, verify: () => assert.fail('unexpected verification') })
  await worker(task(old))
  const dir = join(config.stateDir, incident.incident_id)
  const file = join(dir, 'diagnosis.json')
  const record = JSON.parse(await readFile(file, 'utf8'))
  record.result = { ...(await run()).output, base_commit: base }
  await writeFile(file, JSON.stringify(record))
  await writeFile(join(dir, 'prepared.json'), JSON.stringify({ report: 'old' }))
  await assert.rejects(worker(task(old)), /base_changed/)
  await assert.rejects(worker(task({ ...approve, version: old.version }, 'validate')), /unapproved_patch/)
})

test('审批后仓库基线变化时，不复用旧提案或已完成的 MR 回执', async (t) => {
  const { config, git, incident, approve, run } = await fixture(t)
  const worker = createWorker(config, { run, verify: async () => {} })
  await worker(task(incident))
  await worker(task(approve, 'validate'))
  advanceHead(git)
  await assert.rejects(worker(task(incident)), /base_changed/)
  await assert.rejects(worker(task(approve, 'validate')), /base_changed/)
})

test('部署版本不明时只使用事件，不挂载项目也不依赖本地 HEAD', async (t) => {
  const { config, incident } = await fixture(t)
  const worker = createWorker(
    { ...config, repository: join(config.repository, 'missing') },
    {
      async run(options) {
        assert.equal(options.worktree, undefined)
        assert.doesNotMatch(options.prompt.join(' '), /相对源码位置|分析本工作树/)
        return { output: { diagnosis: '请检查探活时间', patch: '' } }
      },
    },
  )
  assert.match((await worker(task({ ...incident, version: 'release' }))).diagnosis, /版本未确认.*探活时间/)
})

test('旧版标签诊断不复用错误基线和源码推断', async (t) => {
  const { config, incident, base, run } = await fixture(t)
  const input = task({ ...incident, version: 'release' })
  const worker = createWorker(config, { run })
  const expected = await worker(input)
  const file = join(config.stateDir, incident.incident_id, 'diagnosis.json')
  const record = JSON.parse(await readFile(file, 'utf8'))
  delete record.eventOnly
  record.result = { diagnosis: '旧源码推断', patch: '', base_commit: base }
  await writeFile(file, JSON.stringify(record))
  assert.deepEqual(await worker(input), expected)
})

test('空补丁诊断重投仍核对部署版本和 HEAD', async (t) => {
  const { config, git, incident } = await fixture(t)
  const worker = createWorker(config, { run: async () => ({ output: { diagnosis: '已分析', patch: '' } }) })
  await worker(task(incident))
  advanceHead(git)
  await assert.rejects(worker(task(incident)), /base_changed/)
})

test('旧验证结果不能代替当前镜像和已批准补丁的验证证据', async (t) => {
  const { config, incident, approve, run } = await fixture(t)
  const worker = createWorker(config, { run, verify: async () => {} })
  await worker(task(incident))
  const request = task(approve, 'validate')
  await worker(request)
  for (const image of ['', 'sha256:' + sha('other')]) {
    const changed = createWorker({ ...config, image }, { run })
    await assert.rejects(changed(request), /verification_unavailable/)
  }
  const dir = join(config.stateDir, incident.incident_id)
  const file = join(dir, 'validation.json')
  const receipt = JSON.parse(await readFile(file, 'utf8'))
  for (const change of [
    { status: 'verification_failed' },
    { patch_sha256: sha('other') },
    { command: 'other' },
  ]) {
    await writeFile(file, JSON.stringify({ ...receipt, ...change }))
    await assert.rejects(worker(request), /unsafe_state/)
  }
  await writeFile(file, JSON.stringify(receipt))
  await writeFile(join(dir, 'change.patch'), 'different')
  await assert.rejects(worker(request), /unsafe_state/)
})
