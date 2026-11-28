import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LOCK_DIR = join(tmpdir(), 'dsh-data-curation-mount-locks')
const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_STALE_MS = 120000
const POLL_MS = 50

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function canonical (target) {
  try {
    return (realpathSync.native ?? realpathSync)(target)
  } catch {
    return target
  }
}

function tokenOf (hostRoot) {
  return createHash('sha256').update(canonical(hostRoot)).digest('hex')
}

function lockPathOf (hostRoot) {
  return join(LOCK_DIR, `mount-${tokenOf(hostRoot)}.lock`)
}

function processAlive (pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function lockIsStale (path, staleMs) {
  let raw
  let mtime
  try {
    raw = readFileSync(path, 'utf8')
    mtime = statSync(path).mtimeMs
  } catch {
    return false
  }
  let meta = null
  try {
    meta = JSON.parse(raw)
  } catch {}
  if (meta && Number.isSafeInteger(meta.pid)) return !processAlive(meta.pid)
  return Date.now() - mtime > staleMs
}

function removeIfOurs (path, token) {
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8'))
    if (meta.token === token) unlinkSync(path)
  } catch {}
}

function reclaimStale (path, staleMs) {
  // Serialize reclaimers with a sibling guard. Re-reading the candidate is
  // not enough: another waiter can replace it between the read and unlink.
  const guard = `${path}.reclaim`
  let fd = null
  try {
    fd = openSync(guard, 'wx', 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST' && lockIsStale(guard, staleMs)) {
      try { unlinkSync(guard) } catch {}
    }
    return false
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, token: randomUUID(), createdAt: Date.now() }))
    closeSync(fd)
    fd = null
    if (!lockIsStale(path, staleMs)) return false
    unlinkSync(path)
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(guard) } catch {}
  }
}

async function acquireOne (hostRoot, { timeoutMs, staleMs }) {
  mkdirSync(LOCK_DIR, { recursive: true, mode: 0o700 })
  const lockPath = lockPathOf(hostRoot)
  const token = randomUUID()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({
          pid: process.pid,
          token,
          hostRoot: canonical(hostRoot),
          createdAt: Date.now(),
        }))
      } finally {
        closeSync(fd)
      }
      return () => removeIfOurs(lockPath, token)
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        const wrapped = new Error(`mount lock failed: ${error.message}`)
        wrapped.code = 'E-MOUNT-LOCK'
        wrapped.hostRoot = hostRoot
        throw wrapped
      }
      if (lockIsStale(lockPath, staleMs)) {
        reclaimStale(lockPath, staleMs)
        continue
      }
      if (Date.now() >= deadline) {
        const timeout = new Error(`mount lock timed out for ${hostRoot}`)
        timeout.code = 'E-MOUNT-LOCK'
        timeout.hostRoot = hostRoot
        throw timeout
      }
      await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())))
    }
  }
}

function uniqueRoots (hostRoots) {
  return [...new Set((hostRoots || []).filter((root) => typeof root === 'string' && root.length > 0))]
    .map(canonical)
    .sort()
}

export async function withMountLocks (hostRoots, fn, options = {}) {
  const roots = uniqueRoots(hostRoots)
  if (roots.length === 0) return fn()
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const staleMs = Number.isSafeInteger(options.staleMs) && options.staleMs > 0
    ? options.staleMs
    : DEFAULT_STALE_MS
  const releases = []
  try {
    for (const root of roots) releases.push(await acquireOne(root, { timeoutMs, staleMs }))
    return await fn()
  } finally {
    for (const release of releases.reverse()) {
      try { release() } catch {}
    }
  }
}

export class SerialQueue {
  constructor () {
    this.tail = Promise.resolve()
  }

  async run (fn) {
    const previous = this.tail
    let release
    this.tail = new Promise((resolve) => { release = resolve })
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

export const LOCK_LIMITS = Object.freeze({ defaultTimeoutMs: DEFAULT_TIMEOUT_MS, defaultStaleMs: DEFAULT_STALE_MS })
