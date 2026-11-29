/**
 * DSH Doctor — 离线启动预检（boot-check）与可逆插件隔离（plugin-quarantine）。
 *
 * 设计要点：
 *   1. 默认纯静态检查（零插件代码执行）：检查清单、BOM、YAML 语法陷阱、bundle 声明、依赖落点、engines.dsh。
 *   2. 可选 --import-probe 在隔离环境变量的子进程里尝试 import 入口并分类失败原因。
 *   3. plugin-quarantine 只在 cordis.patch.yml 设置 `disabled: true|false`（保留注释与 !!js 标签），
 *      核心宿主/Doctor 自身条目硬保护拒绝隔离，且接入 repair-exec 备份/复检/回滚体系。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  detectDshRoot,
  hasBom,
  packageLocations,
  packageRootOf,
  readDshCorePkg,
  readJson,
  readText,
  satisfiesRange,
  scanPatchRows,
} from './probe.js'

const ENTRY_ID_RE = /^[a-z0-9._/@-]{1,120}$/i
const HASH_RE = /^[a-f0-9]{64}$/
const PLAN_KEYS = ['id', 'planId', 'title', 'risk', 'changes', 'verificationChecks', 'meta']
const META_KEYS = ['prepared', 'kind', 'target', 'disabled', 'restartRequired', 'before', 'afterSha256']

/** 硬保护：不允许被隔离的核心条目与包，防止把 DSH 救援面自身锁死。 */
export const PROTECTED_ENTRIES = Object.freeze([
  'dsh-doctor',
  'connection',
  'layout',
  'settings',
  'conversation',
  'runtime',
  'module-loader',
  'web-server',
  'webserver',
  'host',
  'agent',
  'tools',
  'sessions',
  'credentials',
  'plugin-manager',
  'client-connection',
  'client-layout',
  'client-settings',
])

const PROTECTED_PACKAGE_PREFIXES = [
  '@deepseek-ai/dsh-core',
  '@deepseek-ai/dsh-app-',
  '@deepseek-ai/dsh-host-',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-layout',
  '@deepseek-ai/dsh-client-settings',
]

export function isProtectedEntry(entryId, moduleName) {
  const id = String(entryId ?? '').trim().toLowerCase()
  const pkg = String(moduleName ?? '').trim().toLowerCase()
  if (PROTECTED_ENTRIES.includes(id)) return true
  if (pkg && (PROTECTED_ENTRIES.includes(pkg) || PROTECTED_PACKAGE_PREFIXES.some((prefix) => pkg.startsWith(prefix)))) {
    return true
  }
  return false
}

function isHostBuiltinPackage(rootName) {
  const name = String(rootName ?? '')
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-') || name.startsWith('@deepseek-ai/cordis-')
}

function isDeclaredInProfileDeps(profilePkg, rootName) {
  return Object.hasOwn(profilePkg?.dependencies ?? {}, rootName) || Object.hasOwn(profilePkg?.devDependencies ?? {}, rootName)
}

function classifyImportError(stderrText, timedOut, status) {
  if (timedOut) return 'hang'
  const text = String(stderrText ?? '')
  if (/does not provide an export named/i.test(text)) return 'missing-export'
  if (/ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/i.test(text)) return 'not-installed'
  if (/NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(text)) return 'native-abi'
  if (/ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION/i.test(text)) return 'module-format'
  if (/SyntaxError/i.test(text)) return 'syntax'
  if (status !== 0) return 'runtime-error'
  return 'ok'
}

function sanitizedProbeEnv() {
  const out = {}
  for (const key of ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'PATHEXT', 'PATH', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) out[key] = process.env[key]
  }
  out.NO_COLOR = '1'
  out.FORCE_COLOR = '0'
  return out
}

function lintPatchSyntax(text) {
  const issues = []
  const seenIds = new Map()
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (/^\t+/.test(raw)) {
      issues.push({ code: 'yaml-tab-indent', line: i + 1, detail: '存在制表符缩进，YAML 解析可能失败' })
    }
    if (/^-\s*~\s*insert\s*:/i.test(trimmed) || /^~\s*insert\s*:/i.test(trimmed)) {
      issues.push({ code: 'yaml-null-insert', line: i + 1, detail: '发现 `~ insert:` 空字面量语法错误' })
    }
    const idMatch = /^-\s*id:\s*(.+)$/.exec(raw)
    if (idMatch) {
      const id = idMatch[1].trim().replace(/^['"]|['"]$/g, '')
      if (id) {
        if (seenIds.has(id)) {
          issues.push({ code: 'duplicate-entry-id', line: i + 1, entryId: id, detail: `顶层补丁 id "${id}" 重复（首次出现于第 ${seenIds.get(id)} 行）` })
        } else {
          seenIds.set(id, i + 1)
        }
      }
    }
  }
  return issues
}

function resolvePackageEntry(pkgDir, pkg) {
  if (!pkgDir || !pkg) return undefined
  const candidates = []
  if (typeof pkg.main === 'string') candidates.push(pkg.main)
  if (typeof pkg.exports === 'string') candidates.push(pkg.exports)
  else if (pkg.exports && typeof pkg.exports === 'object') {
    const dot = pkg.exports['.']
    if (typeof dot === 'string') candidates.push(dot)
    else if (dot && typeof dot === 'object') {
      for (const key of ['import', 'default', 'node']) {
        if (typeof dot[key] === 'string') candidates.push(dot[key])
      }
    }
  }
  candidates.push('index.js', 'lib/index.js')
  for (const rel of candidates) {
    const clean = String(rel).replace(/^\.\//, '')
    if (!clean || clean.includes('*')) continue
    const full = resolve(pkgDir, clean)
    if (existsSync(full)) return full
  }
  return undefined
}

/**
 * 离线启动预检。默认纯静态检查，仅当 importProbe === true 时才起隔离子进程动态导入。
 */
export function runBootCheck(options = {}) {
  const env = options.env ?? process.env
  const home = options.home || env.DSH_HOME || join(homedir(), '.dsh')
  const profile = options.profile || env.DSH_PROFILE || 'web'
  const profileDir = options.profileDir || env.DSH_PROFILE_DIR || join(home, 'profiles', profile)
  const rootInfo = options.dshRoot ? { root: options.dshRoot, source: 'options' } : detectDshRoot(env)
  const dshRoot = rootInfo.root
  const corePkg = readDshCorePkg(dshRoot)
  const dshVersion = options.hostVersion || corePkg?.version

  const findings = []
  const limitations = []
  const checkedEntries = []

  const pushFinding = (severity, code, summary, extra = {}) => {
    findings.push({ severity, code, summary, ...extra })
  }

  const pkgPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const profileModules = join(profileDir, 'node_modules')
  const hostModules = dshRoot ? join(dshRoot, 'node_modules') : undefined

  if (!existsSync(profileDir)) {
    pushFinding('error', 'profile-missing', `Profile 目录不存在：${profileDir}`)
    return { ok: false, mode: options.importProbe ? 'import-probe' : 'static', profile, profileDir, dshVersion, checkedEntries, findings, limitations }
  }

  if (hasBom(pkgPath) === true) {
    pushFinding('error', 'manifest-bom', 'profile/package.json 含有 UTF-8 BOM，会导致加载器 JSON 解析失败', { path: pkgPath })
  }
  const profilePkg = readJson(pkgPath)
  if (!profilePkg || typeof profilePkg !== 'object' || Array.isArray(profilePkg)) {
    pushFinding('error', 'manifest-invalid', 'profile/package.json 缺失或不是合法 JSON 对象', { path: pkgPath })
  }

  if (hasBom(patchPath) === true) {
    pushFinding('error', 'patch-bom', 'profile/cordis.patch.yml 含有 UTF-8 BOM，会导致 YAML 校验失败', { path: patchPath })
  }
  const patchText = readText(patchPath)
  if (patchText === undefined) {
    pushFinding('warning', 'patch-missing', '未发现 cordis.patch.yml（将按默认组合启动）', { path: patchPath })
  } else {
    for (const issue of lintPatchSyntax(patchText)) {
      pushFinding('error', issue.code, issue.detail, { line: issue.line, entryId: issue.entryId })
    }
  }

  const patch = patchText !== undefined ? scanPatchRows(patchPath) : undefined
  const disabledIds = new Set((patch?.rows ?? []).filter((r) => r.disabled === true).map((r) => r.id))

  // 检查 local file:/link: 依赖是否真实存在
  for (const [depName, spec] of Object.entries(profilePkg?.dependencies ?? {})) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('file:') || spec.startsWith('link:')) {
      const targetRaw = spec.slice(5)
      const resolved = isAbsolute(targetRaw) ? targetRaw : resolve(profileDir, targetRaw)
      if (!existsSync(resolved)) {
        pushFinding('error', 'broken-local-dep', `本地依赖 ${depName} 指向的目标不存在：${spec}`, { moduleName: depName })
      }
    }
  }

  // 检查 dsh.profile.bundles（真实安装面）
  const declaredBundles = Array.isArray(profilePkg?.dsh?.profile?.bundles) ? profilePkg.dsh.profile.bundles : []
  const probeTargets = new Map()
  const hostModulesReadable = Boolean(hostModules && existsSync(hostModules))
  let builtinSkipped = 0
  for (const bundleName of declaredBundles) {
    if (typeof bundleName !== 'string' || !bundleName) continue
    const rootName = packageRootOf(bundleName)
    const locs = packageLocations(rootName, [profileModules, hostModules])
    if (locs.length === 0) {
      if (isHostBuiltinPackage(rootName) && !isDeclaredInProfileDeps(profilePkg, rootName) && !hostModulesReadable) {
        builtinSkipped += 1
        continue
      }
      pushFinding('error', 'bundle-missing', `bundles 列表中的 ${bundleName} 未安装到 node_modules`, { moduleName: bundleName })
      continue
    }
    const pkgDir = join(locs[0], ...rootName.split('/'))
    const pkg = readJson(join(pkgDir, 'package.json'))
    const patchRel = pkg?.dsh?.bundle?.patch
    if (!patchRel) {
      pushFinding('error', 'missing-dsh-bundle', `${bundleName} 缺少 dsh.bundle.patch 声明，宿主启动时会静默跳过`, { moduleName: bundleName })
    } else if (!existsSync(resolve(pkgDir, patchRel))) {
      pushFinding('error', 'bundle-patch-missing', `${bundleName} 声明的补丁文件不存在：${patchRel}`, { moduleName: bundleName })
    }
    if (dshVersion && typeof pkg?.engines?.dsh === 'string' && pkg.engines.dsh.trim()) {
      const ok = satisfiesRange(dshVersion, pkg.engines.dsh)
      if (ok === false) {
        pushFinding('error', 'engine-incompatible', `${bundleName} 要求 engines.dsh=${pkg.engines.dsh}，不兼容当前宿主 ${dshVersion}`, { moduleName: bundleName })
      }
    }
    probeTargets.set(bundleName, { entryId: bundleName, moduleName: bundleName, pkgDir, pkg })
  }

  // 检查 cordis.patch.yml 中引用的非禁用插件包
  for (const row of patch?.rows ?? []) {
    if (!row.name || row.disabled === true) continue
    const rootName = packageRootOf(row.name)
    if (!rootName) continue
    const locs = packageLocations(rootName, [profileModules, hostModules])
    if (locs.length === 0) {
      if (isHostBuiltinPackage(rootName) && !isDeclaredInProfileDeps(profilePkg, rootName) && !hostModulesReadable) {
        builtinSkipped += 1
        continue
      }
      pushFinding('error', 'patch-package-missing', `补丁行 ${row.id} 引用的包 ${row.name} 未找到`, { entryId: row.id, moduleName: row.name })
      continue
    }
    const pkgDir = join(locs[0], ...rootName.split('/'))
    const pkg = readJson(join(pkgDir, 'package.json'))
    if (!probeTargets.has(row.id)) {
      probeTargets.set(row.id, { entryId: row.id, moduleName: row.name, pkgDir, pkg })
    }
  }

  if (builtinSkipped > 0) {
    limitations.push(`离线未读取宿主内置模块目录，已跳过 ${builtinSkipped} 个未在 profile 依赖声明的宿主内建 @deepseek-ai/* 包存在性报错（桌面版由宿主 app.asar 提供）。`)
  }

  if (!dshVersion) {
    limitations.push('未提供或未探测到宿主版本，已跳过 engines.dsh 兼容对账（可传 --host <ver>）。')
  }

  if (options.importProbe === true) {
    const execPath = options.nodePath || process.execPath
    const timeoutMs = Math.max(500, Math.min(20000, Number(options.importTimeoutMs) || 5000))
    for (const target of probeTargets.values()) {
      if (disabledIds.has(target.entryId) || disabledIds.has(target.moduleName)) {
        checkedEntries.push({ entryId: target.entryId, moduleName: target.moduleName, status: 'skipped-disabled' })
        continue
      }
      const entryFile = resolvePackageEntry(target.pkgDir, target.pkg)
      if (!entryFile) {
        checkedEntries.push({ entryId: target.entryId, moduleName: target.moduleName, status: 'failed', failureKind: 'not-installed' })
        pushFinding('error', 'not-installed', `${target.moduleName} 未声明可解析的入口文件`, { entryId: target.entryId, moduleName: target.moduleName })
        continue
      }
      const href = pathToFileURL(entryFile).href
      const res = spawnSync(
        execPath,
        ['--input-type=module', '-e', `import(${JSON.stringify(href)}).then(() => process.exit(0)).catch((e) => { console.error(e && (e.code || '') + ' ' + (e.message || e)); process.exit(1) })`],
        { env: sanitizedProbeEnv(), timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      )
      const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM'
      const failureKind = classifyImportError(res.stderr, timedOut, res.status)
      if (failureKind === 'ok') {
        checkedEntries.push({ entryId: target.entryId, moduleName: target.moduleName, status: 'ok' })
      } else {
        const excerpt = String(res.stderr ?? '').split(/\r?\n/).find(Boolean)?.slice(0, 200) ?? failureKind
        checkedEntries.push({ entryId: target.entryId, moduleName: target.moduleName, status: 'failed', failureKind })
        pushFinding('error', failureKind, `装载预检失败 [${failureKind}] ${target.moduleName}: ${excerpt}`, {
          entryId: target.entryId,
          moduleName: target.moduleName,
          failureKind,
          protected: isProtectedEntry(target.entryId, target.moduleName),
        })
      }
    }
  } else {
    for (const target of probeTargets.values()) {
      checkedEntries.push({
        entryId: target.entryId,
        moduleName: target.moduleName,
        status: disabledIds.has(target.entryId) ? 'skipped-disabled' : 'static-checked',
      })
    }
    limitations.push('默认仅做静态检查（不执行插件顶层代码）；传入 --import-probe 可在隔离进程做动态导入测试。')
  }

  const hasError = findings.some((f) => f.severity === 'error')
  return {
    ok: !hasError,
    mode: options.importProbe === true ? 'import-probe' : 'static',
    profile,
    profileDir,
    dshVersion: dshVersion ?? null,
    checkedEntries,
    findings,
    limitations,
  }
}

/* --------------------- 可逆插件隔离（plugin-quarantine） --------------------- */

class QuarantineError extends Error {}
const qFail = (message) => { throw new QuarantineError(message) }
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fold = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value))
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && fold(a) === fold(b)

function assertAbsolute(value, label) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    qFail(`${label} 路径格式异常`)
  }
  if (!isAbsolute(value) || value.split(/[\\/]+/).includes('..')) qFail(`${label} 须为无穿越绝对路径`)
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) qFail(`${label} 路径格式异常`)
    if (value.slice(3).split(/[\\/]+/).some((part) => /[. ]$/.test(part))) qFail(`${label} 路径格式异常`)
  }
  return resolve(value)
}

function trustedContext(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) qFail('options 格式异常')
  const home = assertAbsolute(options.home === undefined ? join(homedir(), '.dsh') : options.home, 'home')
  if (options.profileDir === undefined) qFail('须显式指定可信 profileDir')
  const profileDir = assertAbsolute(options.profileDir, 'profileDir')
  const rel = relative(fold(home), fold(profileDir))
  const parts = rel.split(sep).filter(Boolean)
  if (isAbsolute(rel) || parts.length !== 2 || parts[0] !== 'profiles' || !parts[1] || parts[1] === '.' || parts[1] === '..') {
    qFail('profileDir 须为 home/profiles/<name>')
  }
  return { home, profileDir }
}

async function auditPath(target, directory = false) {
  const root = parse(target).root
  const segments = relative(root, target).split(sep).filter(Boolean)
  let cursor = root
  let found
  for (let i = -1; i < segments.length; i += 1) {
    if (i >= 0) cursor = join(cursor, segments[i])
    try { found = await lstat(cursor) }
    catch (error) {
      if (error?.code === 'ENOENT') return { exists: false }
      qFail('路径检查失败')
    }
    if (found.isSymbolicLink()) qFail('路径含符号链接或目录 junction')
    const last = i === segments.length - 1
    if ((!last || directory) && !found.isDirectory()) qFail('路径祖先不是目录')
    if (last && !directory && !found.isFile()) qFail('目标不是普通文件')
  }
  return { exists: true, stat: found }
}

async function snapshotFile(target) {
  const first = await auditPath(target, false)
  if (!first.exists) return { exists: false, bytes: Buffer.alloc(0), sha256: null }
  let handle
  try {
    handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const st = await handle.stat()
    if (!st.isFile()) qFail('目标不是普通文件')
    const bytes = await handle.readFile()
    return { exists: true, bytes, sha256: sha256(bytes) }
  } catch (error) {
    if (error instanceof QuarantineError) throw error
    qFail('配置文件读取失败')
  } finally {
    await handle?.close()
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 纯函数：原位改写 cordis.patch.yml 中指定顶层 `- id:` 条目的 disabled 状态。
 * 保留所有注释、!!js 自定义标签及原始 CRLF/LF 行尾，绝不写入 UTF-8 BOM。
 */
export function patchQuarantineContent(bytes, entryId, disabled = true) {
  if (typeof entryId !== 'string' || !ENTRY_ID_RE.test(entryId)) qFail('entryId 格式无效')
  if (isProtectedEntry(entryId)) qFail(`受保护的核心条目不可隔离：${entryId}`)

  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8')
  const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
  const text = rawText.replace(/^\uFEFF/, '')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = !text || /\r?\n$/.test(text)
  const lines = text === '' ? [] : text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()

  const valueLiteral = disabled ? 'true' : 'false'
  const idPattern = new RegExp(`^(\\s{0,2})-\\s*id:\\s*['"]?${escapeRegExp(entryId)}['"]?\\s*(?:#.*)?$`)

  let blockStart = -1
  let blockIndent = 0
  for (let i = 0; i < lines.length; i += 1) {
    const match = idPattern.exec(lines[i])
    if (match) {
      blockStart = i
      blockIndent = match[1].length
      break
    }
  }

  if (blockStart >= 0) {
    let blockEnd = lines.length
    for (let i = blockStart + 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (!line.trim() || /^\s*#/.test(line)) continue
      const indent = line.length - line.trimStart().length
      if (indent <= blockIndent) {
        blockEnd = i
        break
      }
    }
    const childIndent = ' '.repeat(blockIndent + 2)
    let disabledLine = -1
    for (let i = blockStart + 1; i < blockEnd; i += 1) {
      const line = lines[i]
      if (!line.trim() || /^\s*#/.test(line)) continue
      const indent = line.length - line.trimStart().length
      if (indent === blockIndent + 2 && /^disabled\s*:/.test(line.trim())) {
        disabledLine = i
        break
      }
    }
    if (disabledLine >= 0) {
      const commentMatch = /(#.*)$/.exec(lines[disabledLine])
      const comment = commentMatch ? ` ${commentMatch[1]}` : ''
      lines[disabledLine] = `${childIndent}disabled: ${valueLiteral}${comment}`
    } else {
      lines.splice(blockStart + 1, 0, `${childIndent}disabled: ${valueLiteral}`)
    }
  } else {
    if (!disabled) {
      // 不存在对应条目且目标是取消隔离 → 原样保持（noop）
      return rawText.replace(/^\uFEFF/, '')
    }
    if (lines.length === 1 && lines[0].trim() === '[]') lines.pop()
    lines.push(`- id: ${entryId}`, `  disabled: true`)
  }

  return lines.length ? `${lines.join(eol)}${hadTrailingNewline ? eol : ''}` : ''
}

function quarantineChecks(path, entryId, disabled) {
  return [
    { id: 'bom-absent', kind: 'not-regex', path, expect: '^\\uFEFF' },
    {
      id: 'quarantine-entry-state',
      kind: 'regex',
      path,
      expect: disabled
        ? `-\\s*id:\\s*['"]?${escapeRegExp(entryId)}['"]?[\\s\\S]*?disabled:\\s*true`
        : `-\\s*id:\\s*['"]?${escapeRegExp(entryId)}['"]?`,
    },
  ]
}

function quarantinePlanId(disabled, before, afterSha256) {
  const kind = disabled ? 'quarantine' : 'unquarantine'
  const fp = JSON.stringify([kind, fold(before.path), before.exists, before.sha256, afterSha256])
  return `plan-${kind}-${sha256(fp).slice(0, 12)}`
}

export async function prepareQuarantinePlan(options = {}) {
  const target = typeof options.target === 'string' ? options.target.trim() : ''
  const disabled = options.disabled !== false
  if (!target || !ENTRY_ID_RE.test(target)) qFail('须显式指定有效的插件 entryId')
  if (isProtectedEntry(target)) qFail(`受保护的核心条目不可隔离：${target}`)

  const ctx = trustedContext(options)
  await auditPath(ctx.home, true)
  await auditPath(ctx.profileDir, true)
  const path = join(ctx.profileDir, 'cordis.patch.yml')
  const before = await snapshotFile(path)
  const content = patchQuarantineContent(before.bytes, target, disabled)
  const afterSha256 = sha256(Buffer.from(content, 'utf8'))
  const prior = { path, exists: before.exists, sha256: before.sha256 }
  const id = quarantinePlanId(disabled, prior, afterSha256)
  const changed = !before.exists || before.sha256 !== afterSha256
  return {
    id,
    planId: id,
    title: disabled ? `隔离禁用插件条目 ${target}` : `解除插件条目 ${target} 的隔离`,
    risk: 'medium',
    changes: changed ? [{ operation: before.exists ? 'update' : 'create', path, content }] : [],
    verificationChecks: changed ? quarantineChecks(path, target, disabled) : [],
    meta: {
      prepared: true,
      kind: 'plugin-quarantine',
      target,
      disabled,
      restartRequired: true,
      before: prior,
      afterSha256,
    },
  }
}

function isPlainRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const own = Reflect.ownKeys(value)
  return own.length === keys.length && own.every((key) => keys.includes(key))
}

export async function validateQuarantinePlan(plan, options = {}) {
  try {
    if (!isPlainRecord(plan, PLAN_KEYS) || !isPlainRecord(plan.meta, META_KEYS)) qFail('隔离计划结构异常')
    const { meta } = plan
    if (meta.prepared !== true || meta.kind !== 'plugin-quarantine' || meta.restartRequired !== true) qFail('隔离计划标记异常')
    if (typeof meta.target !== 'string' || !ENTRY_ID_RE.test(meta.target) || isProtectedEntry(meta.target)) qFail('隔离目标不受支持或受保护')
    if (typeof meta.disabled !== 'boolean') qFail('隔离状态标记异常')
    const ctx = trustedContext(options)
    const path = join(ctx.profileDir, 'cordis.patch.yml')
    if (!samePath(meta.before?.path, path) || meta.before?.path !== path) qFail('计划路径与当前 profile 不一致')
    if (!HASH_RE.test(meta.afterSha256) || (meta.before.exists ? !HASH_RE.test(meta.before.sha256) : meta.before.sha256 !== null)) qFail('计划摘要异常')
    await auditPath(ctx.home, true)
    await auditPath(ctx.profileDir, true)
    const current = await snapshotFile(path)
    if (current.exists !== meta.before.exists || current.sha256 !== meta.before.sha256) {
      qFail('cordis.patch.yml 在准备后发生变化，请重新准备')
    }
    const content = patchQuarantineContent(current.bytes, meta.target, meta.disabled)
    if (sha256(Buffer.from(content, 'utf8')) !== meta.afterSha256) qFail('隔离计划内容校验不一致')
    const changed = !current.exists || current.sha256 !== meta.afterSha256
    if (plan.changes.length !== Number(changed) || (changed && (plan.changes[0].path !== path || plan.changes[0].content !== content))) {
      qFail('隔离计划改动清单与计算结果不一致')
    }
    return { ok: true, reasons: [] }
  } catch (error) {
    return { ok: false, reasons: [error instanceof QuarantineError ? error.message : '隔离计划校验失败'] }
  }
}

export default {
  PROTECTED_ENTRIES,
  isProtectedEntry,
  runBootCheck,
  patchQuarantineContent,
  prepareQuarantinePlan,
  validateQuarantinePlan,
}
