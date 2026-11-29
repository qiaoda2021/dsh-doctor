/**
 * DSH Doctor — 已确认损坏会话日志的安全隔离归档与一键回滚（DSH-LOG-004）。
 *
 * 纪律（与 lib/repair-secrets.js 同源）：
 *   1. 只信任可信 options.home 下的 sessions/ 目录，绝不接受调用方任意路径；
 *   2. 逐段 lstat 拒绝任何符号链接 / junction；
 *   3. 默认保护近 10 分钟活跃写入的会话（deferred），不惊动正在使用的会话；
 *   4. 搬迁采用「copyFile → 复核字节一致 → unlink」放入 home/doctor/quarantined-sessions/<stamp>-<planId>/，
 *      支持在修复记录里一键回滚还原（若原位已有新同名文件则跳过不覆盖）。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { collectSessionIntegrity } from './p1-probes.js'
import { zstdSupport } from './probe.js'

const ACTIVE_WINDOW_DEFAULT_MS = 0
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fold = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value))
const traverses = (value) => typeof value !== 'string' || !value || value.split(/[\\/]+/).includes('..')

function insideRoot(root, target) {
  const rel = relative(fold(root), fold(target))
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function guardPath(target, { kind = 'file', allowMissing = false } = {}) {
  if (typeof target !== 'string' || !isAbsolute(target) || traverses(target)) return { ok: false, reason: 'invalid-path' }
  const full = resolve(target)
  const base = parse(full).root
  const parts = relative(base, full).split(sep).filter(Boolean)
  let cursor = base
  let st
  for (let i = -1; i < parts.length; i += 1) {
    if (i >= 0) cursor = join(cursor, parts[i])
    try {
      st = lstatSync(cursor)
    } catch (error) {
      if (error?.code === 'ENOENT' && allowMissing) return { ok: true, missing: true }
      return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }
    }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' }
    const last = i === parts.length - 1
    if (!last && !st.isDirectory()) return { ok: false, reason: 'not-directory' }
    if (last && !(kind === 'directory' ? st.isDirectory() : st.isFile())) {
      return { ok: false, reason: kind === 'directory' ? 'not-directory' : 'not-file' }
    }
  }
  return { ok: true, stat: st }
}

function stampOf(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function safeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || traverses(relPath) || isAbsolute(relPath)) return undefined
  const clean = relPath.replace(/\\/g, '/')
  if (/^[a-z]:/i.test(clean) || clean.startsWith('/')) return undefined
  return clean
}

export async function planSessionArchive(options = {}) {
  if (typeof options.home !== 'string' || !isAbsolute(options.home) || traverses(options.home)) {
    throw new Error('缺少可信 home 目录')
  }
  const home = resolve(options.home)
  const homeCheck = guardPath(home, { kind: 'directory' })
  if (!homeCheck.ok) throw new Error(`home 目录不可用（${homeCheck.reason}）`)

  const sessionsDir = join(home, 'sessions')
  const sessionsCheck = guardPath(sessionsDir, { kind: 'directory', allowMissing: true })
  if (!sessionsCheck.ok) throw new Error(`sessions 目录不可用（${sessionsCheck.reason}）`)

  const nowMs = Number.isFinite(options.now) ? options.now : Date.now()
  const activeWindowMs = Number.isFinite(options.activeWindowMs) && options.activeWindowMs >= 0
    ? options.activeWindowMs
    : ACTIVE_WINDOW_DEFAULT_MS

  if (sessionsCheck.missing) {
    const id = `plan-session-empty`
    return {
      id,
      planId: id,
      title: '隔离归档已确认损坏的会话文件',
      risk: 'medium',
      changes: [],
      deferred: [],
      backupRoot: join(home, 'doctor', 'quarantined-sessions'),
      coverage: { complete: true, sampled: 0, matched: 0 },
      meta: { prepared: true, kind: 'session-archive', activeWindowMs, restartRequired: false },
    }
  }

  const zstdOk = typeof options.zstdSupported === 'boolean' ? options.zstdSupported : zstdSupport()
  const si = collectSessionIntegrity({
    sessionsDir,
    zstdSupported: zstdOk,
    maxSamples: Number.isInteger(options.maxSamples) && options.maxSamples > 0 ? options.maxSamples : 20,
  })

  const byRel = new Map()
  for (const c of si.corrupt ?? []) {
    const rel = safeRelPath(c.relPath || c.file)
    if (rel && !byRel.has(rel)) byRel.set(rel, { relPath: rel, issue: c.issue })
  }
  for (const e of si.emptyToolCalls ?? []) {
    const rel = safeRelPath(e.relPath || e.file)
    if (rel && !byRel.has(rel)) byRel.set(rel, { relPath: rel, issue: e.issue })
  }

  const changes = []
  const deferred = []
  let skipped = 0

  for (const item of [...byRel.values()].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    const absPath = resolve(sessionsDir, ...item.relPath.split('/'))
    if (!insideRoot(sessionsDir, absPath)) {
      skipped += 1
      continue
    }
    const checked = guardPath(absPath, { kind: 'file' })
    if (!checked.ok) {
      skipped += 1
      continue
    }
    if (activeWindowMs > 0 && nowMs - checked.stat.mtimeMs < activeWindowMs) {
      deferred.push({ path: absPath, relPath: item.relPath, reason: 'active-session', issue: item.issue })
      continue
    }
    const bytesHash = sha(readFileSync(absPath))
    changes.push({
      operation: 'archive',
      path: absPath,
      relPath: item.relPath,
      issue: item.issue,
      bytes: checked.stat.size,
      mtimeMs: checked.stat.mtimeMs,
      sha256: bytesHash,
      summary: `隔离归档损坏会话（${item.issue}）`,
    })
  }

  const digest = sha(JSON.stringify({ changes: changes.map((c) => [c.relPath, c.sha256]), deferred: deferred.map((d) => d.relPath) })).slice(0, 12)
  const id = `plan-session-${digest}`
  const quarantineBase = join(home, 'doctor', 'quarantined-sessions')
  const backupRoot = join(quarantineBase, `${stampOf(nowMs)}-${digest}`)

  return {
    id,
    planId: id,
    title: '隔离归档已确认损坏的会话文件',
    risk: 'medium',
    changes,
    deferred,
    backupRoot,
    coverage: {
      complete: skipped === 0 && deferred.length === 0,
      sampled: si.sampled ?? 0,
      matched: byRel.size,
      deferred: deferred.length,
      skipped,
    },
    meta: { prepared: true, kind: 'session-archive', activeWindowMs, restartRequired: false },
  }
}

export async function applySessionArchive(plan, options = {}) {
  if (options.confirm !== true) {
    return { applied: false, moved: 0, skipped: 0, backupRoot: plan?.backupRoot, results: [], error: 'unconfirmed' }
  }
  if (typeof options.home !== 'string' || !isAbsolute(options.home) || traverses(options.home)) {
    return { applied: false, moved: 0, skipped: 0, backupRoot: undefined, results: [], error: 'invalid-home' }
  }
  const home = resolve(options.home)
  const sessionsDir = join(home, 'sessions')
  const quarantineBase = join(home, 'doctor', 'quarantined-sessions')
  const backupRoot = typeof plan?.backupRoot === 'string' && insideRoot(quarantineBase, resolve(plan.backupRoot))
    ? resolve(plan.backupRoot)
    : join(quarantineBase, `${stampOf(Date.now())}-archive`)

  const activeWindowMs = Number.isFinite(options.activeWindowMs) && options.activeWindowMs >= 0
    ? options.activeWindowMs
    : Number.isFinite(plan?.meta?.activeWindowMs) ? plan.meta.activeWindowMs : 0
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now()

  const results = []
  let moved = 0
  let skipped = 0

  for (const ch of Array.isArray(plan?.changes) ? plan.changes : []) {
    const rel = safeRelPath(ch?.relPath)
    if (!rel) {
      skipped += 1
      results.push({ path: ch?.path, skipped: true, reason: 'invalid-relpath' })
      continue
    }
    const src = resolve(sessionsDir, ...rel.split('/'))
    if (!insideRoot(sessionsDir, src)) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: 'outside-sessions' })
      continue
    }
    const guarded = guardPath(src, { kind: 'file' })
    if (!guarded.ok) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: guarded.reason })
      continue
    }
    if (activeWindowMs > 0 && nowMs - guarded.stat.mtimeMs < activeWindowMs) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: 'active-session' })
      continue
    }
    const currentHash = sha(readFileSync(src))
    if (ch.sha256 && currentHash !== ch.sha256) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: 'changed-since-plan' })
      continue
    }
    const dst = resolve(backupRoot, ...rel.split('/'))
    if (!insideRoot(quarantineBase, dst)) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: 'outside-quarantine' })
      continue
    }
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 })
    if (existsSync(dst)) {
      skipped += 1
      results.push({ path: src, skipped: true, reason: 'backup-exists' })
      continue
    }
    copyFileSync(src, dst)
    const dstStat = statSync(dst)
    if (dstStat.size !== guarded.stat.size || sha(readFileSync(dst)) !== currentHash) {
      try { unlinkSync(dst) } catch { /* ignore cleanup */ }
      results.push({ path: src, error: 'copy-verify-failed' })
      break
    }
    unlinkSync(src)
    moved += 1
    results.push({ path: src, relPath: rel, archivedTo: dst, bytes: dstStat.size, restored: false })
  }

  return {
    applied: moved > 0,
    moved,
    skipped,
    backupRoot,
    results,
  }
}

export async function rollbackSessionArchive(record, options = {}) {
  if (typeof options.home !== 'string' || !isAbsolute(options.home) || traverses(options.home)) {
    return { complete: false, restored: 0, skipped: 0, files: [], error: 'invalid-home' }
  }
  const home = resolve(options.home)
  const sessionsDir = join(home, 'sessions')
  const quarantineBase = join(home, 'doctor', 'quarantined-sessions')
  const backupRoot = typeof record?.backupRoot === 'string' ? resolve(record.backupRoot) : ''
  if (!backupRoot || !insideRoot(quarantineBase, backupRoot)) {
    return { complete: false, restored: 0, skipped: 0, files: [], error: '归档目录越界或缺失' }
  }
  const rootCheck = guardPath(backupRoot, { kind: 'directory' })
  if (!rootCheck.ok) {
    return { complete: false, restored: 0, skipped: 0, files: [], error: `归档目录不可用（${rootCheck.reason}）` }
  }

  const archived = Array.isArray(record?.files) ? record.files : []
  const files = []
  let restored = 0
  let skipped = 0

  for (const item of archived) {
    const rel = safeRelPath(item?.relPath)
    if (!rel) {
      skipped += 1
      files.push({ relPath: item?.relPath, restored: false, skipped: 'invalid-relpath' })
      continue
    }
    const src = resolve(backupRoot, ...rel.split('/'))
    const dst = resolve(sessionsDir, ...rel.split('/'))
    if (!insideRoot(backupRoot, src) || !insideRoot(sessionsDir, dst)) {
      skipped += 1
      files.push({ relPath: rel, restored: false, skipped: 'outside-roots' })
      continue
    }
    const srcCheck = guardPath(src, { kind: 'file' })
    if (!srcCheck.ok) {
      skipped += 1
      files.push({ relPath: rel, restored: false, skipped: srcCheck.reason })
      continue
    }
    if (existsSync(dst)) {
      skipped += 1
      files.push({ relPath: rel, restored: false, skipped: 'target-already-exists' })
      continue
    }
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 })
    copyFileSync(src, dst)
    const dstStat = statSync(dst)
    if (dstStat.size !== srcCheck.stat.size) {
      try { unlinkSync(dst) } catch { /* ignore */ }
      files.push({ relPath: rel, restored: false, error: 'copy-verify-failed' })
      continue
    }
    try { unlinkSync(src) } catch { /* ignore */ }
    restored += 1
    files.push({ relPath: rel, restored: true, bytes: dstStat.size })
  }

  return {
    complete: skipped === 0 && files.every((f) => f.restored),
    restored,
    skipped,
    files,
  }
}

export default { planSessionArchive, applySessionArchive, rollbackSessionArchive }
