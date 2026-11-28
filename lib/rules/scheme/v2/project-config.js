import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, normalize, resolve, sep } from 'node:path'

export const PROJECT_CONFIG_NAME = 'dsh-data-curation.config.json'
export const PROJECT_CONFIG_VERSION = 1
export const PROJECT_CONFIG_LIMITS = Object.freeze({
  maxMounts: 8,
  maxTools: 32,
  minTimeoutMs: 1,
  maxTimeoutMs: 60000,
  // The host->guest bridge carries one 64 KiB TLV frame; keep the configured
  // cap below that ceiling so a valid result never kills the invocation.
  maxOutputBytes: 48 * 1024,
})

const CONFIG_KEYS = new Set(['version', 'mounts', 'shell'])
const MOUNTS_KEYS = new Set(['allowAbsoluteHostPaths', 'entries'])
const MOUNT_KEYS = new Set(['hostPath', 'guestPath', 'mode', 'sync'])
const SHELL_KEYS = new Set(['enabled', 'tools'])
const TOOL_KEYS = new Set(['id', 'executable', 'args', 'cwd', 'timeoutMs', 'maxOutputBytes', 'env'])

function configError (code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, details)
  return error
}

function objectAt (value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw configError('E-CONFIG-SCHEMA', `${path} must be an object`, { path })
  }
  return value
}

function rejectUnknown (value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw configError('E-CONFIG-SCHEMA', `${path} has unknown key "${key}"`, { path: `${path}.${key}` })
    }
  }
}

function stringAt (value, path, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw configError('E-CONFIG-SCHEMA', `${path} must be a non-empty string`, { path })
  }
  return value
}

function boolAt (value, path) {
  if (typeof value !== 'boolean') {
    throw configError('E-CONFIG-SCHEMA', `${path} must be a boolean`, { path })
  }
  return value
}

function integerAt (value, path, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw configError('E-CONFIG-SCHEMA', `${path} must be an integer in [${min}, ${max}]`, { path })
  }
  return value
}

function stringArray (value, path) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw configError('E-CONFIG-SCHEMA', `${path} must be an array of strings`, { path })
  }
  return value.slice()
}

function stableValue (value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value
}

export function configHashOf (config) {
  return `sha256:${createHash('sha256').update(JSON.stringify(stableValue(config))).digest('hex')}`
}

function normalizeGuestPath (value, path) {
  const guest = stringAt(value, path)
  if (!guest.startsWith('/') || guest.includes('\0')) {
    throw configError('E-CONFIG-MOUNT', `${path} must be an absolute guest path`, { path })
  }
  const normalized = normalize(guest).replaceAll(sep, '/')
  if (normalized !== guest || normalized === '/' || !normalized.startsWith('/mnt/')) {
    throw configError('E-CONFIG-MOUNT', `${path} must be a normalized path under /mnt`, { path })
  }
  return normalized
}

function normalizeHostPath (value, path, allowAbsolute) {
  const host = stringAt(value, path)
  if (host.includes('\0')) throw configError('E-CONFIG-MOUNT', `${path} contains NUL`, { path })
  if (isAbsolute(host)) {
    if (!allowAbsolute) {
      throw configError('E-CONFIG-MOUNT', `${path} must be project-relative unless allowAbsoluteHostPaths is true`, { path })
    }
    return host
  }
  const normalized = normalize(host)
  if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${sep}`)) {
    throw configError('E-CONFIG-MOUNT', `${path} escapes the project root`, { path })
  }
  return normalized
}

function parseMounts (raw) {
  if (raw === undefined) return { mounts: [], allowAbsoluteHostPaths: false }
  objectAt(raw, 'mounts')
  rejectUnknown(raw, MOUNTS_KEYS, 'mounts')
  const allowAbsoluteHostPaths = raw.allowAbsoluteHostPaths === undefined
    ? false
    : boolAt(raw.allowAbsoluteHostPaths, 'mounts.allowAbsoluteHostPaths')
  const entries = raw.entries === undefined ? [] : raw.entries
  if (!Array.isArray(entries)) {
    throw configError('E-CONFIG-SCHEMA', 'mounts.entries must be an array', { path: 'mounts.entries' })
  }
  if (entries.length > PROJECT_CONFIG_LIMITS.maxMounts) {
    throw configError('E-CONFIG-LIMIT', `mounts.entries exceeds ${PROJECT_CONFIG_LIMITS.maxMounts}`, { path: 'mounts.entries' })
  }
  const guestKeys = new Set()
  const mounts = entries.map((entry, index) => {
    const at = `mounts.entries[${index}]`
    objectAt(entry, at)
    rejectUnknown(entry, MOUNT_KEYS, at)
    const mode = entry.mode === undefined ? 'r-x' : stringAt(entry.mode, `${at}.mode`)
    if (!/^[r-][w-][x-]$/.test(mode) || mode[0] !== 'r') {
      throw configError('E-CONFIG-MOUNT', `${at}.mode must look like r-x or rwx`, { path: `${at}.mode` })
    }
    const sync = entry.sync === undefined ? null : entry.sync
    if (sync !== null && sync !== 'on-close') {
      throw configError('E-CONFIG-MOUNT', `${at}.sync must be "on-close" when present`, { path: `${at}.sync` })
    }
    if (sync === 'on-close' && mode !== 'rwx') {
      throw configError('E-CONFIG-MOUNT', `${at}.sync requires mode "rwx"`, { path: `${at}.sync` })
    }
    const parsed = {
      hostPath: normalizeHostPath(entry.hostPath, `${at}.hostPath`, allowAbsoluteHostPaths),
      guestPath: normalizeGuestPath(entry.guestPath, `${at}.guestPath`),
      mode,
      ...(sync === null ? {} : { sync }),
    }
    const key = parsed.guestPath.toLowerCase()
    if (guestKeys.has(key)) {
      throw configError('E-CONFIG-MOUNT', `${at}.guestPath duplicates another mount (case-insensitive)`, { path: `${at}.guestPath` })
    }
    guestKeys.add(key)
    return parsed
  })
  return { mounts, allowAbsoluteHostPaths }
}

function parseShell (raw) {
  if (raw === undefined) return { enabled: false, tools: [] }
  objectAt(raw, 'shell')
  rejectUnknown(raw, SHELL_KEYS, 'shell')
  const enabled = raw.enabled === undefined ? false : boolAt(raw.enabled, 'shell.enabled')
  const tools = raw.tools === undefined ? [] : raw.tools
  if (!Array.isArray(tools)) {
    throw configError('E-CONFIG-SCHEMA', 'shell.tools must be an array', { path: 'shell.tools' })
  }
  if (tools.length > PROJECT_CONFIG_LIMITS.maxTools) {
    throw configError('E-CONFIG-LIMIT', `shell.tools exceeds ${PROJECT_CONFIG_LIMITS.maxTools}`, { path: 'shell.tools' })
  }
  const ids = new Set()
  const parsed = tools.map((tool, index) => {
    const at = `shell.tools[${index}]`
    objectAt(tool, at)
    rejectUnknown(tool, TOOL_KEYS, at)
    const id = stringAt(tool.id, `${at}.id`)
    if (ids.has(id)) throw configError('E-CONFIG-SHELL', `duplicate shell tool id "${id}"`, { path: `${at}.id` })
    ids.add(id)
    const executable = stringAt(tool.executable, `${at}.executable`)
    const args = stringArray(tool.args ?? [], `${at}.args`)
    const cwd = normalizeGuestPath(stringAt(tool.cwd, `${at}.cwd`), `${at}.cwd`)
    const timeoutMs = integerAt(
      tool.timeoutMs ?? 5000,
      `${at}.timeoutMs`,
      PROJECT_CONFIG_LIMITS.minTimeoutMs,
      PROJECT_CONFIG_LIMITS.maxTimeoutMs,
    )
    const maxOutputBytes = integerAt(
      tool.maxOutputBytes ?? PROJECT_CONFIG_LIMITS.maxOutputBytes,
      `${at}.maxOutputBytes`,
      1,
      PROJECT_CONFIG_LIMITS.maxOutputBytes,
    )
    const env = tool.env === undefined ? {} : objectAt(tool.env, `${at}.env`)
    for (const [key, value] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') {
        throw configError('E-CONFIG-SHELL', `${at}.env.${key} must be a string with a valid name`, { path: `${at}.env.${key}` })
      }
    }
    return { id, executable, args, cwd, timeoutMs, maxOutputBytes, env: { ...env } }
  })
  return { enabled, tools: parsed }
}

export function parseProjectConfig (text, { file = PROJECT_CONFIG_NAME } = {}) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw configError('E-CONFIG-PARSE', `cannot parse ${file}: ${error.message}`, { file })
  }
  objectAt(raw, 'config')
  rejectUnknown(raw, CONFIG_KEYS, 'config')
  if (raw.version !== PROJECT_CONFIG_VERSION) {
    throw configError('E-CONFIG-VERSION', `config.version must be ${PROJECT_CONFIG_VERSION}`, { path: 'version', file })
  }
  let mounts
  let shell
  try {
    ({ mounts } = parseMounts(raw.mounts))
    shell = parseShell(raw.shell)
  } catch (error) {
    if (error && typeof error === 'object' && error.file === undefined) error.file = file
    throw error
  }
  const warnings = []
  if (raw.mounts?.allowAbsoluteHostPaths === true) {
    warnings.push({
      code: 'E-CONFIG-ABSOLUTE-HOST',
      message: 'mounts.allowAbsoluteHostPaths is enabled; host paths are no longer project-relative',
    })
  }
  return {
    config: {
      version: PROJECT_CONFIG_VERSION,
      mounts: { allowAbsoluteHostPaths: raw.mounts?.allowAbsoluteHostPaths === true, entries: mounts },
      shell,
    },
    mounts,
    shell,
    configHash: configHashOf(raw),
    file,
    warnings,
  }
}

export function configPathFor (projectRoot) {
  return resolve(projectRoot, PROJECT_CONFIG_NAME)
}

export function loadProjectConfig (projectRoot, { file = configPathFor(projectRoot) } = {}) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw configError('E-CONFIG-READ', `cannot read ${file}: ${error.message}`, { file })
  }
  return parseProjectConfig(text, { file })
}
