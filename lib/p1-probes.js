/**
 * DSH Doctor — P1 高价值只读诊断探针。
 *
 * 1. collectPatchAudit       — config-clobber / dead-patch / 重复 id / 语法陷阱 / client export 校验 / 可隔离候选
 * 2. collectModelConfigAudit — settings.yaml & patch 模型路由 /v1 校验 / headers 明文密钥 / reasoningEfforts 误配 / 悬空默认模型
 * 3. collectDesktopCookieHealth — 桌面端 dsh-auth-* cookie 堆积与 16KB 请求头 (HTTP 431) 预警
 * 4. collectSessionIntegrity — 会话日志首帧 / zstd 帧完整性 / 空 tool-call ID 链 / 超大体积预警
 *
 * 所有探针均为纯只读，绝不回显或保存任何密钥原文或用户对话内容。
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, fstatSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isProtectedEntry } from './boot-check.js'
import { desktopAppDataDir, dirEntries, readJson, readText, readZstdJsonl, statSafe } from './probe.js'

const MAX_SETTINGS_BYTES = 512 * 1024
const MAX_COOKIE_FALLBACK_BYTES = 8 * 1024 * 1024
const MAX_SESSION_INSPECT_BYTES = 64 * 1024 * 1024
const DEFAULT_OVERSIZED_SESSION_BYTES = 50 * 1024 * 1024
const COOKIE_HEADER_LIMIT = 16384
const COOKIE_AVG_BYTES = 229

const NON_REASONING_RE = /^(?:gpt-4o(?:-mini)?|deepseek-chat|claude-3-5-haiku|claude-3-haiku)(?:[-@:]|$)/i
const REASONING_NAME_RE = /(?:reason|think|r1|o1|o3|o4)/i
const SENSITIVE_HEADER_RE = /^(?:authorization|x-api-key|api-key|x-auth-token)$/i
const PLACEHOLDER_SECRET_RE = /^(?:your[_-]|example|placeholder|sample|dummy|test|redacted|<[^>]+>|\$\{[^}]+\}|\$[A-Z0-9_]+|none|null|undefined|xxx+)/i
const CREDENTIAL_SHAPE_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/

function parseYamlEntriesTree(yamlText) {
  const entries = []
  let current
  let currentIndent = -1
  let inInsert = false
  let insertIndent = -1
  let stack = []
  for (const raw of String(yamlText ?? '').split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const indent = raw.match(/^\s*/)[0].length
    if (inInsert && indent <= insertIndent) {
      inInsert = false
      insertIndent = -1
      current = undefined
      currentIndent = -1
      stack = []
    }
    let body = raw.slice(indent)
    let item = false
    if (body.startsWith('- ')) {
      item = true
      body = body.slice(2)
    } else if (body === '-') {
      continue
    }
    const match = body.match(/^([^:]+):\s*(.*)$/)
    if (!match) continue
    const key = match[1].replace(/^["']|["']$/g, '').trim()
    const val = match[2].replace(/^["']|["']$/g, '').trim()
    if (key === 'insert' && !val && (!current || indent <= currentIndent)) {
      inInsert = true
      insertIndent = indent
      current = undefined
      currentIndent = -1
      stack = []
      continue
    }
    const isTopEntryId = item && key === 'id' && (
      indent <= 2 ||
      (inInsert && indent > insertIndent && (!current || indent <= currentIndent))
    )
    if (isTopEntryId) {
      current = { id: val, name: undefined, disabled: undefined, config: {} }
      currentIndent = indent
      entries.push(current)
      stack = []
      continue
    }
    if (!current) continue
    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack.length ? stack[stack.length - 1].node : current
    if (key === 'name' && parent === current && !current.name) {
      current.name = val
      continue
    }
    if (key === 'disabled' && parent === current) {
      current.disabled = /^true$/i.test(val)
      continue
    }
    if (key === 'config' && parent === current) {
      const cfg = {}
      current.config = cfg
      stack.push({ indent, node: cfg })
      continue
    }
    if (item && key === 'id' && stack.length > 0) continue
    if (!val) {
      const child = {}
      if (parent[key] === undefined) parent[key] = child
      stack.push({ indent, node: typeof parent[key] === 'object' ? parent[key] : child })
      continue
    }
    if (parent[key] === undefined) parent[key] = val
  }
  return entries
}

function levenshtein(a, b) {
  const s = String(a ?? ''), t = String(b ?? '')
  if (s === t) return 0
  if (!s.length) return t.length
  if (!t.length) return s.length
  const prev = Array.from({ length: t.length + 1 }, (_, i) => i)
  for (let i = 0; i < s.length; i += 1) {
    const curr = [i + 1]
    for (let j = 0; j < t.length; j += 1) {
      const cost = s[i] === t[j] ? 0 : 1
      curr.push(Math.min(curr[j] + 1, prev[j + 1] + 1, prev[j] + cost))
    }
    for (let j = 0; j <= t.length; j += 1) prev[j] = curr[j]
  }
  return prev[t.length]
}

function nearestId(target, knownIds, maxDistance = 3) {
  let best = null
  let bestDist = maxDistance + 1
  for (const id of knownIds) {
    if (Math.abs(id.length - target.length) > maxDistance) continue
    const d = levenshtein(target, id)
    if (d > 0 && d < bestDist) {
      bestDist = d
      best = id
    }
  }
  return best ? { id: best, distance: bestDist } : null
}

/** 1. 补丁静默失效与冲突探针（config-clobber / dead-patch / 重复 id / 语法 / client export）。 */
export function collectPatchAudit({ profileDir, dshRoot, patchText, patchRows = [], plugins = [], missingPackages = [] } = {}) {
  const duplicateIds = []
  const syntaxIssues = []
  const clobbers = []
  const deadPatches = []
  const clientExportIssues = []

  if (typeof patchText === 'string') {
    const seen = new Map()
    const lines = patchText.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i]
      const trimmed = raw.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      if (/^\t+/.test(raw)) syntaxIssues.push({ code: 'yaml-tab-indent', line: i + 1, detail: '含制表符缩进' })
      if (/^-\s*~\s*insert\s*:/i.test(trimmed) || /^~\s*insert\s*:/i.test(trimmed)) {
        syntaxIssues.push({ code: 'yaml-null-insert', line: i + 1, detail: '`~ insert:` 空字面量语法错误' })
      }
      const m = /^-\s*id:\s*(.+)$/.exec(raw)
      if (m) {
        const id = m[1].trim().replace(/^['"]|["']$/g, '')
        if (id) {
          if (seen.has(id)) duplicateIds.push({ id, lines: [seen.get(id), i + 1] })
          else seen.set(id, i + 1)
        }
      }
    }
  }

  // 收集已知条目默认配置键与已知 entryId 集合
  const defaultConfigs = new Map()
  const knownIds = new Set()
  const bundleEntryIdsByPkg = {}
  const ingestBundlePatch = (dir, pkg) => {
    const rel = pkg?.dsh?.bundle?.patch
    if (typeof rel !== 'string' || !rel) return
    const text = readText(resolve(dir, rel))
    if (!text) return
    const pkgIds = []
    for (const entry of parseYamlEntriesTree(text)) {
      if (!entry.id) continue
      knownIds.add(entry.id)
      if (pkg?.name && !pkgIds.includes(entry.id)) pkgIds.push(entry.id)
      const keys = Object.keys(entry.config ?? {})
      if (keys.length && !defaultConfigs.has(entry.id)) {
        defaultConfigs.set(entry.id, { bundleName: pkg.name, keys })
      }
    }
    if (pkg?.name && pkgIds.length) {
      bundleEntryIdsByPkg[pkg.name] = pkgIds
    }
  }

  for (const plugin of plugins) {
    if (plugin?.dir && plugin?.pkg) ingestBundlePatch(plugin.dir, plugin.pkg)
    if (plugin?.pkg?.dsh?.client?.platform === 'web') {
      const exp = plugin.pkg.exports
      const clientTarget = typeof exp === 'string' ? exp : exp && typeof exp === 'object' ? exp['./client'] : undefined
      const resolvedTarget = typeof clientTarget === 'string'
        ? clientTarget
        : clientTarget && typeof clientTarget === 'object'
          ? (clientTarget.import ?? clientTarget.default)
          : undefined
      if (!resolvedTarget) {
        clientExportIssues.push({ moduleName: plugin.name, reason: 'missing-client-export' })
      } else if (!existsSync(resolve(plugin.dir, String(resolvedTarget).replace(/^\.\//, '')))) {
        clientExportIssues.push({ moduleName: plugin.name, reason: 'client-entry-missing' })
      }
    }
  }

  let completeScope = false
  if (dshRoot && existsSync(join(dshRoot, 'node_modules', '@deepseek-ai'))) {
    completeScope = true
    for (const entry of dirEntries(join(dshRoot, 'node_modules', '@deepseek-ai'))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const dir = join(dshRoot, 'node_modules', '@deepseek-ai', entry.name)
      const pkg = readJson(join(dir, 'package.json'))
      if (pkg) ingestBundlePatch(dir, pkg)
    }
  }

  const userEntries = typeof patchText === 'string' ? parseYamlEntriesTree(patchText) : []
  for (const entry of userEntries) {
    if (!entry.id) continue
    const userKeys = Object.keys(entry.config ?? {})
    const baseline = defaultConfigs.get(entry.id)
    if (baseline && userKeys.length > 0 && entry.disabled !== true) {
      const droppedKeys = baseline.keys.filter((k) => !userKeys.includes(k))
      if (droppedKeys.length > 0) {
        clobbers.push({ entryId: entry.id, bundleName: baseline.bundleName, droppedKeys })
      }
    }
    if (!entry.name && knownIds.size > 0 && !knownIds.has(entry.id)) {
      const suggestion = nearestId(entry.id, knownIds, completeScope ? 3 : 2)
      if (completeScope || suggestion) {
        deadPatches.push({ entryId: entry.id, didYouMean: suggestion?.id ?? null })
      }
    }
  }

  const quarantineCandidates = []
  const seenQ = new Set()
  const missingByPkg = new Set((missingPackages ?? []).map((m) => m.name))
  const brokenPatchPkgs = new Set(plugins.filter((p) => p.declaredPatch && p.patchExists === false).map((p) => p.name))
  for (const row of patchRows ?? []) {
    if (!row?.id || row.disabled === true || seenQ.has(row.id)) continue
    if (isProtectedEntry(row.id, row.name)) continue
    const pkgBroken = row.name && (missingByPkg.has(row.name) || brokenPatchPkgs.has(row.name))
    const isDuplicate = duplicateIds.some((d) => d.id === row.id)
    if (pkgBroken || isDuplicate) {
      seenQ.add(row.id)
      quarantineCandidates.push({
        entryId: row.id,
        moduleName: row.name ?? row.id,
        ruleIds: [pkgBroken ? 'DSH-CFG-003' : 'DSH-CFG-006'],
      })
    }
  }

  return {
    available: Boolean(profileDir) && (typeof patchText === 'string' || plugins.length > 0),
    completeScope,
    duplicateIds,
    syntaxIssues,
    clobbers,
    deadPatches,
    clientExportIssues,
    quarantineCandidates,
    bundleEntryIdsByPkg,
  }
}

function parseSettingsModelYaml(yamlText) {
  const providers = {}
  let defaultModel = null
  const lines = String(yamlText ?? '').split(/\r?\n/)
  let section = ''
  let subSection = ''
  let currentProvider = null
  let inHeaders = false
  let inModels = false
  let currentModel = null
  let headersIndent = 0
  let modelsIndent = 0
  let providerIndent = 0

  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const indent = raw.match(/^\s*/)[0].length
    let body = raw.slice(indent)
    const isItem = body.startsWith('- ')
    if (isItem) body = body.slice(2)
    const m = body.match(/^([^:]+):\s*(.*)$/)
    if (!m) continue
    const key = m[1].replace(/^["']|["']$/g, '').trim()
    const val = m[2].replace(/^["']|["']$/g, '').trim()

    if (indent === 0) {
      section = key
      subSection = ''
      currentProvider = null
      inHeaders = false
      inModels = false
      currentModel = null
      continue
    }
    if (section === 'agent-default-model') {
      if (!defaultModel) defaultModel = {}
      if (key === 'provider' && val) defaultModel.provider = val
      if (key === 'model' && val) defaultModel.model = val
      continue
    }
    if (section === 'llm-pi-ai' || section === 'providers') {
      if (section === 'llm-pi-ai' && indent <= 4 && (key === 'providers' || key === 'config')) {
        if (key === 'providers') subSection = 'providers'
        continue
      }
      if (section === 'providers' || subSection === 'providers') {
        if (!currentProvider || indent <= providerIndent) {
          if (!val) {
            currentProvider = { id: key, headers: [], models: [] }
            providers[key] = currentProvider
            providerIndent = indent
            inHeaders = false
            inModels = false
            currentModel = null
            continue
          }
        }
        if (!currentProvider) continue
        if (indent <= headersIndent && key !== 'headers') inHeaders = false
        if (indent <= modelsIndent && !isItem) {
          inModels = false
          currentModel = null
        }
        if (key === 'headers' && !val) {
          inHeaders = true
          headersIndent = indent
          continue
        }
        if (key === 'models' && !val) {
          inModels = true
          modelsIndent = indent
          currentModel = null
          continue
        }
        if (inHeaders) {
          currentProvider.headers.push({ key, hasPlainSecret: isPlainSecretValue(val) })
          continue
        }
        if (inModels) {
          if (isItem && key === 'id') {
            currentModel = { id: val }
            currentProvider.models.push(currentModel)
          } else if (currentModel && key === 'reasoningEfforts') {
            currentModel.reasoningEfforts = val
          }
          continue
        }
        const low = key.toLowerCase()
        if (low === 'baseurl' || low === 'base_url') currentProvider.baseURL = val
        else if (low === 'api') currentProvider.api = val
        else if (low === 'apikeyenv') currentProvider.apiKeyEnv = val
      }
    }
  }
  return { providers, defaultModel }
}

function isPlainSecretValue(val) {
  if (!val || PLACEHOLDER_SECRET_RE.test(val)) return false
  if (CREDENTIAL_SHAPE_RE.test(val)) return true
  const cleaned = val.replace(/^Bearer\s+/i, '').trim()
  if (cleaned.length < 16 || /\s/.test(cleaned)) return false
  return /[A-Za-z]/.test(cleaned) && /[0-9]/.test(cleaned) && new Set(cleaned).size >= 6
}

/** 2. 模型配置静态体检（settings.yaml + patch），绝不输出密钥原文。 */
export function collectModelConfigAudit({ home, patchText, env = process.env, credentialsExists = false } = {}) {
  const settingsPath = home ? join(home, 'settings.yaml') : undefined
  const st = settingsPath ? statSafe(settingsPath) : undefined
  let settingsText
  if (st?.isFile() && st.size <= MAX_SETTINGS_BYTES) {
    settingsText = readText(settingsPath)
  }
  const mergedProviders = {}
  let defaultModel = null

  if (settingsText) {
    const parsed = parseSettingsModelYaml(settingsText)
    Object.assign(mergedProviders, parsed.providers)
    if (parsed.defaultModel) defaultModel = parsed.defaultModel
  }
  if (typeof patchText === 'string') {
    for (const entry of parseYamlEntriesTree(patchText)) {
      if (entry.id === 'agent-default-model' && entry.config?.provider) {
        defaultModel = { provider: entry.config.provider, model: entry.config.model }
      }
      const provs = entry.config?.providers
      if (provs && typeof provs === 'object') {
        for (const [id, p] of Object.entries(provs)) {
          mergedProviders[id] = {
            id,
            baseURL: p.baseURL ?? p.base_url ?? mergedProviders[id]?.baseURL,
            api: p.api ?? mergedProviders[id]?.api,
            apiKeyEnv: p.apiKeyEnv ?? mergedProviders[id]?.apiKeyEnv,
            headers: mergedProviders[id]?.headers ?? [],
            models: mergedProviders[id]?.models ?? [],
          }
        }
      }
    }
  }

  const providerEntries = Object.values(mergedProviders)
  if (providerEntries.length === 0 && !defaultModel) {
    return { available: false, providerCount: 0, baseUrlIssues: [], plaintextHeaders: [], reasoningMismatches: [], danglingDefault: null, unresolvedCredentials: [] }
  }

  const baseUrlIssues = []
  const plaintextHeaders = []
  const reasoningMismatches = []
  const unresolvedCredentials = []

  for (const prov of providerEntries) {
    if (prov.baseURL && prov.api) {
      try {
        const pathname = new URL(prov.baseURL).pathname.replace(/\/+$/, '')
        if ((prov.api === 'openai-completions' || prov.api === 'openai-responses') && !/\/(?:v\d+|openai|compatible-mode\/v\d+)/i.test(pathname)) {
          baseUrlIssues.push({ provider: prov.id, api: prov.api, issue: 'missing-v1' })
        } else if (prov.api === 'anthropic-messages' && /\/v1$/i.test(pathname)) {
          baseUrlIssues.push({ provider: prov.id, api: prov.api, issue: 'extra-v1' })
        }
      } catch { /* 无效 URL 交由网络层处理 */ }
    }
    for (const h of prov.headers ?? []) {
      if (SENSITIVE_HEADER_RE.test(h.key) && h.hasPlainSecret) {
        plaintextHeaders.push({ provider: prov.id, headerKey: h.key })
      }
    }
    for (const model of prov.models ?? []) {
      if (model.reasoningEfforts && !/^(?:false|null|none|off)$/i.test(model.reasoningEfforts)) {
        if (NON_REASONING_RE.test(model.id) && !REASONING_NAME_RE.test(model.id)) {
          reasoningMismatches.push({ provider: prov.id, modelId: model.id })
        }
      }
    }
    if (prov.apiKeyEnv && /^[A-Za-z_][A-Za-z0-9_]*$/.test(prov.apiKeyEnv)) {
      if (!env?.[prov.apiKeyEnv] && !credentialsExists) {
        unresolvedCredentials.push({ provider: prov.id, envName: prov.apiKeyEnv })
      }
    }
  }

  const danglingDefault = defaultModel?.provider && providerEntries.length > 0 && !mergedProviders[defaultModel.provider]
    ? { provider: defaultModel.provider, model: defaultModel.model ?? null }
    : null

  return {
    available: true,
    providerCount: providerEntries.length,
    baseUrlIssues,
    plaintextHeaders,
    reasoningMismatches,
    danglingDefault,
    unresolvedCredentials,
  }
}

/** 3. 桌面端 Cookie 膨胀（HTTP 431）只读探针；被锁定时诚实返回 busy。 */
export function collectDesktopCookieHealth({ env = process.env, home, platform = process.platform } = {}) {
  const appData = desktopAppDataDir(env, home, platform)
  if (!appData) return { available: false, reason: '未解析到桌面端数据目录' }
  const base = join(appData, '@deepseek-ai', 'dsh-desktop')
  const candidates = [join(base, 'Network', 'Cookies'), join(base, 'Cookies')]
  const dbPath = candidates.find((p) => statSafe(p)?.isFile())
  if (!dbPath) return { available: false, reason: '未发现桌面端 Cookie 数据库' }

  let sqlite
  try {
    sqlite = globalThis.process?.getBuiltinModule?.('node:sqlite')
  } catch {
    sqlite = undefined
  }

  if (sqlite?.DatabaseSync) {
    let db
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
      const rows = db
        .prepare("SELECT name, length(name) + length(value) + length(encrypted_value) AS approx_bytes FROM cookies WHERE name LIKE 'dsh-auth-%' AND host_key IN ('127.0.0.1', 'localhost', '::1', '[::1]')")
        .all()
      const count = rows.length
      const rawBytes = rows.reduce((sum, r) => sum + Math.max(COOKIE_AVG_BYTES, Number(r.approx_bytes) || 0), 0)
      const estimatedHeaderBytes = Math.max(rawBytes, count * COOKIE_AVG_BYTES)
      return {
        available: true,
        status: 'ok',
        method: 'sqlite',
        path: dbPath,
        count,
        estimatedHeaderBytes,
        limitBytes: COOKIE_HEADER_LIMIT,
        occupancyPct: Math.min(999, Math.round((estimatedHeaderBytes / COOKIE_HEADER_LIMIT) * 100)),
      }
    } catch (error) {
      const text = String(error?.code ?? error?.message ?? '')
      if (/BUSY|LOCKED|EACCES|EPERM|EBUSY/i.test(text)) {
        return { available: true, status: 'busy', path: dbPath, reason: '桌面端正在独占 Cookie 数据库，无法直接读取' }
      }
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  const st = statSafe(dbPath)
  if (!st || st.size > MAX_COOKIE_FALLBACK_BYTES) {
    return { available: true, status: 'busy', path: dbPath, reason: 'Cookie 库不可读或超出扫描上限' }
  }
  try {
    const fd = openSync(dbPath, 'r')
    try {
      const buf = Buffer.alloc(st.size)
      readSync(fd, buf, 0, st.size, 0)
      const matches = buf.toString('latin1').match(/dsh-auth-[A-Za-z0-9_-]{8,64}/g) ?? []
      const count = new Set(matches).size
      const estimatedHeaderBytes = count * COOKIE_AVG_BYTES
      return {
        available: true,
        status: 'ok',
        method: 'byte-scan',
        path: dbPath,
        count,
        estimatedHeaderBytes,
        limitBytes: COOKIE_HEADER_LIMIT,
        occupancyPct: Math.min(999, Math.round((estimatedHeaderBytes / COOKIE_HEADER_LIMIT) * 100)),
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return { available: true, status: 'busy', path: dbPath, reason: '桌面端 Cookie 库暂时不可读' }
  }
}

function findEmptyToolCallLine(lines) {
  let inspected = 0
  for (let i = 0; i < lines.length && inspected < 4000; i += 1) {
    const raw = lines[i].trim()
    if (!raw) continue
    inspected += 1
    let row
    try { row = JSON.parse(raw) } catch { continue }
    const kind = row?.kind ?? row?.type
    if (kind === 'tool/call') {
      const payload = row?.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : row
      const id = payload.callId ?? payload.id ?? payload.toolCallId ?? row.callId ?? row.id ?? row.toolCallId
      const name = payload.name ?? payload.toolName ?? row.name ?? row.toolName
      if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim()) {
        return i + 1
      }
    }
    const calls = row?.toolCalls ?? row?.message?.tool_calls ?? row?.data?.toolCalls ?? row?.data?.message?.tool_calls
    if (Array.isArray(calls)) {
      for (const tc of calls) {
        const id = tc?.id ?? tc?.callId
        const name = tc?.name ?? tc?.toolName ?? tc?.function?.name
        if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim()) {
          return i + 1
        }
      }
    }
  }
  return 0
}

/** 4. 会话日志结构完整性与超大会话探针（只记路径/行号/类型，不存正文）。 */
export function collectSessionIntegrity({ sessionsDir, zstdSupported = false, maxSamples = 5, oversizedBytes = DEFAULT_OVERSIZED_SESSION_BYTES } = {}) {
  if (!sessionsDir || !existsSync(sessionsDir)) {
    return { available: false, sampled: 0, oversized: [], corrupt: [], emptyToolCalls: [] }
  }
  const files = []
  const walk = (dir, depth) => {
    if (depth > 3) return
    for (const entry of dirEntries(dir)) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { walk(full, depth + 1); continue }
      if (!/\.(?:jsonl|jsonl\.zstd)$/i.test(entry.name)) continue
      const st = statSafe(full)
      if (st?.isFile()) {
        files.push({
          full,
          relPath: relative(sessionsDir, full).replace(/\\/g, '/'),
          name: entry.name,
          size: st.size,
          mtimeMs: st.mtimeMs,
          zstd: /\.zstd$/i.test(entry.name),
        })
      }
    }
  }
  walk(sessionsDir, 0)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const oversized = files
    .filter((f) => f.size >= oversizedBytes)
    .slice(0, 10)
    .map((f) => ({ file: f.name, relPath: f.relPath, bytes: f.size }))

  const corrupt = []
  const emptyToolCalls = []
  let sampled = 0

  for (const item of files.slice(0, maxSamples)) {
    if (item.size > MAX_SESSION_INSPECT_BYTES) continue
    if (item.zstd && !zstdSupported) continue
    let text
    if (item.zstd) {
      const res = readZstdJsonl(item.full, { maxBytes: MAX_SESSION_INSPECT_BYTES })
      if (res.error) {
        corrupt.push({ file: item.name, relPath: item.relPath, mtimeMs: item.mtimeMs, bytes: item.size, issue: 'zstd-corrupt', detail: res.error })
        sampled += 1
        continue
      }
      text = res.text
    } else {
      try {
        const fd = openSync(item.full, 'r')
        try {
          const st = fstatSync(fd)
          const limit = Math.min(st.size, 8 * 1024 * 1024)
          const buf = Buffer.alloc(limit)
          readSync(fd, buf, 0, limit, 0)
          text = buf.toString('utf8')
        } finally {
          closeSync(fd)
        }
      } catch {
        continue
      }
    }
    sampled += 1
    const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim())
    if (lines.length === 0) {
      corrupt.push({ file: item.name, relPath: item.relPath, mtimeMs: item.mtimeMs, bytes: item.size, issue: 'empty-session' })
      continue
    }
    try {
      const first = JSON.parse(lines[0])
      if (!first || typeof first !== 'object' || Array.isArray(first)) {
        corrupt.push({ file: item.name, relPath: item.relPath, mtimeMs: item.mtimeMs, bytes: item.size, issue: 'first-frame-invalid' })
        continue
      }
    } catch {
      corrupt.push({ file: item.name, relPath: item.relPath, mtimeMs: item.mtimeMs, bytes: item.size, issue: 'first-frame-invalid' })
      continue
    }
    const badLine = findEmptyToolCallLine(lines)
    if (badLine > 0) {
      emptyToolCalls.push({ file: item.name, relPath: item.relPath, mtimeMs: item.mtimeMs, bytes: item.size, line: badLine, issue: 'empty-tool-call-id' })
    }
  }

  return { available: true, sampled, oversized, corrupt, emptyToolCalls }
}

export default {
  collectPatchAudit,
  collectModelConfigAudit,
  collectDesktopCookieHealth,
  collectSessionIntegrity,
}
