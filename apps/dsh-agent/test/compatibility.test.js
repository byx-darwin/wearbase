import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))

test('插件和锁文件只声明已验证的 DSH 工具版本', () => {
  const tools = '@deepseek-ai/dsh-tools'
  const versions = manifest.peerDependencies[tools].split(/\s*\|\|\s*/)
  assert.deepEqual(versions.sort(), ['0.1.7-alpha.2', '0.1.7-rc.2', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'])
  assert.equal(lock.packages[''].peerDependencies[tools], manifest.peerDependencies[tools])
  assert.ok(versions.includes(lock.packages['node_modules/' + tools].version))
})
