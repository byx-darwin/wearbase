import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const env = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
}
const run = (cmd, args, cwd, signal) => exec(cmd, args, { cwd, signal, env, timeout: 30_000 })
export const digestPattern = /^sha256:[0-9a-f]{64}$/
export const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

export async function head(repository, signal) {
  const { stdout } = await run('git', ['rev-parse', '--verify', 'HEAD^{commit}'], repository, signal)
  if (!commitPattern.test(stdout.trim())) throw Error('invalid_repository')
  return stdout.trim().toLowerCase()
}

// Only modifications to one existing source file. Parse the complete header and each
// hunk, so the patch cannot smuggle a second file, modes, binary data or renames.
export function patchTarget(patch) {
  const lines = patch.split('\n')
  if (lines[0].startsWith('diff --git ')) {
    const path = /^diff --git a\/(\S+) b\/\1$/.exec(lines.shift())?.[1]
    if (/^index [a-f0-9]+\.\.[a-f0-9]+( 100644)?$/.test(lines[0])) lines.shift()
    if (!path || lines[0] !== '--- a/' + path) throw Error('invalid_patch')
  }
  const path = /^--- a\/(\S+)$/.exec(lines.shift())?.[1]
  if (
    !path ||
    path.includes('..') ||
    lines.shift() !== '+++ b/' + path ||
    !/^apps\/(server\/src\/(?:[\w-]+\/)*[\w.-]+\.rs|web\/src\/(?:[\w-]+\/)*[\w.-]+\.tsx?)$/.test(path) ||
    /(?:\.test|\.spec)\.tsx?$/.test(path) ||
    lines.pop() !== '' ||
    !lines[0]?.startsWith('@@ ') ||
    !lines.some((line) => /^[+-]/.test(line))
  ) {
    throw Error('invalid_patch')
  }
  for (const line of lines) {
    if (!/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*|[ +\-].*)$/.test(line) || /^(?:--- |\+\+\+ )/.test(line))
      throw Error('invalid_patch')
  }
  return { path, target: path.startsWith('apps/server/') ? 'rust' : 'web' }
}

// Extract committed files only, never the developer's checkout, .git or untracked files.
export async function withPatchedTree(repository, base, patch, signal, check) {
  const { path, target } = patchTarget(patch)
  const dir = await mkdtemp(join(tmpdir(), 'wearbase-verify-'))
  const source = join(dir, 'src')
  try {
    const { stdout } = await run('git', ['ls-tree', '-r', '-z', base], repository, signal)
    const entries = stdout.split('\0').filter(Boolean)
    if (
      entries.some((entry) => !/^100(?:644|755) blob /.test(entry)) ||
      !entries.some((entry) => entry.endsWith('\t' + path))
    )
      throw Error('invalid_tree')
    await mkdir(source)
    await chmod(source, 0o755)
    const archive = join(dir, 'base.tar')
    await run('git', ['archive', '--format=tar', '-o', archive, base], repository, signal)
    await run('tar', ['-xf', archive, '-C', source, '--exclude=.env*', '--exclude=.git'], dir, signal)
    const diff = join(dir, 'review.diff')
    await writeFile(diff, patch, { mode: 0o600 })
    await run('git', ['apply', '--whitespace=error', diff], source, signal)
    // The archive has no .git directory. Never install a toolchain or start a build here.
    if (check) {
      // Keep the parent private. UID 65534 needs read/traverse even with a 077 umask.
      await run('chmod', ['-R', 'a+rX', source], dir, signal)
      return await check(source, target, signal)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export const commands = Object.freeze({
  // Use the bundled LLVM linker to avoid GNU ld exhausting memory on the server integration tests.
  rust: 'CARGO_INCREMENTAL=0 RUSTFLAGS="-C link-arg=-B$(rustc --print target-libdir)/../bin/gcc-ld -C link-arg=-fuse-ld=lld" cargo test --workspace --all-features --locked --offline -j 2',
  web: 'npm --offline --prefix apps/web test && npm --offline --prefix apps/web run build',
})

// Dependencies are pre-baked into a trusted local image (CARGO_HOME and /node_modules).
// The child receives no credentials, checkout write access, runtime socket or network.
export async function verifyInDocker(image, source, target, signal) {
  if (!digestPattern.test(image) || !Object.hasOwn(commands, target) || source.includes(',')) {
    throw Error('verification_unavailable')
  }
  const name = 'wearbase-verify-' + randomUUID()
  const dockerEnv = { PATH: process.env.PATH, HOME: process.env.HOME }
  const args = [
    'run',
    '--rm',
    '--init',
    '--pull=never',
    '--name',
    name,
    '--network=none',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=65534:65534',
    '--pids-limit=256',
    '--cpus=3',
    '--memory=6g',
    '--read-only',
    '--tmpfs=/tmp:rw,nosuid,nodev,size=4g,exec',
    '--mount',
    'type=bind,src=' + source + ',dst=/source,readonly',
    // Docker may otherwise inject proxy credentials from the local client configuration.
    ...['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'ALL_PROXY', 'NO_PROXY'].flatMap((key) => [
      '--env=' + key + '=',
      '--env=' + key.toLowerCase() + '=',
    ]),
    '--env=HOME=/tmp',
    '--env=CARGO_PROFILE_TEST_DEBUG=0',
    '--env=CARGO_NET_OFFLINE=true',
    '--entrypoint=/usr/bin/timeout',
    image,
    '-k',
    '5',
    '480',
    '/bin/sh',
    '-ec',
    'cp -R /source /tmp/work && cd /tmp/work && ' + commands[target],
  ]
  try {
    await exec('docker', args, { signal, env: dockerEnv, timeout: 500_000, maxBuffer: 4 * 1024 * 1024 })
  } catch (error) {
    if (signal?.aborted || error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      await exec('docker', ['rm', '-f', name], { env: dockerEnv, timeout: 10_000 }).catch(() => {})
    }
    throw Error(
      ['ENOENT', 125, 126, 127].includes(error.code) ? 'verification_unavailable' : 'verification_failed',
    )
  }
}
