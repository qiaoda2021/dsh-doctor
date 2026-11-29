/**
 * DSH Doctor — 配置面健康快照（Checkpoint）与可逆恢复。
 *
 * 只收几 KB 的白名单配置文件，绝不备份 node_modules、sessions、*.log 或 .credentials.*。
 * 写回前强制校验：
 *   1. confirm === checkpointId（默认拒绝）
 *   2. 清单内每个归档文件字节 SHA-256 必须完整匹配
 *   3. 写回前自动生成一次当前态 pre-rollback 快照，确保回滚出错还能再回来
 *   4. 全路径逐段 lstat 拒绝符号链接与目录 junction
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

export const CHECKPOINT_PROFILE_FILES = Object.freeze([
  'package.json',
  'cordis.patch.yml',
  'pnpm-workspace.yaml',
  '.npmrc',
  'compatibility.json',
])

export const CHECKPOINT_HOME_FILES = Object.freeze([
  '.env',
  'cordis.patch.yml',
  'settings.yaml',
])

const DEFAULT_MAX_CHECKPOINTS = 10
const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const HASH_RE = /^[a-f0-9]{64}$/
const ID_RE = /^ckpt-[A-Za-z0-9._-]{4,80}$/
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

class CheckpointError extends Error {}
const fail = (message) => { throw new CheckpointError(message) }
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fold = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value))

function assertAbsoluteSafe(value, label) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    fail(`${label} 路径格式异常`)
  }
  if (!isAbsolute(value) || value.split(/[\\/]+/).includes('..')) {
    fail(`${label} 须为无穿越的绝对路径`)
  }
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) fail(`${label} 路径格式异常`)
    if (value.slice(3).split(/[\\/]+/).some((part) => /[. ]$/.test(part))) fail(`${label} 路径格式异常`)
  }
  return resolve(value)
}

function insideRoot(root, target) {
  const rel = relative(fold(root), fold(target))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function trustedPaths(options = {}, needProfile = false) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('options 格式异常')
  const home = assertAbsoluteSafe(options.home === undefined ? join(homedir(), '.dsh') : options.home, 'home')
  let profileDir
  let profile = typeof options.profile === 'string' && options.profile.trim() ? options.profile.trim() : undefined
  if (options.profileDir !== undefined) {
    profileDir = assertAbsoluteSafe(options.profileDir, 'profileDir')
    const rel = relative(fold(home), fold(profileDir))
    const parts = rel.split(sep).filter(Boolean)
    if (isAbsolute(rel) || parts.length !== 2 || parts[0] !== 'profiles' || !parts[1] || parts[1] === '.' || parts[1] === '..') {
      fail('profileDir 须为 home/profiles/<name>')
    }
    profile = profile ?? parts[1]
  } else if (profile) {
    if (/[\\/\x00-\x1f\x7f]/.test(profile) || profile === '.' || profile === '..') fail('profile 名称格式异常')
    profileDir = join(home, 'profiles', profile)
  }
  if (needProfile && !profileDir) fail('须显式指定可信 profile 或 profileDir')
  return { home, profileDir, profile: profile ?? 'default' }
}

async function auditPath(target, expectDir = false) {
  const root = parse(target).root
  const segments = relative(root, target).split(sep).filter(Boolean)
  let cursor = root
  let found
  for (let i = -1; i < segments.length; i += 1) {
    if (i >= 0) cursor = join(cursor, segments[i])
    try {
      found = await lstat(cursor)
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false }
      fail('路径状态检查失败')
    }
    if (found.isSymbolicLink()) fail('路径含符号链接或目录 junction')
    const last = i === segments.length - 1
    if ((!last || expectDir) && !found.isDirectory()) fail('路径祖先不是目录')
    if (last && !expectDir && !found.isFile()) fail('目标不是普通文件')
  }
  return { exists: true, stat: found }
}

async function ensureGuardedDir(root, target) {
  const resolvedRoot = resolve(root)
  const resolvedTarget = resolve(target)
  if (!insideRoot(resolvedRoot, resolvedTarget)) fail('目录路径超出可信根')
  const relParts = relative(resolvedRoot, resolvedTarget).split(sep).filter(Boolean)
  let cursor = resolvedRoot
  const rootInfo = await auditPath(cursor, true)
  if (!rootInfo.exists) await mkdir(cursor, { recursive: true, mode: 0o700 })
  for (const part of relParts) {
    cursor = join(cursor, part)
    const info = await auditPath(cursor, true)
    if (!info.exists) await mkdir(cursor, { mode: 0o700 })
  }
  return resolvedTarget
}

async function readFileBounded(file) {
  const info = await auditPath(file, false)
  if (!info.exists) return undefined
  if (info.stat.size > MAX_CONFIG_BYTES) fail(`配置文件过大（超过 ${MAX_CONFIG_BYTES} B）`)
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const st = await handle.stat()
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) fail('配置文件类型或大小异常')
    const bytes = await handle.readFile()
    return { bytes, sha256: sha256(bytes), size: bytes.length }
  } finally {
    await handle?.close()
  }
}

async function writeBytesAtomic(target, bytes) {
  await ensureGuardedDir(parse(target).root, dirname(target))
  const pre = await auditPath(target, false)
  if (pre.exists && pre.stat.isSymbolicLink()) fail('目标文件为符号链接，拒绝写入')
  const tmp = `${target}.dsh-doctor-tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 })
  try {
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

function checkpointsRoot(home) {
  return join(home, 'doctor', 'checkpoints')
}

function makeCheckpointId(now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
  return `ckpt-${stamp}-${randomUUID().slice(0, 8)}`
}

async function readManifest(dir) {
  const manifestPath = join(dir, 'manifest.json')
  const file = await readFileBounded(manifestPath)
  if (!file) return undefined
  try {
    const data = JSON.parse(file.bytes.toString('utf8').replace(/^\uFEFF/, ''))
    if (!data || typeof data !== 'object' || !Array.isArray(data.files)) return undefined
    return data
  } catch {
    return undefined
  }
}

async function pruneOldCheckpoints(home, profile, maxCheckpoints) {
  const limit = Math.max(1, Math.min(50, Number(maxCheckpoints) || DEFAULT_MAX_CHECKPOINTS))
  const root = checkpointsRoot(home)
  const info = await auditPath(root, true)
  if (!info.exists) return
  const entries = await readdir(root, { withFileTypes: true })
  const owned = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !ID_RE.test(entry.name)) continue
    const dir = join(root, entry.name)
    const manifest = await readManifest(dir)
    if (!manifest || manifest.profile !== profile) continue
    owned.push({ id: entry.name, dir, createdAt: String(manifest.createdAt ?? '') })
  }
  owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  for (const obsolete of owned.slice(limit)) {
    if (!insideRoot(root, obsolete.dir)) continue
    await rm(obsolete.dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 创建配置健康快照。只收集白名单配置文件，绝不触碰凭据/会话/node_modules。
 */
export async function createCheckpoint(options = {}) {
  const ctx = trustedPaths(options, false)
  await auditPath(ctx.home, true)
  if (ctx.profileDir) await auditPath(ctx.profileDir, true)

  const root = checkpointsRoot(ctx.home)
  await ensureGuardedDir(ctx.home, root)
  const id = makeCheckpointId(options.now ?? Date.now())
  const dir = join(root, id)
  await ensureGuardedDir(root, dir)

  const files = []
  const collectScope = async (scope, baseDir, names) => {
    if (!baseDir) return
    for (const name of names) {
      const source = join(baseDir, name)
      const data = await readFileBounded(source)
      if (!data) continue
      const rel = `files/${scope}/${name}`
      const dest = join(dir, 'files', scope, name)
      await ensureGuardedDir(dir, dirname(dest))
      await writeFile(dest, data.bytes, { flag: 'wx', mode: 0o600 })
      files.push({
        scope,
        name,
        rel,
        bytes: data.size,
        sha256: data.sha256,
        hadBom: data.bytes.subarray(0, 3).equals(BOM),
      })
    }
  }

  try {
    await collectScope('profile', ctx.profileDir, CHECKPOINT_PROFILE_FILES)
    await collectScope('home', ctx.home, CHECKPOINT_HOME_FILES)

    const manifest = {
      version: 1,
      id,
      profile: ctx.profile,
      profileDir: ctx.profileDir ?? null,
      home: ctx.home,
      createdAt: new Date(options.now ?? Date.now()).toISOString(),
      note: typeof options.note === 'string' ? options.note.slice(0, 200) : '',
      files,
    }
    await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await pruneOldCheckpoints(ctx.home, ctx.profile, options.maxCheckpoints)
    return {
      ok: true,
      id,
      dir,
      profile: manifest.profile,
      createdAt: manifest.createdAt,
      note: manifest.note,
      fileCount: files.length,
      files: files.map((f) => ({ scope: f.scope, name: f.name, bytes: f.bytes, sha256: f.sha256 })),
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** 列出可用快照（按创建时间倒序，不含文件内容）。 */
export async function listCheckpoints(options = {}) {
  const ctx = trustedPaths(options, false)
  const root = checkpointsRoot(ctx.home)
  const info = await auditPath(root, true)
  if (!info.exists) return []
  const entries = await readdir(root, { withFileTypes: true })
  const list = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !ID_RE.test(entry.name)) continue
    const dir = join(root, entry.name)
    const manifest = await readManifest(dir)
    if (!manifest) continue
    if (options.profile && manifest.profile !== options.profile) continue
    list.push({
      id: manifest.id,
      profile: manifest.profile,
      createdAt: manifest.createdAt,
      note: manifest.note ?? '',
      fileCount: manifest.files.length,
      files: manifest.files.map((f) => ({ scope: f.scope, name: f.name, bytes: f.bytes, sha256: f.sha256 })),
    })
  }
  return list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id))
}

function resolveSnapshotTarget(ctx, fileRecord) {
  if (!fileRecord || typeof fileRecord !== 'object') fail('快照条目格式异常')
  if (fileRecord.scope === 'profile') {
    if (!CHECKPOINT_PROFILE_FILES.includes(fileRecord.name) || !ctx.profileDir) return undefined
    return join(ctx.profileDir, fileRecord.name)
  }
  if (fileRecord.scope === 'home') {
    if (!CHECKPOINT_HOME_FILES.includes(fileRecord.name)) return undefined
    return join(ctx.home, fileRecord.name)
  }
  fail('快照条目包含未知 scope')
}

/** 对比快照与当前磁盘配置文件的只读差异（不泄漏文件正文）。 */
export async function inspectCheckpoint(checkpointId, options = {}) {
  if (typeof checkpointId !== 'string' || !ID_RE.test(checkpointId)) {
    return { ok: false, status: 'refused', reason: 'checkpointId 格式无效' }
  }
  const ctx = trustedPaths(options, false)
  const root = checkpointsRoot(ctx.home)
  const dir = join(root, checkpointId)
  const dirInfo = await auditPath(dir, true)
  if (!dirInfo.exists) return { ok: false, status: 'not-found', reason: '找不到指定快照' }
  const manifest = await readManifest(dir)
  if (!manifest) return { ok: false, status: 'corrupt', reason: '快照清单缺失或损坏' }

  const effectiveCtx = {
    home: ctx.home,
    profileDir: ctx.profileDir ?? (manifest.profile ? join(ctx.home, 'profiles', manifest.profile) : undefined),
    profile: manifest.profile,
  }

  const diffs = []
  let integrityOk = true
  for (const item of manifest.files) {
    const archivePath = join(dir, 'files', item.scope, item.name)
    const archived = await readFileBounded(archivePath)
    const digestValid = Boolean(archived && HASH_RE.test(item.sha256) && archived.sha256 === item.sha256)
    if (!digestValid) integrityOk = false
    const target = resolveSnapshotTarget(effectiveCtx, item)
    const live = target ? await readFileBounded(target) : undefined
    const status = !digestValid ? 'corrupt-archive' : !target ? 'no-target' : !live ? 'missing-now' : live.sha256 === item.sha256 ? 'same' : 'changed'
    diffs.push({
      scope: item.scope,
      name: item.name,
      target,
      archiveBytes: item.bytes,
      liveBytes: live?.size ?? 0,
      status,
    })
  }
  return {
    ok: integrityOk,
    status: integrityOk ? 'ready' : 'corrupt',
    id: manifest.id,
    profile: manifest.profile,
    createdAt: manifest.createdAt,
    note: manifest.note ?? '',
    diffs,
  }
}

/**
 * 从快照回滚配置文件：
 * - confirm !== checkpointId 一律拒绝（零写入）
 * - 任意归档文件 SHA-256 校验失败整批中止（零写入）
 * - 写回前自动生成当前态 pre-rollback 快照
 */
export async function restoreCheckpoint(checkpointId, options = {}) {
  if (typeof checkpointId !== 'string' || !ID_RE.test(checkpointId)) {
    return { ok: false, status: 'refused', reason: 'checkpointId 格式无效' }
  }
  if (options.confirm !== checkpointId) {
    return { ok: false, status: 'refused', reason: '回滚尚未确认：confirm 须与 checkpointId 完全一致' }
  }

  const ctx = trustedPaths(options, false)
  const root = checkpointsRoot(ctx.home)
  const dir = join(root, checkpointId)
  const dirInfo = await auditPath(dir, true)
  if (!dirInfo.exists) return { ok: false, status: 'failed', reason: '找不到指定快照' }
  const manifest = await readManifest(dir)
  if (!manifest) return { ok: false, status: 'failed', reason: '快照清单缺失或损坏' }

  const effectiveProfileDir = ctx.profileDir ?? (manifest.profile ? join(ctx.home, 'profiles', manifest.profile) : undefined)
  if (effectiveProfileDir) trustedPaths({ home: ctx.home, profileDir: effectiveProfileDir }, true)
  const effectiveCtx = { home: ctx.home, profileDir: effectiveProfileDir, profile: manifest.profile }

  // 1. 先全量读取并校验所有归档文件 SHA-256，一处失配立即中止，零写入
  const staged = []
  for (const item of manifest.files) {
    const target = resolveSnapshotTarget(effectiveCtx, item)
    if (!target) continue
    const archivePath = join(dir, 'files', item.scope, item.name)
    const archived = await readFileBounded(archivePath)
    if (!archived || !HASH_RE.test(item.sha256) || archived.sha256 !== item.sha256) {
      return { ok: false, status: 'failed', reason: `快照完整性校验失败（${item.scope}/${item.name}），已中止回滚` }
    }
    // 先审计目标路径非符号链接
    await auditPath(target, false)
    staged.push({ scope: item.scope, name: item.name, target, bytes: archived.bytes, sha256: archived.sha256 })
  }

  // 2. 写回前自动创建当前态保护快照
  let preRollbackId = null
  try {
    const pre = await createCheckpoint({
      home: ctx.home,
      profileDir: effectiveCtx.profileDir,
      profile: effectiveCtx.profile,
      note: `pre-rollback:${checkpointId}`,
      maxCheckpoints: Math.max(DEFAULT_MAX_CHECKPOINTS + 2, Number(options.maxCheckpoints) || DEFAULT_MAX_CHECKPOINTS),
    })
    preRollbackId = pre.id
  } catch (error) {
    return { ok: false, status: 'failed', reason: `回滚前自动备份失败，已中止：${String(error?.message ?? error)}` }
  }

  // 3. 逐个原子写回并复核 SHA-256
  const restored = []
  for (const entry of staged) {
    const current = await readFileBounded(entry.target)
    if (current && current.sha256 === entry.sha256) {
      restored.push({ scope: entry.scope, name: entry.name, target: entry.target, action: 'unchanged' })
      continue
    }
    await writeBytesAtomic(entry.target, entry.bytes)
    const verified = await readFileBounded(entry.target)
    if (!verified || verified.sha256 !== entry.sha256) {
      return { ok: false, status: 'failed', preRollbackId, reason: `写回后复检不匹配：${entry.scope}/${entry.name}` }
    }
    restored.push({ scope: entry.scope, name: entry.name, target: entry.target, action: current ? 'restored' : 'recreated' })
  }

  return {
    ok: true,
    status: 'restored',
    checkpointId,
    preRollbackId,
    profile: effectiveCtx.profile,
    restored,
  }
}

export default {
  CHECKPOINT_PROFILE_FILES,
  CHECKPOINT_HOME_FILES,
  createCheckpoint,
  listCheckpoints,
  inspectCheckpoint,
  restoreCheckpoint,
}
