import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SchemeV2Runtime, buildSchemeV2Pin } from '../lib/rules/index.js'

const shellRule = [
  '(library (dsh rule shell.run (1 0 0))',
  '  (export entry)',
  '  (import (rnrs base (6)) (rnrs bytevectors (6)) (dsh shell (6)))',
  '  (define (entry)',
  '    (shell-run "echo" (string->utf8 "hello"))))',
  '',
].join('\n')

const toolsRule = [
  '(library (dsh rule shell.tools (1 0 0))',
  '  (export entry)',
  '  (import (rnrs base (6)) (dsh shell (6)))',
  '  (define (entry)',
  '    (shell-tools)))',
  '',
].join('\n')

test('scheme shell library runs a configured tool and returns its result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shell-'))
  const work = join(root, 'work')
  await mkdir(work)
  try {
    await writeFile(join(root, 'dsh-data-curation.config.json'), JSON.stringify({
      version: 1,
      mounts: { entries: [{ hostPath: 'work', guestPath: '/mnt/work', mode: 'rwx' }] },
      shell: {
        enabled: true,
        tools: [{
          id: 'echo',
          executable: process.execPath,
          args: ['-e', 'process.stdin.pipe(process.stdout)'],
          cwd: '/mnt/work',
          timeoutMs: 5000,
          maxOutputBytes: 4096,
          env: {},
        }],
      },
    }))
    const pin = await buildSchemeV2Pin({
      project: 'shell-test',
      rules: [{ id: 'shell.run', version: [1, 0, 0], source: shellRule }],
    })
    const runtime = await SchemeV2Runtime.open(pin, { projectRoot: root })
    try {
      const result = await runtime.call('shell.run')
      assert.equal(result.exitCode, 0)
      assert.equal(Buffer.from(result.stdout).toString(), 'hello')
      assert.equal(result.timedOut, false)
      assert.equal(result.truncated, false)
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('supervised runtime executes a configured shell tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shell-supervised-'))
  const work = join(root, 'work')
  await mkdir(work)
  try {
    await writeFile(join(root, 'dsh-data-curation.config.json'), JSON.stringify({
      version: 1,
      mounts: { entries: [{ hostPath: 'work', guestPath: '/mnt/work', mode: 'rwx' }] },
      shell: {
        enabled: true,
        tools: [{
          id: 'echo',
          executable: process.execPath,
          args: ['-e', 'process.stdin.pipe(process.stdout)'],
          cwd: '/mnt/work',
          timeoutMs: 5000,
          maxOutputBytes: 4096,
          env: {},
        }],
      },
    }))
    const pin = await buildSchemeV2Pin({
      project: 'shell-supervised-test',
      rules: [{ id: 'shell.run', version: [1, 0, 0], source: shellRule }],
    })
    const runtime = await SchemeV2Runtime.open(pin, { projectRoot: root, supervised: true })
    try {
      const result = await runtime.call('shell.run')
      assert.equal(result.exitCode, 0)
      assert.equal(Buffer.from(result.stdout).toString(), 'hello')
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('large shell output is truncated without killing the runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shell-large-'))
  const work = join(root, 'work')
  await mkdir(work)
  try {
    await writeFile(join(root, 'dsh-data-curation.config.json'), JSON.stringify({
      version: 1,
      mounts: { entries: [{ hostPath: 'work', guestPath: '/mnt/work', mode: 'rwx' }] },
      shell: {
        enabled: true,
        tools: [{
          id: 'large',
          executable: process.execPath,
          args: ['-e', "process.stdout.write('x'.repeat(60000))"],
          cwd: '/mnt/work',
          timeoutMs: 5000,
          maxOutputBytes: 48 * 1024,
          env: {},
        }],
      },
    }))
    const pin = await buildSchemeV2Pin({
      project: 'shell-large-test',
      rules: [{ id: 'shell.run', version: [1, 0, 0], source: shellRule.replace('"echo"', '"large"') }],
    })
    const runtime = await SchemeV2Runtime.open(pin, { projectRoot: root })
    try {
      const result = await runtime.call('shell.run')
      assert.equal(result.truncated, true)
      assert.ok(Buffer.from(result.stdout).length <= 48 * 1024)
      assert.equal((await runtime.call('shell.run')).truncated, true)
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('closing the runtime terminates a running shell tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shell-close-'))
  const work = join(root, 'work')
  await mkdir(work)
  try {
    await writeFile(join(root, 'dsh-data-curation.config.json'), JSON.stringify({
      version: 1,
      mounts: { entries: [{ hostPath: 'work', guestPath: '/mnt/work', mode: 'rwx' }] },
      shell: {
        enabled: true,
        tools: [{
          id: 'slow',
          executable: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000)'],
          cwd: '/mnt/work',
          timeoutMs: 60000,
          maxOutputBytes: 4096,
          env: {},
        }],
      },
    }))
    const pin = await buildSchemeV2Pin({
      project: 'shell-close-test',
      rules: [{ id: 'shell.run', version: [1, 0, 0], source: shellRule.replace('"echo"', '"slow"') }],
    })
    const runtime = await SchemeV2Runtime.open(pin, { projectRoot: root })
    const call = runtime.call('shell.run').catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const started = Date.now()
    await runtime.close()
    await call
    assert.ok(Date.now() - started < 5000)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scheme shell library lists only configured tool ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shell-tools-'))
  const work = join(root, 'work')
  await mkdir(work)
  try {
    await writeFile(join(root, 'dsh-data-curation.config.json'), JSON.stringify({
      version: 1,
      mounts: { entries: [{ hostPath: 'work', guestPath: '/mnt/work', mode: 'rwx' }] },
      shell: {
        enabled: true,
        tools: [{
          id: 'echo',
          executable: process.execPath,
          args: ['-e', 'process.stdin.pipe(process.stdout)'],
          cwd: '/mnt/work',
          timeoutMs: 5000,
          maxOutputBytes: 4096,
          env: {},
        }],
      },
    }))
    const pin = await buildSchemeV2Pin({
      project: 'shell-tools-test',
      rules: [{ id: 'shell.tools', version: [1, 0, 0], source: toolsRule }],
    })
    const runtime = await SchemeV2Runtime.open(pin, { projectRoot: root })
    try {
      assert.deepEqual(await runtime.call('shell.tools'), ['echo'])
    } finally {
      await runtime.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
