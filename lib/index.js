/**
 * DSH Doctor — Host 半边。
 *
 * 三个出口共用一份诊断结果：
 *   1. 工具 `dsh_doctor`  —— 模型可主动调用
 *   2. 命令 `/doctor`     —— 用户手动触发
 *   3. 面板只读接口        —— Connection 认证通路按需取数；HTML 注入仅作 Web 首屏兜底
 *
 * 所有服务都按「可选」处理：拿不到就不注册对应出口，绝不因为缺少某个服务而让整个插件加载失败。
 */
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { inspectBundleSources } from './bundle-sources.js'
import { coverageSnapshot } from './coverage.js'
import { detectProfileDir, runDoctor } from './checks.js'
import { createRepairController } from './repair-controller.js'
import { registerPanelData } from './panel-data.js'
import { buildRepairActions } from './repair-catalog.js'
import { registerRepairPanel } from './repair-panel.js'
import { registerGovernancePanel } from './governance-panel.js'
import { createFrontendObservation, registerFrontendObservation } from './frontend-observation.js'
import { runRepairWithConsent } from './repair-consent.js'
import { CATEGORIES } from './diag.js'
import { renderCompact, renderDiscussionReport, renderJson, renderMarkdown, summaryLine } from './render.js'
import { SYMPTOM_IDS, renderTriageText, triageReport } from './triage.js'

/**
 * 旧分组名 → 新诊断类别。v0.2 换了类别体系（design doc 里的 environment/configuration/...），
 * 但已经写进提示词或脚本的旧名字要继续能用，所以在这里做一次单向映射。
 */
const LEGACY_GROUP_ALIAS = {
  install: 'environment',
  env: 'environment',
  profile: 'configuration',
  web: 'connectivity',
}

function normalizeCategory(group) {
  if (!group) return undefined
  const mapped = LEGACY_GROUP_ALIAS[group] ?? group
  return CATEGORIES.includes(mapped) ? mapped : undefined
}

const REPORT_ELEMENT_ID = 'dsh-doctor-report'
const PANEL_COLLECTION_ERROR = '体检数据采集失败，请稍后重试。'

// The tool report retains internal diagnostic evidence, but engine exception text
// and stacks must never become browser data (including derived view-model data).
function panelReportOf(report) {
  const sanitize = (entry) => {
    if (entry?.id !== 'DSH-ENGINE-001') return entry
    const { data: _data, evidence: _evidence, ...publicFields } = entry
    return { ...publicFields, evidence: [PANEL_COLLECTION_ERROR] }
  }
  const safe = { ...report, results: report.results?.map(sanitize), checks: report.checks?.map(sanitize) }
  if (report.inference?.stats?.error) {
    safe.inference = { ...report.inference, stats: { ...report.inference.stats, error: PANEL_COLLECTION_ERROR } }
  }
  return safe
}

/**
 * 导出/脱敏模块按「可选」加载：它们比诊断核心晚到，任何一个缺失都只应该让「导出」这一项降级，
 * 不能连累插件加载（诊断才是主功能）。所以这里用动态 import + 缓存，而不是顶层静态 import。
 */
const optionalModules = new Map()
async function loadOptional(name) {
  if (optionalModules.has(name)) return optionalModules.get(name)
  let mod
  try {
    mod = await import(`./${name}.js`)
  } catch {
    mod = undefined
  }
  optionalModules.set(name, mod)
  return mod
}

/**
 * 关键：Host 进程的 process.env 里没有 DSH_HOME / DSH_PROFILE_DIR / DSH_WEB_URL
 * （它们只注入到 bash/pwsh 工具的 exec 环境），所以默认值必须从 Host service 解析。
 * 解析链：插件 Config → 服务 → 环境变量 → 文件系统推断。
 */
function resolveRuntime(ctx, config) {
  const env = process.env
  const sources = {}
  const get = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  let home = config.home
  if (home) sources.home = 'config'
  if (!home && env.DSH_HOME) {
    home = env.DSH_HOME
    sources.home = 'env'
  }
  if (!home) {
    home = join(homedir(), '.dsh')
    sources.home = 'default ~/.dsh'
  }

  const profileContext = get('profileContext')
  const configEditor = get('configEditor')

  let profileDir = config.profileDir
  if (profileDir) sources.profileDir = 'config'
  if (!profileDir && env.DSH_PROFILE_DIR) {
    profileDir = env.DSH_PROFILE_DIR
    sources.profileDir = 'env'
  }
  if (!profileDir && typeof profileContext?.dir === 'string' && profileContext.dir) {
    profileDir = profileContext.dir
    sources.profileDir = 'profileContext.dir'
  }
  if (!profileDir && typeof configEditor?.documentPath === 'string' && configEditor.documentPath) {
    profileDir = dirnameOf(configEditor.documentPath)
    sources.profileDir = 'configEditor.documentPath'
  }
  if (!profileDir) {
    const detected = detectProfileDir(home)
    if (detected) {
      profileDir = detected
      sources.profileDir = 'scan ~/.dsh/profiles'
    }
  }

  let profile = config.profile
  if (profile) sources.profile = 'config'
  if (!profile && env.DSH_PROFILE) {
    profile = env.DSH_PROFILE
    sources.profile = 'env'
  }
  if (!profile && profileDir) {
    profile = basename(profileDir)
    sources.profile = 'dirname(profileDir)'
  }

  let webUrl = config.webUrl
  if (webUrl) sources.webUrl = 'config'
  if (!webUrl && env.DSH_WEB_URL) {
    webUrl = env.DSH_WEB_URL
    sources.webUrl = 'env'
  }
  if (!webUrl) {
    const advertised = safeCall(get('webApp'), 'getAdvertisedUrl')
    if (typeof advertised === 'string' && advertised) {
      webUrl = advertised
      sources.webUrl = 'webApp.getAdvertisedUrl'
    }
  }
  if (!webUrl) {
    const origin = safeCall(get('webServer'), 'getOrigin')
    if (typeof origin === 'string' && origin) {
      webUrl = origin
      sources.webUrl = 'webServer.getOrigin'
    }
  }

  let cwd = config.cwd
  if (!cwd) {
    const workingDirectory = get('workingDirectory')
    if (typeof workingDirectory?.defaultDirectory === 'string' && workingDirectory.defaultDirectory) {
      cwd = workingDirectory.defaultDirectory
      sources.cwd = 'workingDirectory.defaultDirectory'
    } else {
      cwd = process.cwd()
      sources.cwd = 'process.cwd()'
    }
  } else {
    sources.cwd = 'config'
  }

  return {
    home,
    profile,
    profileDir,
    webUrl,
    cwd,
    dshRoot: config.dshRoot,
    env,
    sources,
    pluginManager: get('pluginManager'),
    clientModules: get('clientModules'),
    toolsService: get('tools') ?? ctx?.root?.get?.('tools'),
    eventsService: ctx?.events ?? ctx?.root?.events,
    packageManager: profileContext?.packageManager && {
      command: profileContext.packageManager.command,
      args: profileContext.packageManager.args,
    },
    // 连接探测是可选项：config.connectivity === false 时只做接入点发现，不联网。
    connectivity: config.connectivity,
    connectivityBudgetMs: config.connectivityBudgetMs,
  }
}

function dirnameOf(file) {
  const index = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return index > 0 ? file.slice(0, index) : file
}

function safeCall(target, method) {
  try {
    return typeof target?.[method] === 'function' ? target[method]() : undefined
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const state = {
    report: undefined,
    running: undefined,
    createdAt: 0,
    error: undefined,
    history: [],
    exportsDir: undefined,
    checkpoints: [],
    governancePanelEnabled: false,
  }
  const frontend = createFrontendObservation({ graph: () => ctx.get?.('clientModules')?.graph?.() })
  const frontendSnapshot = () => ({ ...frontend.snapshot(), reporting: state.frontendEnabled === true,
    reason: state.frontendReason ?? '浏览器回报入口尚未就绪；Host 资源证据仍可读取。' })
  const refreshMs = Number(config.refreshMs ?? 15000) || 15000

  // 预热可选视图模型与样式；认证数据接口还会等待 ready，Web 首屏同步兜底尽量复用缓存。
  void loadOptional('view-model')
  void loadOptional('panel-css')

  const isFresh = () => state.report !== undefined && Date.now() - state.createdAt < refreshMs

  function refreshBase({ force = false } = {}) {
    if (!force && isFresh()) return Promise.resolve(state.report)
    if (state.running) return state.running
    state.running = Promise.resolve()
      .then(() => runDoctor(resolveRuntime(ctx, config)))
      .then(async (report) => {
        state.report = report
        state.createdAt = Date.now()
        state.error = undefined
        // 历史列表与快照列表跟着报告一起刷新（失败不抛错，不影响报告本身）
        await refreshHistory()
        return report
      })
      .catch((error) => {
        state.error = error
        throw error
      })
      .finally(() => {
        state.running = undefined
      })
    return state.running
  }

  // Browser evidence has its own TTL; cached health scores and rules remain unchanged.
  const refresh = (options) => {
    const cache = options?.force !== true && isFresh()
    return refreshBase(options).then((report) => ({ ...report, frontend: frontendSnapshot(), coverage: coverageSnapshot(report.coverage, { cache, ttlMs: refreshMs }) }))
  }
  const preflight = (report, candidateDir) => {
    const runtime = resolveRuntime(ctx, config)
    const validInput = typeof candidateDir === 'string' && candidateDir.trim().length > 0 && candidateDir.length <= 2048 && !/[\0\r\n]|:\/\//.test(candidateDir)
    const localDir = validInput ? resolve(runtime.cwd ?? process.cwd(), candidateDir) : candidateDir
    return { ...report, bundleSources: inspectBundleSources({ profileDir: runtime.profileDir, dshRoot: report.env?.dshRoot ?? runtime.dshRoot, dshVersion: report.env?.dshVersion, candidateDir: localDir }) }
  }

  /** 读导出历史与快照列表（只读；失败就清空，不抛错）。 */
  async function refreshHistory() {
    const rt = resolveRuntime(ctx, config)
    const home = rt.home
    const store = await loadOptional('store')
    if (!store) {
      state.exportsDir = undefined
      state.history = []
    } else {
      try {
        state.exportsDir = store.exportsDir({ home })
        state.history = await store.listExports({ home, limit: 5 })
      } catch {
        state.history = []
      }
    }
    const ckpt = await loadOptional('checkpoint')
    if (!ckpt?.listCheckpoints) {
      state.checkpoints = []
    } else {
      try {
        state.checkpoints = await ckpt.listCheckpoints({ home, profile: rt.profile })
      } catch {
        state.checkpoints = []
      }
    }
  }

  /**
   * 生成一份脱敏导出。默认脱敏（家目录/用户名/主机名/密钥/会话 id），
   * 因为「导出一份报告发给人看」是这个功能最常见的用法 —— 不脱敏的导出等于制造新的泄漏。
   */
  async function exportReport(report, format = 'markdown', { redact = true } = {}) {
    const store = await loadOptional('store')
    if (!store) throw new Error('导出模块不可用（lib/store.js 缺失）')
    const runtime = resolveRuntime(ctx, config)
    let body = report
    let redaction = { hits: {} }
    if (redact) {
      const redactMod = await loadOptional('redact')
      if (redactMod?.redactReport) redaction = redactMod.redactReport(report, { home: runtime.home })
    }
    if (redact && !redaction.report) throw new Error('脱敏模块不可用，已停止导出，未写入原始报告')
    body = redaction.report ?? report
    const text = format === 'json' ? renderJson(body) : renderMarkdown(body)
    // score 要显式传：store 是从入参读的，不会去猜报告结构（脱敏后的对象结构也不该被它依赖）
    const score = body?.summary?.score ?? report?.summary?.score ?? null
    const meta = await store.exportReport({ text, format, report: body, home: runtime.home, score })
    const totalRedactions = Object.values(redaction.hits ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0)
    void refreshHistory()
    return { ...meta, redactions: totalRedactions, redactionHits: redaction.hits ?? {}, redacted: redact }
  }

  function historyLines(limit = 5) {
    const items = state.history.slice(0, limit)
    if (items.length === 0) return `还没有导出记录。用 /doctor export 生成一份（默认脱敏）。`
    const head = `导出目录：${state.exportsDir ?? '(未知)'}`
    const rows = items.map((it) => {
      const size = it.bytes >= 1024 ? `${(it.bytes / 1024).toFixed(1)} KB` : `${it.bytes} B`
      return `· ${it.name} — ${it.format} · ${size} · 得分 ${it.score ?? 'na'}`
    })
    return [head, ...rows].join('\n')
  }

  // 启动即预热，让面板首屏就有数据
  refresh().catch(() => {})

  const disposers = []
  const onDispose = (fn) => {
    if (typeof fn === 'function') disposers.push(fn)
  }
  onDispose(() => frontend.dispose())

  /* ------------------------------ 工具 ------------------------------ */
  const tools = ctx.get?.('tools')
  if (tools && typeof tools.register === 'function') {
    onDispose(
      tools.register({
        name: 'dsh_doctor',
        description:
          '体检当前 DSH 运行环境（Node/安装/配置/插件/数据/工作区/环境变量/本地 Web），只读探测，不读取任何密钥的值。返回诊断结果、得分、分组覆盖与 bundle 来源。可对本地候选目录只读预检声明重叠；不执行包代码或安装。',
        parameters: {
          type: 'object',
          properties: {
            group: {
              type: 'string',
              description:
                '只看某一类别；省略则返回全部。旧名 install/env/profile/web 仍可用（自动映射到新类别）。',
              enum: [
                ...CATEGORIES,
                'install',
                'env',
                'profile',
                'web',
              ],
            },
            format: {
              type: 'string',
              description: 'markdown = 完整分组报告；compact = 一屏摘要；json = 结构化结果；discussion = 脱敏可粘贴求助报告。默认 compact。',
              enum: ['compact', 'markdown', 'json', 'discussion'],
            },
            symptom: {
              type: 'string',
              description: '可选：按症状快捷分诊（boot-fail / ui-blank / model-error / slow-token / install-fail）。',
              enum: ['boot-fail', 'ui-blank', 'model-error', 'slow-token', 'install-fail'],
            },
            onlyProblems: {
              type: 'boolean',
              description: '只列出 issue 状态的条目（severity error/warning）。',
            },
            force: {
              type: 'boolean',
              description: '强制重新探测，忽略缓存。',
            },
            export: {
              type: 'string',
              description:
                '把报告导出到本地目录（默认脱敏：家目录/用户名/主机名/密钥/会话 id 全部替换），返回文件路径。',
              enum: ['markdown', 'json'],
            },
            candidateDir: {
              type: 'string',
              description: '可选本地候选包目录（不是压缩包或 URL）；相对体检工作区（Config cwd 或 Host 工作目录）。省略不预检。只读取有界元数据，工具/patch 声明不全保留未核实。',
              minLength: 1,
              maxLength: 2048,
            },
            history: {
              type: 'boolean',
              description: '列出最近的导出记录（名称、格式、大小、得分）。',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              score: { type: 'number', description: '健康得分 0-100' },
              summary: { type: 'object', description: 'ok/warn/fail/skip/total/score 计数' },
              coverage: { type: 'object', description: '整次扫描的分组执行/跳过/未知/采集失败与实际文件测量；不受明细过滤影响' },
              bundleSources: { type: 'object', description: '本地声明来源、providedBy、候选预检与未核实原因；不代表运行时冲突' },
              problems: {
                type: 'array',
                description: '需要处理的条目（severity error/warning）',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', description: '规则编号，如 DSH-CFG-003' },
                    category: { type: 'string' },
                    severity: { type: 'string' },
                    title: { type: 'string' },
                    summary: { type: 'string' },
                    recommendations: { type: 'array', items: { type: 'string' } },
                    repairOffers: { type: 'array', description: '适用的准备动作；调用 dsh_repair prepare 后仍须预览和用户确认', items: { type: 'object' } },
                  },
                },
              },
              text: { type: 'string', description: '渲染好的报告正文' },
            },
          },
          render(_args, value) {
            const text = typeof value?.text === 'string' && value.text ? value.text : summaryLine(state.report)
            return [{ type: 'text', text }]
          },
        },
        isConcurrencySafe: () => true,
        timeoutMs: 20000,
        async execute(args = {}) {
          // 未知分组必须当场拒绝：否则 normalizeCategory 返回 undefined，
          // 报告悄悄变成全量，调用方以为自己在看某一组。先校验再跑体检，省下 3s。
          const group = normalizeCategory(args.group)
          if (args.group !== undefined && args.group !== null && args.group !== '' && !group) {
            return {
              score: state.report?.summary?.score ?? null,
              summary: state.report?.summary ?? null,
              problems: [],
              text: [
                `未知分组：${String(args.group)}`,
                `可用分组：${CATEGORIES.join(' / ')}`,
                `旧别名：${Object.keys(LEGACY_GROUP_ALIAS).join(' / ')}（会自动映射到新类别）`,
              ].join('\n'),
            }
          }
          const baseReport = await refresh({ force: args.force === true })
          const report = args.candidateDir !== undefined ? preflight(baseReport, args.candidateDir) : baseReport
          const onlyProblems = args.onlyProblems === true
          const repairOffers = buildRepairActions(report, resolveRuntime(ctx, config))
          const problems = (report.results ?? [])
            .filter((r) => r.status === 'issue' && (!group || r.category === group))
            .map((r) => ({
              id: r.id,
              category: r.category,
              severity: r.severity,
              title: r.title ?? r.id,
              summary: r.summary,
              recommendations: r.recommendations,
              repairOffers: repairOffers
                .filter((offer) => offer.ruleIds.includes(r.id))
                .map((offer) => ({ offerId: offer.id, kind: offer.kind, prepareArgs: offer.prepareArgs, requiredInputs: offer.inputs.map((input) => input.name) })),
            }))
          const lines = []
          if (args.export === 'markdown' || args.export === 'json') {
            try {
              const meta = await exportReport(report, args.export)
              const hits = Object.entries(meta.redactionHits ?? {})
                .filter(([, n]) => n > 0)
                .map(([k, n]) => `${k}×${n}`)
                .join(' · ')
              lines.push(`已导出 ${args.export}：${meta.path}`)
              lines.push(
                `脱敏 ${meta.redactions} 处${hits ? `（${hits}）` : ''}${meta.redacted ? '' : '（未脱敏，调用方要求原样）'}`,
              )
            } catch (error) {
              lines.push(`导出失败：${String(error?.message ?? error)}`)
            }
          }
          if (args.history === true) {
            await refreshHistory()
            lines.push(historyLines())
          }
          // 报告正文：只有显式指定 format 才渲染；只做导出/看历史时不要塞一屏报告进去。
          // 但「什么都没指定」必须给 compact，否则调用方拿到的是一段纯路径文字，看不出健康度。
          let body = ''
          let triage
          if (args.symptom) {
            triage = triageReport(report, args.symptom)
          }
          if (args.format === 'json') body = renderJson({ ...report, ...(triage ? { triage } : {}), results: (report.results ?? []).map((r) => ({ ...r, repairOffers: problems.find((p) => p.id === r.id)?.repairOffers ?? [] })) }, { group, onlyProblems })
          else if (args.format === 'discussion') {
            const redactMod = await loadOptional('redact')
            if (!redactMod?.redactReport) body = '脱敏模块不可用，已停止生成对外求助报告。'
            else body = renderDiscussionReport(redactMod.redactReport(report, { home: resolveRuntime(ctx, config).home }).report)
          } else if (args.format === 'markdown') body = renderMarkdown(report, { group, onlyProblems })
          else if (args.format === 'compact' || (args.export === undefined && args.history !== true)) body = renderCompact(report)
          if (triage && args.format !== 'json') {
            const triageText = renderTriageText(triage)
            body = body ? `${triageText}\n\n${body}` : triageText
          }
          const actionable = [...new Map(problems.flatMap((p) => p.repairOffers).map((offer) => [offer.offerId, offer])).values()]
          if (body && args.format !== 'json' && args.format !== 'discussion' && actionable.length) {
            body += '\n\n可准备的修复（尚未执行）：\n' + actionable.map((offer) =>
              `· dsh_repair action=prepare ${JSON.stringify(offer.prepareArgs)}${offer.requiredInputs.length ? `；由用户提供 ${offer.requiredInputs.join(' / ')}` : ''}`,
            ).join('\n') + '\n准备后先 preview，再由真实用户确认；也可使用面板修复中心。'
          }
          const text = [...lines, body].filter((x) => x !== '').join('\n\n')
          return { score: report.summary.score, summary: report.summary, coverage: report.coverage, bundleSources: report.bundleSources, ...(triage ? { triage } : {}), problems, text }
        },
      }),
    )
  }

  /* ------------------------------ 命令 ------------------------------ */
  const commands = ctx.get?.('commands')
  if (commands && typeof commands.register === 'function') {
    onDispose(
      commands.register({
        name: 'doctor',
        description: '体检 DSH 运行环境（只读）及覆盖/来源；/doctor preflight <目录> 预检；/doctor discussion 脱敏求助报告；/doctor triage [症状] 分诊；/doctor baseline|diff|verify|mute|unmute|muted 持续治理；/doctor tax 插件税；/doctor export [md|json]；/doctor repair 受控修复',
        handler: async (invocation) => {
          const raw = String(invocation?.rawInput ?? invocation?.input ?? invocation?.args ?? invocation?.text ?? '').trim()
          const parts = raw.split(/\s+/).filter(Boolean)
          const [sub, arg] = parts
          try {
            if (sub === 'repair') {
              const act = parts[1] ?? 'list'
              const target = parts[2]
              const yes = parts.includes('--yes')
              const valueParts = parts.slice(3).filter((p) => p !== '--yes')
              const outcome = await runRepair(act, {
                kind: act === 'prepare' ? target : undefined,
                proxyUrl: act === 'prepare' && target === 'proxy-env' ? valueParts[0] : undefined,
                target: act === 'prepare' && ['strip-bom', 'plugin-enable', 'plugin-quarantine', 'compat-exempt'].includes(target)
                  ? String(target === 'compat-exempt' ? valueParts[0] ?? '' : valueParts.join(' ')).replace(/^"|"$/g, '')
                  : undefined,
                dshVersion: act === 'prepare' && target === 'compat-exempt' ? valueParts[1] : undefined,
                entries: act === 'prepare' && target === 'workspace-exclude' ? valueParts : undefined,
                planId: act === 'rollback' || act === 'prepare' ? undefined : target,
                recordId: act === 'rollback' ? target : undefined,
                // 命令里的 --yes 是「人在这里明确同意」的等价物；工具里对应 confirm=<id>。
                confirm: yes ? target : undefined,
              })
              return { kind: ['failed', 'refused', 'partial'].includes(outcome.status) ? 'error' : 'success', text: outcome.text }
            }
            if (sub === 'preflight') {
              const dir = raw.slice('preflight'.length).trim().replace(/^"([\s\S]*)"$/, '$1')
              if (!dir.trim()) return { kind: 'error', text: '用法：/doctor preflight <本地候选包目录>（只读，不安装）' }
              return { kind: 'success', text: renderMarkdown(preflight(await refresh(), dir)) }
            }
            if (sub === 'history') {
              const report = await refresh()
              await refreshHistory()
              return { kind: 'success', text: `${historyLines(10)}\n\n${renderCompact(report)}` }
            }
            if (sub === 'export') {
              const format = arg === 'json' ? 'json' : 'markdown'
              const report = await refresh({ force: true })
              const meta = await exportReport(report, format)
              const hits = Object.entries(meta.redactionHits ?? {})
                .filter(([, n]) => n > 0)
                .map(([k, n]) => `${k}×${n}`)
                .join(' · ')
              return {
                kind: 'success',
                text: `已导出 ${format}：${meta.path}\n大小 ${meta.bytes} B · 脱敏 ${meta.redactions} 处${hits ? `（${hits}）` : ''}`,
              }
            }
            if (sub === 'discussion') {
              const report = await refresh({ force: true })
              const redactMod = await loadOptional('redact')
              if (!redactMod?.redactReport) return { kind: 'error', text: '脱敏模块不可用，已停止生成对外求助报告。' }
              const redacted = redactMod.redactReport(report, { home: resolveRuntime(ctx, config).home }).report
              return { kind: 'success', text: renderDiscussionReport(redacted) }
            }
            if (sub === 'triage') {
              const report = await refresh()
              if (!arg) {
                return { kind: 'success', text: `可用症状分诊：${SYMPTOM_IDS.join(' / ')}\n用法：/doctor triage <症状>` }
              }
              const res = triageReport(report, arg)
              return { kind: res ? 'success' : 'error', text: renderTriageText(res) }
            }
            if (sub === 'tax') {
              const report = await refresh({ force: true })
              const tax = report.pluginTax
              if (!tax?.available) return { kind: 'success', text: tax?.reason ?? '当前宿主未暴露工具或事件总线元数据。' }
              const lines = [
                `插件上下文与热路径开销：`,
                `· 工具定义：${tax.toolCount ?? '?'} 个 ≈ ${tax.estimatedTokens ?? '?'} tokens/请求（${tax.totalSchemaChars ?? '?'} chars）`,
                ...(tax.heaviestTools?.length ? [`· 最重工具：${tax.heaviestTools.map((t) => `${t.name}(~${t.estimatedTokens}t)`).join('、')}`] : []),
                `· 热路径监听器扇出：${tax.totalHotListeners ?? '未知'} 个`,
                ...(tax.limitations ?? []),
              ]
              return { kind: 'success', text: lines.join('\n') }
            }
            if (sub === 'baseline' || sub === 'diff' || sub === 'verify' || sub === 'mute' || sub === 'unmute' || sub === 'muted') {
              const gov = await loadOptional('governance')
              if (!gov) return { kind: 'error', text: '持续治理模块不可用（lib/governance.js 缺失）。' }
              const rt = resolveRuntime(ctx, config)
              if (sub === 'baseline') {
                const report = await refresh({ force: true })
                const note = parts.slice(1).join(' ').trim()
                const saved = await gov.saveBaseline(report, { home: rt.home, profile: rt.profile, note })
                await refresh({ force: true })
                return { kind: saved.ok ? 'success' : 'error', text: saved.ok ? `已保存基线（score=${saved.baseline.score ?? 'na'} · ${saved.baseline.rules.length} 条规则）` : saved.reason }
              }
              if (sub === 'diff') {
                const report = await refresh({ force: true })
                const d = report.governance?.diff
                if (!d?.available) return { kind: 'success', text: d?.reason ?? '尚无基线；先运行 /doctor baseline。' }
                return {
                  kind: 'success',
                  text: [
                    `基线对比（${d.source} @ ${d.savedAt ?? '未知'}）：`,
                    `· 新增：${d.newlyAdded.length} · 真修好：${d.trulyFixed.length} · 已静音非修好：${d.mutedNotFixed.length} · 仍未解决：${d.stillOpen.length}`,
                    ...(d.newlyAdded.map((x) => `+ [新增] ${x.id} ${x.title}`)),
                    ...(d.trulyFixed.map((x) => `✓ [真修好] ${x.id} ${x.title}`)),
                    ...(d.mutedNotFixed.map((x) => `~ [已静音] ${x.id} ${x.title}`)),
                  ].join('\n'),
                }
              }
              if (sub === 'verify') {
                const report = await refresh({ force: true })
                const list = report.governance?.repairVerification ?? []
                return {
                  kind: 'success',
                  text: list.length ? list.map((v) => `· ${v.recordId}（${v.title}）→ ${v.verdict}`).join('\n') : '暂无已应用的修复记录可供验回。',
                }
              }
              if (sub === 'muted') {
                const list = await gov.listMutedRules({ home: rt.home, profile: rt.profile })
                return {
                  kind: 'success',
                  text: list.length ? list.map((m) => `· ${m.ruleId}（${m.profile}）— ${m.reason}`).join('\n') : '当前没有已静音告警。',
                }
              }
              if (sub === 'mute') {
                const ruleId = parts[1]
                const reason = parts.slice(2).join(' ')
                const res = await gov.muteRule({ home: rt.home, profile: rt.profile, ruleId, reason })
                if (res.ok) await refresh({ force: true })
                return { kind: res.ok ? 'success' : 'error', text: res.ok ? `已静音 ${res.entry.ruleId}（原因：${res.entry.reason}）；不计为已修复。` : res.reason }
              }
              // unmute
              const res = await gov.unmuteRule({ home: rt.home, profile: rt.profile, ruleId: parts[1] })
              if (res.ok && res.removed > 0) await refresh({ force: true })
              return { kind: res.ok ? 'success' : 'error', text: res.ok ? `已取消静音（移除 ${res.removed} 条）。` : res.reason }
            }
            const report = await refresh({ force: true })
            return { kind: 'success', text: renderMarkdown(report) }
          } catch (error) {
            return { kind: 'error', text: `DSH Doctor 执行失败：${String(error?.message ?? error)}` }
          }
        },
      }),
    )
  }

  /* --------------------------- 修复执行（受控） --------------------------- */
  const repairController = createRepairController({
    refresh,
    runtime: () => resolveRuntime(ctx, config),
    loadModule: loadOptional,
  })
  const runRepair = (action, args) => repairController.run(action, args)

  if (tools && typeof tools.register === 'function') {
    onDispose(
      tools.register({
        name: 'dsh_repair',
        description:
          '查看、准备和执行 DSH Doctor 修复计划。prepare/preview 只生成和展示方案；apply/rollback 会向真实用户提问，用户同意后才备份执行或回滚。支持代理配置、profile BOM、日志脱敏及禁用前端条目的单插件启用；Host 复检不代表浏览器 UI 已恢复。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: 'list 列计划；prepare 准备真实动作；preview 预览；apply 确认执行；rollback 还原；history 看记录。默认 list。',
              enum: ['list', 'prepare', 'preview', 'apply', 'rollback', 'history'],
            },
            kind: { type: 'string', enum: ['proxy-env', 'strip-bom', 'secret-cleanup', 'plugin-enable', 'plugin-quarantine', 'compat-exempt', 'workspace-exclude', 'session-archive'], description: 'prepare 的动作类型。包含代理配置、去 BOM、日志脱敏、插件启用/隔离、精确版本兼容豁免、发布年龄白名单补全、损坏会话隔离归档。' },
            proxyUrl: { type: 'string', description: 'prepare proxy-env 时显式提供的 http(s) 代理地址，不含账号密码；写入主目录 .env，下次启动生效。' },
            target: { type: 'string', description: 'strip-bom：当前 profile 的 package.json/cordis.patch.yml；plugin-enable/quarantine：真实 entryId；compat-exempt：包名@精确版本。' },
            dshVersion: { type: 'string', description: 'prepare compat-exempt 时的当前 DSH 版本号。' },
            entries: { type: 'array', items: { type: 'string' }, description: 'prepare workspace-exclude 时的「包名@精确版本」数组。' },
            planId: { type: 'string', description: 'list/prepare 返回的计划 id，用于 preview/apply；准备快照15分钟过期。' },
            confirm: {
              type: 'string',
              description: 'apply 须与 planId 一致，rollback 须与 recordId 一致；随后仍会向真实用户提问，此参数本身不代表用户已同意。',
            },
            recordId: { type: 'string', description: '执行记录 id（action=history 可查），用于 rollback。' },
            force: { type: 'boolean', description: '先重新体检再取计划（默认用缓存报告）。' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              status: { type: 'string', description: 'prepared/applied/partial/failed/refused/noop/restored；partial 表示覆盖或复检未完整。' },
              text: { type: 'string', description: '渲染好的说明' },
              record: { type: 'object', description: '执行记录（apply 时返回）' },
              plan: { type: 'object', description: '计划摘要（preview 时返回）' },
            },
          },
          render(_args, value) {
            return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '（无输出）' }]
          },
        },
        isConcurrencySafe: () => false,
        // A human may need time to review the exact plan; prepared plans still expire after 15 minutes.
        timeoutMs: 5 * 60 * 1000,
        async execute(args = {}, exec = {}) {
          const action = String(args.action ?? 'list')
          const questions = ctx.get?.('userQuestions')
          const ask = exec.agent && typeof questions?.ask === 'function' ? async ({ action: operation, id, preview, signal }) => {
            const questionId = `doctor-${operation}-${id}`
            const label = operation === 'rollback' ? '同意回滚此记录' : '同意执行此方案'
            const answer = await questions.ask({
              agent: exec.agent,
              signal,
              questions: [{
                id: questionId,
                header: operation === 'rollback' ? '确认回滚' : '确认修复',
                question: `${operation === 'rollback' ? '回滚执行记录' : '执行修复方案'} ${id}？仅在你同意后修改文件。`,
                detail: JSON.stringify(preview, null, 2),
                options: [{ label }, { label: '取消' }],
              }],
            })
            const rows = answer?.answers
            return Array.isArray(rows) && rows.length === 1 && rows[0].id === questionId
              && Array.isArray(rows[0].selected) && rows[0].selected.length === 1 && rows[0].selected[0] === label
          } : undefined
          try {
            return await runRepairWithConsent(runRepair, action, args, { ask, signal: exec.signal })
          } catch {
            return { action, status: 'failed', text: '修复动作未完成，请重新预览后重试。' }
          }
        },
      }),
    )
  }

  /* --------------------------- 面板数据注入 --------------------------- */
  const webServer = ctx.get?.('webServer')
  // Shared by authenticated panel Fetch and optional initial HTML injection.
  const snapshot = () => {
      const report = state.report && panelReportOf({ ...state.report, frontend: frontendSnapshot(), coverage: coverageSnapshot(state.report.coverage, { cache: true, ttlMs: refreshMs }) })
      if (!report) {
        return { pending: true, error: state.error || state.panelTransportError ? PANEL_COLLECTION_ERROR : undefined }
      }
      // report 不传 raw facts/rules；model 从去除内部异常后的报告提取白名单展示字段（含 facts 派生信息）。
      // 两种只读通路共享同一 payload；准备好的文件正文和 patch 始终不进入它。
      const { facts: _facts, rules: _rules, plans: _plans, ...slim } = report
      // HTML only gets content-free plan summaries, never prepared file contents.
      slim.plans = repairController.snapshotPlans(report.plans ?? [])
      // 面板要 5 个页面：整理数据的活交给 lib/view-model.js（纯函数、可单测），
      // 面板只负责画。模块缺失时不注入 model，client 会用报告本体现场拼一份。
      const viewModel = optionalModules.get('view-model')
      const panelCss = optionalModules.get('panel-css')
      let model
      try {
        model = typeof viewModel?.buildViewModel === 'function' ? viewModel.buildViewModel({ ...report, plans: slim.plans }, { limitIssues: 40, limitClusters: 12 }) : undefined
      } catch {
        model = undefined
      }
      return {
        pending: false,
        error: state.panelTransportError,
        report: slim,
        model,
        styles: typeof panelCss?.PANEL_CSS === 'string' ? panelCss.PANEL_CSS : undefined,
        stale: Date.now() - state.createdAt > refreshMs,
        refreshInFlight: Boolean(state.running),
        staleAfterMs: refreshMs,
        generatedAt: report.generatedAt,
        // 导出历史只读展示；随面板认证请求或 Web 首屏快照一起返回，不触发导出动作。
        exports: { dir: state.exportsDir, items: state.history.slice(0, 5) },
        checkpoints: (state.checkpoints || []).slice(0, 8).map((c) => ({
          id: c.id,
          profile: c.profile,
          createdAt: c.createdAt,
          note: c.note ?? '',
          fileCount: c.fileCount,
        })),
        governancePanel: { available: state.governancePanelEnabled === true },
        repair: {
          available: state.repairPanelEnabled === true,
          error: state.repairTransportError,
          actions: buildRepairActions(state.report, resolveRuntime(ctx, config)),
        },
      }
    }
    // Connection owns the authentication fence. Reactively mount when it arrives,
  // including after this optional plugin has already activated.
  const mountPanelData = (panelCtx) => {
    try {
      const dispose = registerPanelData(panelCtx.get?.('connection'), {
        refresh,
        snapshot,
        ready: () => Promise.all([loadOptional('view-model'), loadOptional('panel-css')]),
      })
      if (typeof dispose === 'function') {
        if (typeof panelCtx.effect === 'function') panelCtx.effect(() => dispose)
        else onDispose(dispose)
      }
      state.panelTransportError = undefined
    } catch {
      // Optional route failures must not disable the diagnostic tools or leak raw errors.
      state.panelTransportError = '面板数据接口暂未就绪，请重新启用插件后重试。'
    }
  }
  const mountRepairPanel = (panelCtx) => {
    state.repairPanelEnabled = false
    try {
      const dispose = registerRepairPanel(panelCtx.get?.('connection'), {
        runRepair,
        getActions: async () => buildRepairActions(await refresh(), resolveRuntime(ctx, config)),
        onChanged: () => refresh({ force: true }),
      })
      if (typeof dispose === 'function') {
        state.repairPanelEnabled = true
        if (typeof panelCtx.effect === 'function') panelCtx.effect(() => dispose)
        else onDispose(dispose)
      }
      state.repairTransportError = state.repairPanelEnabled ? undefined
        : !panelCtx.get?.('connection')?.browserPeer
          ? '当前宿主缺少 browserPeer 所有者认证，网页修复未启用；对话修复仍保留真实用户确认。'
          : '当前宿主缺少网页修复所需的 Connection 能力。'
    } catch {
      state.repairTransportError = '面板修复入口暂未就绪，请使用对话中的修复工具。'
    }
  }
  const mountFrontend = (panelCtx) => {
    state.frontendEnabled = false
    try {
      const connection = panelCtx.get?.('connection')
      const dispose = registerFrontendObservation(connection, frontend)
      state.frontendEnabled = typeof dispose === 'function'
      state.frontendReason = state.frontendEnabled
        ? '所有者浏览器回报已启用；只有收到当前版本的有效回报才显示浏览器阶段。'
        : !connection?.browserPeer
          ? '当前宿主缺少 browserPeer 所有者认证，网页修复与浏览器回报均未启用；Host 诊断仍可用。'
          : '当前宿主缺少浏览器回报所需的 Connection 能力；浏览器阶段保留未知。'
      if (dispose) {
        const cleanup = () => { state.frontendEnabled = false; return dispose() }
        if (typeof panelCtx.effect === 'function') panelCtx.effect(() => cleanup)
        else onDispose(cleanup)
      }
    } catch {
      state.frontendReason = '浏览器回报入口暂未就绪；浏览器阶段保留未知。'
    }
  }
  const mountGovernancePanel = (panelCtx) => {
    state.governancePanelEnabled = false
    try {
      const dispose = registerGovernancePanel(panelCtx.get?.('connection'), {
        getReport: () => state.report || refresh(),
        getRuntime: () => resolveRuntime(ctx, config),
        onChanged: () => refresh({ force: true }),
      })
      if (typeof dispose === 'function') {
        state.governancePanelEnabled = true
        if (typeof panelCtx.effect === 'function') panelCtx.effect(() => dispose)
        else onDispose(dispose)
      }
    } catch {
      state.governancePanelEnabled = false
    }
  }
  const mountConnection = (panelCtx) => { mountPanelData(panelCtx); mountRepairPanel(panelCtx); mountGovernancePanel(panelCtx); mountFrontend(panelCtx) }
  if (typeof ctx.inject === 'function') ctx.inject(['connection'], mountConnection)
  else mountConnection(ctx)
  if (webServer && typeof webServer.tapIndex === 'function') {
    onDispose(
      webServer.tapIndex((html) => {
        if (!isFresh()) refresh().catch(() => {})
        let payload
        try {
          payload = JSON.stringify(snapshot()).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ')
        } catch {
          payload = '{"pending":true}'
        }
        const tag = `<script type="application/json" id="${REPORT_ELEMENT_ID}">${payload}</script>`
        return html.includes('</head>') ? html.replace('</head>', `${tag}\n</head>`) : `${tag}\n${html}`
      }),
    )
  }

  // 兜底：即使上面全部不可用，也让插件能加载、能通过命令/工具之外的途径排查
  if (disposers.length > 0 && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 卸载时的清理失败不影响其它插件 */
        }
      }
    })
  }
}

export default { apply }
