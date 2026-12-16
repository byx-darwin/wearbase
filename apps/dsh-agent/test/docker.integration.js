import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, task, patch } from './fixture.js'
import { createWorker } from '../src/worker.js'
import { verifyInDocker, withPatchedTree } from '../src/isolation.js'

test('本机已有 Node 镜像中无网络、无特权离线验证。失败不生成 MR', async (t) => {
  const { config, run, approve, base, incident } = await fixture(t)
  config.image = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', 'node:22-bookworm-slim'], {
    encoding: 'utf8',
  }).trim()
  const worker = createWorker(config, { run })
  await worker(task(incident))
  const completed = await worker(task(approve, 'validate'))
  assert.match(completed.report, /Web/)
  await assert.rejects(
    withPatchedTree(config.repository, base, patch.replace('true', 'null'), undefined, (dir, target) =>
      verifyInDocker(config.image, dir, target),
    ),
    /verification_failed/,
  )
})
