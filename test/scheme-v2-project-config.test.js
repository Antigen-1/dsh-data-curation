import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  PROJECT_CONFIG_NAME,
  configHashOf,
  loadProjectConfig,
  parseProjectConfig,
} from '../lib/rules/scheme/v2/project-config.js'

function tempProject () {
  return mkdtempSync(join(tmpdir(), 'dsh-project-config-'))
}

function config (overrides = {}) {
  return JSON.stringify({
    version: 1,
    mounts: {
      entries: [
        { hostPath: 'data', guestPath: '/mnt/data', mode: 'r-x' },
      ],
    },
    ...overrides,
  })
}

test('project config parses mounts and hashes stably', () => {
  const parsed = parseProjectConfig(config())
  assert.equal(parsed.mounts.length, 1)
  assert.equal(parsed.mounts[0].guestPath, '/mnt/data')
  assert.equal(parsed.mounts[0].mode, 'r-x')
  assert.equal(parsed.shell.enabled, false)
  assert.match(parsed.configHash, /^sha256:[0-9a-f]{64}$/)
  assert.equal(parsed.configHash, configHashOf(JSON.parse(config())))
})

test('project config rejects unknown keys and bad versions', () => {
  assert.throws(
    () => parseProjectConfig(JSON.stringify({ version: 1, mounts: { entries: [], extra: true } })),
    (error) => error.code === 'E-CONFIG-SCHEMA',
  )
  assert.throws(
    () => parseProjectConfig(JSON.stringify({ version: 2 })),
    (error) => error.code === 'E-CONFIG-VERSION',
  )
})

test('project config requires rwx for sync and /mnt guest paths', () => {
  assert.throws(
    () => parseProjectConfig(config({ mounts: { entries: [
      { hostPath: 'data', guestPath: '/mnt/data', mode: 'r-x', sync: 'on-close' },
    ] } })),
    (error) => error.code === 'E-CONFIG-MOUNT',
  )
  assert.throws(
    () => parseProjectConfig(config({ mounts: { entries: [
      { hostPath: 'data', guestPath: '/tmp/data', mode: 'r-x' },
    ] } })),
    (error) => error.code === 'E-CONFIG-MOUNT',
  )
})

test('project config rejects absolute host paths unless opted in', () => {
  const absolute = config({ mounts: { entries: [
    { hostPath: 'C:\\outside', guestPath: '/mnt/data', mode: 'r-x' },
  ] } })
  assert.throws(() => parseProjectConfig(absolute), (error) => error.code === 'E-CONFIG-MOUNT')
  const allowed = parseProjectConfig(JSON.stringify({
    version: 1,
    mounts: {
      allowAbsoluteHostPaths: true,
      entries: [{ hostPath: 'C:\\outside', guestPath: '/mnt/data', mode: 'r-x' }],
    },
  }))
  assert.equal(allowed.mounts[0].hostPath, 'C:\\outside')
})

test('project config rejects case-insensitive duplicate guest paths', () => {
  assert.throws(
    () => parseProjectConfig(config({ mounts: { entries: [
      { hostPath: 'a', guestPath: '/mnt/Data', mode: 'r-x' },
      { hostPath: 'b', guestPath: '/mnt/data', mode: 'r-x' },
    ] } })),
    (error) => error.code === 'E-CONFIG-MOUNT' && error.path.includes('guestPath'),
  )
})

test('absolute host path opt-in is reported as a warning', () => {
  const parsed = parseProjectConfig(JSON.stringify({
    version: 1,
    mounts: {
      allowAbsoluteHostPaths: true,
      entries: [{ hostPath: 'C:\\outside', guestPath: '/mnt/data', mode: 'r-x' }],
    },
  }))
  assert.equal(parsed.warnings.length, 1)
  assert.equal(parsed.warnings[0].code, 'E-CONFIG-ABSOLUTE-HOST')
})

test('project config accepts fixed shell tools in 0.28', () => {
  const parsed = parseProjectConfig(config({
    shell: {
      enabled: true,
      tools: [{
        id: 'echo',
        executable: 'node',
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
        cwd: '/mnt/data',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        env: { LANG: 'C' },
      }],
    },
  }))
  assert.equal(parsed.shell.enabled, true)
  assert.equal(parsed.shell.tools[0].id, 'echo')
  assert.deepEqual(parsed.shell.tools[0].args, ['-e', 'process.stdin.pipe(process.stdout)'])
})

test('project config defaults shell output to the transport-safe cap', () => {
  const parsed = parseProjectConfig(config({
    shell: {
      enabled: true,
      tools: [{
        id: 'echo',
        executable: 'node',
        args: ['-e', 'process.stdin.pipe(process.stdout)'],
        cwd: '/mnt/data',
      }],
    },
  }))
  assert.equal(parsed.shell.tools[0].maxOutputBytes, 48 * 1024)
})

test('loadProjectConfig returns null for a missing file and reads once', () => {
  const root = tempProject()
  try {
    assert.equal(loadProjectConfig(root), null)
    writeFileSync(join(root, PROJECT_CONFIG_NAME), config())
    const first = loadProjectConfig(root)
    const second = loadProjectConfig(root)
    assert.equal(first.configHash, second.configHash)
    assert.equal(first.file, join(root, PROJECT_CONFIG_NAME))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
