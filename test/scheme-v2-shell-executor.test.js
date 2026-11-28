import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareShellTools, runShellTool } from '../lib/rules/scheme/v2/shell-executor.js'

function fixture () {
  const root = mkdtempSync(join(tmpdir(), 'dsh-shell-exec-'))
  const mounts = [{ guestPath: '/mnt/work', hostRoot: root, execute: true }]
  return { root, mounts }
}

test('shell executor runs fixed argv with stdin and captures output', async () => {
  const { root, mounts } = fixture()
  try {
    const tools = prepareShellTools(root, [{
      id: 'echo',
      executable: process.execPath,
      args: ['-e', 'process.stdin.pipe(process.stdout)'],
      cwd: '/mnt/work',
      timeoutMs: 5000,
      maxOutputBytes: 4096,
      env: {},
    }], mounts)
    const result = await runShellTool(tools.get('echo'), Buffer.from('hello'))
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.toString(), 'hello')
    assert.equal(result.timedOut, false)
    assert.equal(result.truncated, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('shell executor enforces timeout and output limits', async () => {
  const { root, mounts } = fixture()
  try {
    const timeoutTools = prepareShellTools(root, [{
      id: 'slow',
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 1000)'],
      cwd: '/mnt/work',
      timeoutMs: 50,
      maxOutputBytes: 4096,
      env: {},
    }], mounts)
    const timedOut = await runShellTool(timeoutTools.get('slow'))
    assert.equal(timedOut.timedOut, true)

    const outputTools = prepareShellTools(root, [{
      id: 'loud',
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(1000))'],
      cwd: '/mnt/work',
      timeoutMs: 5000,
      maxOutputBytes: 10,
      env: {},
    }], mounts)
    const truncated = await runShellTool(outputTools.get('loud'))
    assert.equal(truncated.truncated, true)
    assert.ok(truncated.stdout.length <= 10)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('shell executor rejects an unconfigured tool id', async () => {
  const { root, mounts } = fixture()
  try {
    const tools = prepareShellTools(root, [], mounts)
    await assert.rejects(runShellTool(tools.get('missing')), (error) => error.code === 'E-SHELL-TOOL')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
