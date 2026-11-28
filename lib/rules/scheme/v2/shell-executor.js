import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_TIMEOUT_MS = 60000
// The FFI transport carries one TLV frame capped at 64 KiB. Leave room for
// the envelope and the other result fields instead of advertising an output
// limit that cannot be returned to the guest.
const MAX_OUTPUT_BYTES = 48 * 1024

function shellError (code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, details)
  return error
}

function findMount (mounts, guestPath) {
  const normalized = guestPath.endsWith('/') && guestPath !== '/' ? guestPath.slice(0, -1) : guestPath
  return mounts.find((mount) => {
    const root = mount.guestPath
    return normalized === root || normalized.startsWith(`${root}/`)
  }) || null
}

export function prepareShellTools (projectRoot, tools = [], mounts = []) {
  const byId = new Map()
  for (const tool of tools) {
    if (byId.has(tool.id)) throw shellError('E-SHELL-TOOL', `duplicate shell tool: ${tool.id}`)
    if (tool.timeoutMs > MAX_TIMEOUT_MS || tool.maxOutputBytes > MAX_OUTPUT_BYTES) {
      throw shellError('E-SHELL-CONFIG', `shell tool limit exceeded: ${tool.id}`)
    }
    const executable = isAbsolute(tool.executable)
      ? tool.executable
      : resolve(projectRoot, tool.executable)
    if (!isAbsolute(executable) || !existsSync(executable)) {
      throw shellError('E-SHELL-CONFIG', `shell executable is unavailable: ${tool.id}`)
    }
    const mount = findMount(mounts, tool.cwd)
    if (!mount || !(mount.permissions?.execute || mount.execute)) {
      throw shellError('E-SHELL-CONFIG', `shell cwd is not an executable mount: ${tool.id}`)
    }
    const rel = relative(mount.guestPath, tool.cwd)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw shellError('E-SHELL-CONFIG', `shell cwd escapes mount: ${tool.id}`)
    }
    const cwd = resolve(mount.hostRoot, ...rel.split('/').filter(Boolean))
    const rootReal = realpathSync(mount.hostRoot)
    const cwdReal = realpathSync(cwd)
    const relation = relative(rootReal, cwdReal)
    if (relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
      throw shellError('E-SHELL-CONFIG', `shell cwd resolves outside mount: ${tool.id}`)
    }
    byId.set(tool.id, {
      id: tool.id,
      executable,
      args: [...tool.args],
      cwd: cwdReal,
      timeoutMs: tool.timeoutMs,
      maxOutputBytes: tool.maxOutputBytes,
      env: { ...tool.env },
    })
  }
  return byId
}

export function listShellTools (tools) {
  return [...tools.keys()].sort()
}

function killTree (child) {
  if (!child || child.killed) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      killer.on('error', () => { try { child.kill() } catch {} })
      killer.on('close', (code) => {
        if (code !== 0) {
          try { child.kill() } catch {}
        }
      })
    } catch {
      try { child.kill() } catch {}
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

export function killShellChild (child) {
  killTree(child)
}

export function runShellTool (tool, input = Buffer.alloc(0), { signal, onSpawn } = {}) {
  if (!tool) return Promise.reject(shellError('E-SHELL-TOOL', 'shell tool is not allowed'))
  const stdin = Buffer.isBuffer(input) ? input : Buffer.from(input ?? '')
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawn(tool.executable, tool.args, {
        cwd: tool.cwd,
        env: { SystemRoot: process.env.SystemRoot, ...tool.env },
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(shellError('E-SHELL-SPAWN', error.message))
      return
    }
    if (typeof onSpawn === 'function') onSpawn(child)
    const stdout = []
    const stderr = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timedOut = false
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolvePromise(value)
    }
    const capture = (chunks, chunk, which) => {
      if (truncated) return
      const remaining = tool.maxOutputBytes - (which === 'out' ? stdoutBytes : stderrBytes)
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining))
        truncated = true
        killTree(child)
        return
      }
      chunks.push(chunk)
      if (which === 'out') stdoutBytes += chunk.length
      else stderrBytes += chunk.length
      if (stdoutBytes + stderrBytes > tool.maxOutputBytes) {
        truncated = true
        killTree(child)
      }
    }
    child.stdout.on('data', (chunk) => capture(stdout, chunk, 'out'))
    child.stderr.on('data', (chunk) => capture(stderr, chunk, 'err'))
    child.on('error', (error) => finish(shellError('E-SHELL-SPAWN', error.message)))
    child.on('close', (code) => finish(null, {
      exitCode: code === null ? -1 : code,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
      timedOut,
      truncated,
    }))
    const onAbort = () => {
      timedOut = true
      killTree(child)
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, tool.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}
