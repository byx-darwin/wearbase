import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const token = randomBytes(32).toString('hex')
export const incident = {
  incident_id: randomBytes(16).toString('hex'),
  category: 'http.5xx',
  summary: 'POST /device/v1/test',
  version: '0.1.0',
  request_id: randomUUID(),
  occurrences: 2,
}
export const patch = `diff --git a/apps/web/src/index.ts b/apps/web/src/index.ts
--- a/apps/web/src/index.ts
+++ b/apps/web/src/index.ts
@@ -1 +1 @@
-export const healthy = false
+export const healthy = true
`
export const sha = (data) => createHash('sha256').update(data).digest('hex')
export const task = (payload, type = 'incident') => ({
  event_type: 'wearbase.' + type,
  payload_json: JSON.stringify(payload),
  event_id: randomBytes(16).toString('hex'),
  source: 'wearbase',
  reply_required: true,
})
export function frame(event) {
  return JSON.stringify({ kind: 'event', event_id: event.event_id, event })
}

export async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wearbase-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repository = join(root, 'repo')
  const stateDir = join(root, 'state')
  const web = join(repository, 'apps/web')
  await mkdir(join(web, 'src'), { recursive: true })
  await writeFile(join(web, 'src/index.ts'), 'export const healthy = false\n')
  await writeFile(
    join(web, 'package.json'),
    JSON.stringify({
      scripts: {
        build: `node -e "if(process.getuid()!==65534 || Object.keys(require('os').networkInterfaces()).some(x=>x!=='lo') || require('fs').existsSync('/source/.git')) process.exit(1)"`,
        test: "node -e \"if(!require('fs').readFileSync('src/index.ts','utf8').includes('true')) process.exit(1)\"",
      },
    }),
  )
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repository,
      encoding: 'utf8',
    }).trim()
  git('init', '-q')
  git('add', 'apps')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=dev@example.invalid',
    'commit',
    '--no-gpg-sign',
    '-qm',
    'fixture',
  )
  const base = git('rev-parse', 'HEAD')
  const config = { repository, stateDir, image: 'sha256:' + sha('fixture') }
  const deployed = { ...incident, version: base }
  const approve = { ...deployed, patch, base_commit: base, patch_sha256: sha(patch) }
  const run = async () => ({ output: { diagnosis: '修复返回值', patch } })
  return { config, git, base, approve, run, incident: deployed }
}
