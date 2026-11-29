/**
 * Read-only preparation & pre-write revalidation for profile compatibility exemptions
 * (`profile/compatibility.json`) and workspace release-age excludes (`profile/pnpm-workspace.yaml`).
 * Follows the exact trust and snapshot preconditions of lib/config-repair.js without altering its 3-export API.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'

const HASH = /^[a-f0-9]{64}$/
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const COMPAT_KEY_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@[0-9A-Za-z.+-]{1,64}$/i
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const PLAN_KEYS = ['id', 'planId', 'title', 'risk', 'changes', 'verificationChecks', 'meta']
const COMPAT_META_KEYS = ['prepared', 'kind', 'restartRequired', 'target', 'dshVersion', 'before', 'afterSha256']
const WORKSPACE_META_KEYS = ['prepared', 'kind', 'restartRequired', 'entries', 'before', 'afterSha256']

const FIELDS = {
  'compat-exempt': { title: '授予插件精确版本兼容豁免（profile/compatibility.json）', risk: 'medium' },
  'workspace-exclude': { title: '补全发布年龄白名单（profile/pnpm-workspace.yaml）', risk: 'low' },
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && fold(a) === fold(b)
class RulePreparationError extends Error {}
const fail = (message) => { throw new RulePreparationError(message) }

function record(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const own = Reflect.ownKeys(value)
  return own.length === keys.length && own.every((key) => keys.includes(key) && 'value' in Object.getOwnPropertyDescriptor(value, key))
}

function absolute(value, label) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) fail(`${label} 路径格式异常`)
  if (!isAbsolute(value) || value.split(/[\\/]+/).includes('..')) fail(`${label} 须为无穿越的绝对路径`)
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) fail(`${label} 路径格式异常`)
    if (value.slice(3).split(/[\\/]+/).some((part) => /[. ]$/.test(part))) fail(`${label} 路径格式异常`)
  }
  return resolve(value)
}

function trusted(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('options 格式异常')
  const home = absolute(options.home === undefined ? join(homedir(), '.dsh') : options.home, 'home')
  if (options.profileDir === undefined) fail('须显式指定可信 profileDir')
  const profileDir = absolute(options.profileDir, 'profileDir')
  const rel = relative(fold(home), fold(profileDir))
  const parts = rel.split(sep)
  if (isAbsolute(rel) || parts.length !== 2 || parts[0] !== 'profiles' || !parts[1] || parts[1] === '.' || parts[1] === '..') fail('profileDir 须为 home/profiles/<name>')
  return { home, profileDir }
}

async function auditPath(target, directory = false) {
  const root = parse(target).root
  const segments = relative(root, target).split(sep).filter(Boolean)
  let cursor = root
  let found
  for (let index = -1; index < segments.length; index += 1) {
    if (index >= 0) cursor = join(cursor, segments[index])
    try { found = await lstat(cursor) }
    catch (error) {
      if (error?.code === 'ENOENT') return { exists: false }
      fail('路径检查失败（未读取配置正文）')
    }
    if (found.isSymbolicLink()) fail('路径含符号链接或目录 junction')
    const last = index === segments.length - 1
    if ((!last || directory) && !found.isDirectory()) fail('路径祖先不是目录')
    if (last && !directory && !found.isFile()) fail('配置目标不是普通文件')
  }
  return { exists: true, stat: found }
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs

async function snapshot(target) {
  const first = await auditPath(target)
  if (!first.exists) return { exists: false, bytes: Buffer.alloc(0), sha256: null }
  let handle
  try {
    handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile() || !sameFile(first.stat, opened)) fail('配置读取期间发生变化，请重新准备')
    const bytes = await handle.readFile()
    const end = await handle.stat()
    const last = await auditPath(target)
    if (!last.exists || !sameFile(opened, end) || !sameFile(end, last.stat) || bytes.length !== end.size) fail('配置读取期间发生变化，请重新准备')
    return { exists: true, bytes, sha256: sha(bytes) }
  } catch (error) {
    if (error instanceof RulePreparationError) throw error
    fail('配置读取失败（未读取或返回配置正文）')
  } finally { await handle?.close() }
}

function utf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { fail('配置须为有效 UTF-8，正文未返回') }
}

function planId(kind, before, afterSha256) {
  const fingerprint = JSON.stringify([kind, fold(before.path), before.exists, before.sha256, afterSha256])
  return `plan-${kind}-${sha(fingerprint).slice(0, 12)}`
}

function equalChecks(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((check, index) =>
    record(check, ['id', 'kind', 'path', 'expect']) && ['id', 'kind', 'path', 'expect'].every((key) => check[key] === expected[index][key]))
}

function compatKey(value) {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!COMPAT_KEY_RE.test(clean)) fail('compat-exempt target 须为「包名@精确版本」')
  return clean
}

function dshVersionText(value) {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!VERSION_RE.test(clean)) fail('dshVersion 须为有效的语义化版本号')
  return clean
}

function compatExemptContent(bytes, target, dshVersion) {
  const rawText = bytes.length ? utf8(bytes.subarray(0, 3).equals(BOM) ? bytes.subarray(3) : bytes) : '{}'
  let obj
  try {
    obj = JSON.parse(rawText.trim() || '{}')
  } catch {
    fail('compatibility.json 不是合法 JSON 对象（正文未返回）')
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail('compatibility.json 顶层必须是对象')
  const existing = obj[target]
  if (existing !== undefined && (!Array.isArray(existing) || existing.some((v) => typeof v !== 'string'))) {
    fail('compatibility.json 对应条目不是字符串数组')
  }
  const next = Array.isArray(existing) ? existing.slice() : []
  if (!next.includes(dshVersion)) next.push(dshVersion)
  const copy = { ...obj, [target]: next }
  return JSON.stringify(copy, null, 2) + '\n'
}

function compatChecks(path, target, dshVersion) {
  return [
    { id: 'bom-absent', kind: 'not-regex', path, expect: '^\\uFEFF' },
    { id: 'json-valid', kind: 'json', path, expect: true },
    { id: 'compat-key', kind: 'contains', path, expect: target },
    { id: 'compat-version', kind: 'contains', path, expect: dshVersion },
  ]
}

export async function prepareCompatExemptPlan(options = {}) {
  const target = compatKey(options?.target)
  const dshVersion = dshVersionText(options?.dshVersion)
  const context = trusted(options)
  await auditPath(context.home, true)
  await auditPath(context.profileDir, true)
  const path = join(context.profileDir, 'compatibility.json')
  const before = await snapshot(path)
  const content = compatExemptContent(before.bytes, target, dshVersion)
  const afterSha256 = sha(Buffer.from(content, 'utf8'))
  const prior = { path, exists: before.exists, sha256: before.sha256 }
  const id = planId('compat-exempt', prior, afterSha256)
  return {
    id,
    planId: id,
    ...FIELDS['compat-exempt'],
    changes: before.exists && before.sha256 === afterSha256 ? [] : [{ operation: before.exists ? 'update' : 'create', path, content }],
    verificationChecks: compatChecks(path, target, dshVersion),
    meta: { prepared: true, kind: 'compat-exempt', restartRequired: true, target, dshVersion, before: prior, afterSha256 },
  }
}

function normalizeExcludeEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 20) fail('workspace-exclude entries 须为 1-20 项')
  const out = []
  for (const item of entries) {
    const clean = typeof item === 'string' ? item.trim() : ''
    if (!COMPAT_KEY_RE.test(clean)) fail('workspace-exclude 条目格式须为 包名@精确版本')
    if (!out.includes(clean)) out.push(clean)
  }
  return out.sort()
}

function workspaceExcludeContent(bytes, entries) {
  const rawText = utf8(bytes.subarray(0, 3).equals(BOM) ? bytes.subarray(3) : bytes)
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n'
  const lines = rawText === '' ? [] : rawText.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const hadTrailing = !rawText || /\r?\n$/.test(rawText)

  let sectionIndex = -1
  let sectionIndent = 0
  let insertAt = lines.length
  let itemIndent = '  '
  const existing = new Set()

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (sectionIndex < 0) {
      if (/^minimumReleaseAgeExclude\s*:/.test(trimmed)) {
        sectionIndex = i
        sectionIndent = indent
        itemIndent = ' '.repeat(indent + 2)
        insertAt = i + 1
      }
      continue
    }
    if (indent <= sectionIndent && !/^-\s+/.test(trimmed)) {
      break
    }
    if (/^-\s+/.test(trimmed)) {
      itemIndent = ' '.repeat(indent)
      const val = trimmed.replace(/^-\s+/, '').replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '')
      if (val) existing.add(val)
      insertAt = i + 1
    }
  }

  const missing = entries.filter((entry) => !existing.has(entry))
  if (missing.length === 0) return rawText.replace(/^\uFEFF/, '')

  const addedLines = missing.map((entry) => `${itemIndent}- ${entry}`)
  if (sectionIndex >= 0) {
    lines.splice(insertAt, 0, ...addedLines)
  } else {
    lines.push('minimumReleaseAgeExclude:', ...missing.map((entry) => `  - ${entry}`))
  }
  return lines.length ? `${lines.join(eol)}${hadTrailing ? eol : ''}` : ''
}

function workspaceChecks(path, entries) {
  return [
    { id: 'bom-absent', kind: 'not-regex', path, expect: '^\\uFEFF' },
    { id: 'exclude-header', kind: 'contains', path, expect: 'minimumReleaseAgeExclude' },
    ...entries.slice(0, 5).map((entry, idx) => ({ id: `exclude-${idx}`, kind: 'contains', path, expect: entry })),
  ]
}

export async function prepareWorkspaceExcludePlan(options = {}) {
  const entries = normalizeExcludeEntries(options?.entries)
  const context = trusted(options)
  await auditPath(context.home, true)
  await auditPath(context.profileDir, true)
  const path = join(context.profileDir, 'pnpm-workspace.yaml')
  const before = await snapshot(path)
  if (!before.exists) fail('pnpm-workspace.yaml 尚不存在，未准备任何写入')
  const content = workspaceExcludeContent(before.bytes, entries)
  const afterSha256 = sha(Buffer.from(content, 'utf8'))
  const prior = { path, exists: before.exists, sha256: before.sha256 }
  const id = planId('workspace-exclude', prior, afterSha256)
  return {
    id,
    planId: id,
    ...FIELDS['workspace-exclude'],
    changes: before.exists && before.sha256 === afterSha256 ? [] : [{ operation: 'update', path, content }],
    verificationChecks: workspaceChecks(path, entries),
    meta: { prepared: true, kind: 'workspace-exclude', restartRequired: false, entries, before: prior, afterSha256 },
  }
}

export async function validateProfileRulePlan(plan, options = {}) {
  try {
    if (!record(plan, PLAN_KEYS) || !plan.meta || typeof plan.meta !== 'object') fail('预备计划结构异常')
    const { meta } = plan
    const kind = meta.kind
    if (!Object.hasOwn(FIELDS, kind)) fail('预备计划类型异常')
    const expectedMetaKeys = kind === 'compat-exempt' ? COMPAT_META_KEYS : WORKSPACE_META_KEYS
    if (!record(meta, expectedMetaKeys) || !record(meta.before, ['path', 'exists', 'sha256'])) fail('预备计划结构异常')
    const wantRestart = kind === 'compat-exempt'
    if (meta.prepared !== true || meta.restartRequired !== wantRestart) fail('预备计划重启标记异常')
    const context = trusted(options)
    const path = kind === 'compat-exempt' ? join(context.profileDir, 'compatibility.json') : join(context.profileDir, 'pnpm-workspace.yaml')
    const declared = absolute(meta.before.path, 'before')
    if (!samePath(declared, path) || meta.before.path !== path) fail('计划路径与可信配置范围不一致')
    if (plan.title !== FIELDS[kind].title || plan.risk !== FIELDS[kind].risk) fail('计划标题或风险字段已变化')
    if (typeof meta.before.exists !== 'boolean' || (meta.before.exists ? !HASH.test(meta.before.sha256) : meta.before.sha256 !== null) || !HASH.test(meta.afterSha256)) fail('计划字节摘要格式异常')
    if (plan.id !== planId(kind, meta.before, meta.afterSha256) || plan.planId !== plan.id) fail('计划标识与内容摘要不一致')
    if (!Array.isArray(plan.changes) || plan.changes.length > 1) fail('配置计划只允许单目标改动')
    for (const change of plan.changes) {
      if (!record(change, ['operation', 'path', 'content']) || change.path !== path || typeof change.content !== 'string' || change.operation !== (meta.before.exists ? 'update' : 'create')) fail('计划改动路径、操作或正文格式异常')
      if (sha(Buffer.from(change.content, 'utf8')) !== meta.afterSha256) fail('计划正文与 afterSha256 不一致')
    }
    await auditPath(context.home, true)
    await auditPath(context.profileDir, true)
    const current = await snapshot(path)
    if (current.exists !== meta.before.exists || current.sha256 !== meta.before.sha256) fail('配置文件已变化，原计划已过期，请重新准备')
    let content, checks
    if (kind === 'compat-exempt') {
      const target = compatKey(meta.target)
      const dshVersion = dshVersionText(meta.dshVersion)
      content = compatExemptContent(current.bytes, target, dshVersion)
      checks = compatChecks(path, target, dshVersion)
    } else {
      if (!current.exists) fail('pnpm-workspace.yaml 尚不存在')
      const entries = normalizeExcludeEntries(meta.entries)
      content = workspaceExcludeContent(current.bytes, entries)
      checks = workspaceChecks(path, entries)
    }
    if (!equalChecks(plan.verificationChecks, checks)) fail('计划验证条件已变化或路径不一致')
    if (sha(Buffer.from(content, 'utf8')) !== meta.afterSha256) fail('计划内容超出已支持的配置变换')
    const changed = !current.exists || current.sha256 !== meta.afterSha256
    if (plan.changes.length !== Number(changed) || (changed && plan.changes[0].content !== content)) fail('计划改动与文件状态不一致')
    return { ok: true, reasons: [] }
  } catch (error) {
    return { ok: false, reasons: [error instanceof RulePreparationError ? error.message : '预备计划验证失败（正文未返回）'] }
  }
}
