/**
 * DSH Doctor — 持续治理闭环（跨次基线 Diff + 跨重启修复验回 + 误报静音台账）。
 *
 * 纪律：
 *   1. collectGovernance() 与所有读取函数 100% 零写盘；只有用户显式触发 baseline / mute / unmute 时才写入
 *      <home>/state/dsh-doctor/governance/ 下的独立台账文件。
 *   2. 静音绝不把原规则 results[].status 篡改为 pass，也绝不虚增 summary.score；
 *      基线 Diff 严格区分「真修好 (trulyFixed)」与「已静音非修好 (mutedNotFixed)」。
 *   3. 所有读写先走路径归属与逐段 lstat 防符号链接逃逸检查，写盘采用 tmp -> rename 原子替换。
 */
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const RULE_ID_RE = /^DSH-[A-Z]+-\d{3}$/
const MAX_MUTED = 200
const MAX_READ_BYTES = 4 * 1024 * 1024
const MAX_REPAIR_RECORDS = 10
const EXPORT_JSON_RE = /^\d{8}-\d{6}-[\w-]+\.json$/

const fold = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value))

function assertSafeHome(rawHome) {
  const value = rawHome === undefined || rawHome === null || rawHome === '' ? join(homedir(), '.dsh') : String(rawHome)
  if (value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error('home 路径格式异常')
  if (!isAbsolute(value) || value.split(/[\\/]+/).includes('..')) throw new Error('home 须为无穿越绝对路径')
  return resolve(value)
}

function insideRoot(root, target) {
  const rel = relative(fold(root), fold(target))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function auditNoSymlink(target, expectDir = false) {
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
      throw error
    }
    if (found.isSymbolicLink()) throw new Error('治理目录或文件含符号链接，拒绝访问')
    const last = i === segments.length - 1
    if ((!last || expectDir) && !found.isDirectory()) throw new Error('路径祖先不是目录')
    if (last && !expectDir && !found.isFile()) throw new Error('目标不是普通文件')
  }
  return { exists: true, stat: found }
}

async function ensureDirGuarded(root, target) {
  if (!insideRoot(root, target)) throw new Error('治理目录超出 home')
  const parts = relative(root, target).split(sep).filter(Boolean)
  let cursor = root
  if (!(await auditNoSymlink(cursor, true)).exists) await mkdir(cursor, { recursive: true, mode: 0o700 })
  for (const part of parts) {
    cursor = join(cursor, part)
    const info = await auditNoSymlink(cursor, true)
    if (!info.exists) await mkdir(cursor, { mode: 0o700 })
  }
  return target
}

async function readJsonGuarded(file) {
  const info = await auditNoSymlink(file, false)
  if (!info.exists || info.stat.size > MAX_READ_BYTES) return undefined
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const st = await handle.stat()
    if (!st.isFile() || st.size > MAX_READ_BYTES) return undefined
    const text = (await handle.readFile()).toString('utf8').replace(/^\uFEFF/, '')
    return JSON.parse(text)
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}

async function writeJsonAtomic(home, file, value) {
  const dir = resolve(file, '..')
  await ensureDirGuarded(home, dir)
  const pre = await auditNoSymlink(file, false)
  if (pre.exists && pre.stat.isSymbolicLink()) throw new Error('目标文件为符号链接，拒绝写入')
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  try {
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

function governanceDir(home) {
  return join(home, 'state', 'dsh-doctor', 'governance')
}

function mutedFilePath(home) {
  return join(governanceDir(home), 'muted-rules.json')
}

function baselineFilePath(home) {
  return join(governanceDir(home), 'baseline.json')
}

/* ----------------------------- 1. 误报静音台账 ----------------------------- */

function matchesProfile(itemProfile, activeProfile) {
  if (!itemProfile || itemProfile === '*' || !activeProfile) return true
  return itemProfile === activeProfile
}

export async function listMutedRules(options = {}) {
  const home = assertSafeHome(options.home)
  const raw = await readJsonGuarded(mutedFilePath(home))
  const items = Array.isArray(raw?.items) ? raw.items : []
  const profile = typeof options.profile === 'string' && options.profile.trim() ? options.profile.trim() : undefined
  return items
    .filter((item) => item && typeof item.ruleId === 'string' && RULE_ID_RE.test(item.ruleId) && typeof item.reason === 'string')
    .filter((item) => (profile ? matchesProfile(item.profile, profile) : true))
    .map((item) => ({
      ruleId: item.ruleId,
      profile: typeof item.profile === 'string' && item.profile ? item.profile : '*',
      reason: item.reason,
      mutedAt: typeof item.mutedAt === 'string' ? item.mutedAt : null,
    }))
}

export async function muteRule(options = {}) {
  const home = assertSafeHome(options.home)
  const ruleId = typeof options.ruleId === 'string' ? options.ruleId.trim().toUpperCase() : ''
  if (!RULE_ID_RE.test(ruleId)) return { ok: false, status: 'refused', reason: '规则编号格式无效（应形如 DSH-CFG-006）' }
  const reason = typeof options.reason === 'string' ? options.reason.trim().replace(/\s+/g, ' ') : ''
  if (reason.length < 2 || reason.length > 200) {
    return { ok: false, status: 'refused', reason: '静音必须填写 2–200 字原因说明，不允许无理由忽略告警' }
  }
  const profile = typeof options.profile === 'string' && options.profile.trim() ? options.profile.trim() : '*'
  const file = mutedFilePath(home)
  const raw = await readJsonGuarded(file)
  const existing = Array.isArray(raw?.items) ? raw.items : []
  const filtered = existing.filter((item) => !(item?.ruleId === ruleId && (item?.profile || '*') === profile))
  const entry = {
    ruleId,
    profile,
    reason,
    mutedAt: new Date(Number.isFinite(options.now) ? Number(options.now) : Date.now()).toISOString(),
  }
  const nextItems = [entry, ...filtered].slice(0, MAX_MUTED)
  await writeJsonAtomic(home, file, { version: 1, items: nextItems })
  return { ok: true, status: 'muted', entry, count: nextItems.length }
}

export async function unmuteRule(options = {}) {
  const home = assertSafeHome(options.home)
  const ruleId = typeof options.ruleId === 'string' ? options.ruleId.trim().toUpperCase() : ''
  if (!RULE_ID_RE.test(ruleId)) return { ok: false, status: 'refused', reason: '规则编号格式无效' }
  const profile = typeof options.profile === 'string' && options.profile.trim() ? options.profile.trim() : undefined
  const file = mutedFilePath(home)
  const raw = await readJsonGuarded(file)
  if (!raw || !Array.isArray(raw.items)) return { ok: true, status: 'noop', removed: 0 }
  const kept = raw.items.filter((item) => {
    if (item?.ruleId !== ruleId) return true
    if (profile && item?.profile && item.profile !== '*' && item.profile !== profile) return true
    return false
  })
  const removed = raw.items.length - kept.length
  if (removed > 0) await writeJsonAtomic(home, file, { version: 1, items: kept })
  return { ok: true, status: removed > 0 ? 'unmuted' : 'noop', removed }
}

/** 纯函数：根据静音台账拆出活跃问题与已静音告警（绝不篡改原始 results/score）。 */
export function buildMuteSummary(results = [], mutedList = [], profile) {
  const mutedByRule = new Map()
  for (const item of mutedList) {
    if (!item || !RULE_ID_RE.test(item.ruleId)) continue
    if (!matchesProfile(item.profile, profile)) continue
    if (!mutedByRule.has(item.ruleId)) mutedByRule.set(item.ruleId, item)
  }

  let activeIssueCount = 0
  const mutedItems = []
  for (const row of Array.isArray(results) ? results : []) {
    if (!row || row.status !== 'issue') continue
    const muteInfo = mutedByRule.get(row.id)
    if (muteInfo) {
      mutedItems.push({
        id: row.id,
        title: String(row.title ?? row.id),
        severity: row.severity ?? 'warning',
        summary: String(row.summary ?? ''),
        reason: muteInfo.reason,
        mutedAt: muteInfo.mutedAt ?? null,
      })
    } else {
      activeIssueCount += 1
    }
  }

  return {
    activeIssueCount,
    mutedIssueCount: mutedItems.length,
    mutedRuleIds: [...mutedByRule.keys()].sort(),
    mutedItems,
  }
}

/* ----------------------------- 2. 跨次基线与四分账 Diff ----------------------------- */

export async function saveBaseline(report, options = {}) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.results)) {
    return { ok: false, status: 'refused', reason: '缺少有效体检报告，无法保存基线' }
  }
  const home = assertSafeHome(options.home)
  const profile = options.profile || report.env?.profile || 'default'
  const snapshot = {
    version: 1,
    savedAt: new Date(Number.isFinite(options.now) ? Number(options.now) : Date.now()).toISOString(),
    profile,
    dshVersion: report.env?.dshVersion ?? null,
    score: Number.isFinite(report.summary?.score) ? report.summary.score : null,
    note: typeof options.note === 'string' ? options.note.trim().slice(0, 200) : '',
    rules: report.results
      .filter((r) => r && typeof r.id === 'string')
      .map((r) => ({ id: r.id, status: r.status, severity: r.severity ?? 'info', title: String(r.title ?? r.id) })),
  }
  const file = baselineFilePath(home)
  await writeJsonAtomic(home, file, snapshot)
  return { ok: true, status: 'saved', path: file, baseline: snapshot }
}

export async function loadBaseline(options = {}) {
  const home = assertSafeHome(options.home)
  const explicit = await readJsonGuarded(baselineFilePath(home))
  if (explicit && Array.isArray(explicit.rules)) {
    return {
      source: 'baseline',
      savedAt: explicit.savedAt ?? null,
      profile: explicit.profile ?? null,
      score: Number.isFinite(explicit.score) ? explicit.score : null,
      note: explicit.note ?? '',
      rules: explicit.rules,
    }
  }

  // 只读回退：查找最近一份 JSON 脱敏导出作为对比基线
  const expDir = join(home, 'state', 'dsh-doctor', 'exports')
  const dirInfo = await auditNoSymlink(expDir, true).catch(() => ({ exists: false }))
  if (!dirInfo.exists) return null
  const entries = await readdir(expDir, { withFileTypes: true }).catch(() => [])
  const candidates = entries
    .filter((e) => e.isFile() && EXPORT_JSON_RE.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse()
    .slice(0, 5)

  for (const name of candidates) {
    const data = await readJsonGuarded(join(expDir, name))
    if (data && Array.isArray(data.results)) {
      return {
        source: 'latest-export',
        savedAt: data.generatedAt ?? null,
        profile: data.env?.profile ?? null,
        score: Number.isFinite(data.summary?.score) ? data.summary.score : null,
        note: name,
        rules: data.results
          .filter((r) => r && typeof r.id === 'string')
          .map((r) => ({ id: r.id, status: r.status, severity: r.severity ?? 'info', title: String(r.title ?? r.id) })),
      }
    }
  }
  return null
}

/**
 * 严格四分账 Diff：
 *   - newlyAdded：基线不是 issue，当前为未静音 issue
 *   - trulyFixed：基线是 issue，当前为 pass 且未被静音
 *   - mutedNotFixed：当前命中 issue 但已静音（或基线是 issue 且已静音但当前未 pass），绝不算真修好
 *   - stillOpen：基线是 issue，当前仍是未静音 issue
 */
export function computeReportDiff(report, baseline, mutedRuleIds = []) {
  if (!baseline || !Array.isArray(baseline.rules)) {
    return { available: false, reason: '尚无基线或历史 JSON 导出；可用 /doctor baseline 保存基线。' }
  }
  const mutedSet = new Set(Array.isArray(mutedRuleIds) ? mutedRuleIds : [])
  const baseMap = new Map(baseline.rules.map((r) => [r.id, r]))
  const currMap = new Map((report?.results ?? []).filter((r) => r?.id).map((r) => [r.id, r]))
  const allIds = new Set([...baseMap.keys(), ...currMap.keys()])

  const newlyAdded = []
  const trulyFixed = []
  const mutedNotFixed = []
  const stillOpen = []

  for (const id of [...allIds].sort()) {
    const prev = baseMap.get(id)
    const curr = currMap.get(id)
    const prevIssue = prev?.status === 'issue'
    const currIssue = curr?.status === 'issue'
    const currPass = curr?.status === 'pass'
    const muted = mutedSet.has(id)
    const item = {
      id,
      title: String(curr?.title ?? prev?.title ?? id),
      severity: curr?.severity ?? prev?.severity ?? 'info',
      summary: String(curr?.summary ?? ''),
    }

    if (muted && (currIssue || prevIssue)) {
      if (!currPass) {
        mutedNotFixed.push(item)
        continue
      }
    }
    if (prevIssue && currPass && !muted) {
      trulyFixed.push(item)
    } else if (!prevIssue && currIssue && !muted) {
      newlyAdded.push(item)
    } else if (prevIssue && currIssue && !muted) {
      stillOpen.push(item)
    }
  }

  const currScore = Number.isFinite(report?.summary?.score) ? report.summary.score : null
  const baseScore = Number.isFinite(baseline.score) ? baseline.score : null
  const scoreDelta = currScore !== null && baseScore !== null ? currScore - baseScore : null

  return {
    available: true,
    source: baseline.source ?? 'baseline',
    savedAt: baseline.savedAt ?? null,
    note: baseline.note ?? '',
    baseScore,
    currentScore: currScore,
    scoreDelta,
    newlyAdded,
    trulyFixed,
    mutedNotFixed,
    stillOpen,
  }
}

/* ----------------------------- 3. 跨重启修复验回 ----------------------------- */

function inferRecordRuleIds(record) {
  const kind = record?.kind
  if (kind === 'proxy-env') return ['DSH-NET-002', 'DSH-NET-003']
  if (kind === 'strip-bom') return ['DSH-CFG-005']
  if (kind === 'secret-cleanup') return ['DSH-SEC-003']
  if (kind === 'plugin-enable') return ['DSH-PLG-006']
  if (kind === 'plugin-quarantine') return ['DSH-CFG-003', 'DSH-CFG-006', 'DSH-PLG-002']

  const planId = String(record?.planId ?? '')
  if (planId.startsWith('plan-proxy-env-')) return ['DSH-NET-002', 'DSH-NET-003']
  if (planId.startsWith('plan-strip-bom-')) return ['DSH-CFG-005']
  if (planId.startsWith('plan-cleanup-')) return ['DSH-SEC-003']
  if (planId.startsWith('plan-plugin-')) return ['DSH-PLG-006']
  if (planId.startsWith('plan-quarantine-') || planId.startsWith('plan-unquarantine-')) return ['DSH-CFG-003', 'DSH-CFG-006', 'DSH-PLG-002']

  const paths = (Array.isArray(record?.steps) ? record.steps : []).map((s) => String(s?.path ?? ''))
  if (paths.some((p) => p.endsWith('.env'))) return ['DSH-NET-002', 'DSH-NET-003']
  if (paths.some((p) => p.endsWith('package.json'))) return ['DSH-CFG-005']
  if (paths.some((p) => p.endsWith('cordis.patch.yml'))) return ['DSH-CFG-005', 'DSH-CFG-006']
  return []
}

function recordNeedsRestart(record) {
  if (record?.restartRequired === true || record?.application === 'restart-required') return true
  const kind = record?.kind
  if (['proxy-env', 'strip-bom', 'plugin-quarantine'].includes(kind)) return true
  const planId = String(record?.planId ?? '')
  return planId.startsWith('plan-proxy-env-') || planId.startsWith('plan-strip-bom-') || planId.startsWith('plan-quarantine-')
}

export async function verifyPastRepairs(report, options = {}) {
  const home = assertSafeHome(options.home)
  const bootedAtMs = Number.isFinite(options.bootedAtMs)
    ? Number(options.bootedAtMs)
    : Date.now() - Math.round(process.uptime() * 1000)
  const mutedSet = new Set(Array.isArray(options.mutedRuleIds) ? options.mutedRuleIds : [])
  const resultMap = new Map((report?.results ?? []).filter((r) => r?.id).map((r) => [r.id, r]))

  const records = []
  const scanDir = async (dir, fileRe) => {
    const info = await auditNoSymlink(dir, true).catch(() => ({ exists: false }))
    if (!info.exists) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile() || !fileRe.test(entry.name)) continue
      const row = await readJsonGuarded(join(dir, entry.name))
      if (!row || typeof row !== 'object') continue
      if (row.status !== 'applied' && row.status !== 'partial') continue
      records.push(row)
    }
  }

  await scanDir(join(home, 'state', 'dsh-doctor', 'repair-log'), /^exec-[\w.-]+\.json$/)
  await scanDir(join(home, 'doctor', 'cleanup-records'), /^(?:cleanup|plugin)-[a-f0-9-]+\.json$/)

  records.sort((a, b) => String(b.finishedAt ?? '').localeCompare(String(a.finishedAt ?? '')))

  const items = []
  for (const rec of records.slice(0, MAX_REPAIR_RECORDS)) {
    const ruleIds = inferRecordRuleIds(rec)
    const finishedMs = Date.parse(rec.finishedAt ?? '')
    const needsRestart = recordNeedsRestart(rec)
    let verdict = 'unverified'
    if (needsRestart && Number.isFinite(finishedMs) && finishedMs > bootedAtMs) {
      verdict = 'pending-restart'
    } else if (ruleIds.some((id) => mutedSet.has(id))) {
      verdict = 'muted-not-fixed'
    } else if (ruleIds.length > 0) {
      const matched = ruleIds.map((id) => resultMap.get(id)).filter(Boolean)
      if (matched.some((r) => r.status === 'issue')) verdict = 'still-open'
      else if (matched.length > 0 && matched.every((r) => r.status === 'pass')) verdict = 'verified-fixed'
    }
    items.push({
      recordId: String(rec.recordId ?? ''),
      planId: String(rec.planId ?? ''),
      title: String(rec.title ?? rec.kind ?? rec.planId ?? rec.recordId ?? ''),
      status: rec.status,
      finishedAt: rec.finishedAt ?? null,
      restartRequired: needsRestart,
      ruleIds,
      verdict,
    })
  }
  return items
}

/* ----------------------------- 4. 汇总只读入口 ----------------------------- */

export async function collectGovernance(report, options = {}) {
  try {
    const home = assertSafeHome(options.home)
    const profile = options.profile || report?.env?.profile
    const mutedList = await listMutedRules({ home, profile })
    const muted = buildMuteSummary(report?.results ?? [], mutedList, profile)
    const baseline = await loadBaseline({ home, profile })
    const diff = computeReportDiff(report, baseline, muted.mutedRuleIds)
    const repairVerification = await verifyPastRepairs(report, {
      home,
      bootedAtMs: options.bootedAtMs,
      mutedRuleIds: muted.mutedRuleIds,
    })
    return {
      available: true,
      bootedAt: new Date(Number.isFinite(options.bootedAtMs) ? Number(options.bootedAtMs) : Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
      muted,
      diff,
      repairVerification,
    }
  } catch {
    return {
      available: false,
      muted: { activeIssueCount: 0, mutedIssueCount: 0, mutedRuleIds: [], mutedItems: [] },
      diff: { available: false },
      repairVerification: [],
    }
  }
}

export default {
  listMutedRules,
  muteRule,
  unmuteRule,
  buildMuteSummary,
  saveBaseline,
  loadBaseline,
  computeReportDiff,
  verifyPastRepairs,
  collectGovernance,
}
