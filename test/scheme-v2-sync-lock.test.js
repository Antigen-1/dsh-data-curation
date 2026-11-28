import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SerialQueue, withMountLocks } from '../lib/rules/scheme/v2/sync-lock.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('withMountLocks serializes writers for the same host root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mount-lock-'))
  try {
    const events = []
    const first = withMountLocks([root], async () => {
      events.push('first-start')
      await sleep(80)
      events.push('first-end')
    }, { timeoutMs: 1000 })
    const second = withMountLocks([root], async () => {
      events.push('second-start')
      events.push('second-end')
    }, { timeoutMs: 1000 })
    await Promise.all([first, second])
    assert.deepEqual(events, ['first-start', 'first-end', 'second-start', 'second-end'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('withMountLocks times out when another holder keeps the lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mount-lock-'))
  try {
    let release
    const held = withMountLocks([root], () => new Promise((resolve) => {
      release = resolve
    }), { timeoutMs: 1000 })
    await sleep(30)
    await assert.rejects(
      withMountLocks([root], async () => {}, { timeoutMs: 80 }),
      (error) => error.code === 'E-MOUNT-LOCK',
    )
    release()
    await held
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a live holder is not reclaimed just because the lock is old', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mount-lock-'))
  try {
    const events = []
    const first = withMountLocks([root], async () => {
      await sleep(350)
      events.push('first-end')
    }, { timeoutMs: 1000, staleMs: 100 })
    await sleep(150)
    const second = withMountLocks([root], async () => {
      events.push('second')
    }, { timeoutMs: 1000, staleMs: 100 })
    await Promise.all([first, second])
    assert.deepEqual(events, ['first-end', 'second'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SerialQueue runs tasks in submission order', async () => {
  const queue = new SerialQueue()
  const order = []
  const tasks = [0, 1, 2].map((n) => queue.run(async () => {
    order.push(`start-${n}`)
    await sleep(5)
    order.push(`end-${n}`)
  }))
  await Promise.all(tasks)
  assert.deepEqual(order, ['start-0', 'end-0', 'start-1', 'end-1', 'start-2', 'end-2'])
})
