/**
 * DSH Doctor — 纯函数按症状分诊模块（零 node:* 依赖，供 view-model / Host / CLI 共用）。
 *
 * 把「按模块分组的 37+ 条规则」映射为用户最直观的 5 种排障场景：
 *   boot-fail / ui-blank / model-error / slow-token / install-fail
 */

export const SYMPTOM_IDS = Object.freeze([
  'boot-fail',
  'ui-blank',
  'model-error',
  'slow-token',
  'install-fail',
])

export const SYMPTOM_PROFILES = Object.freeze({
  'boot-fail': Object.freeze({
    id: 'boot-fail',
    title: '启动失败 / 崩溃起不来',
    description: 'DSH 无法启动、桌面端欢迎页报 431、或加载某插件后进程退出。',
    rules: ['DSH-ENV-001', 'DSH-ENV-003', 'DSH-CFG-001', 'DSH-CFG-002', 'DSH-CFG-003', 'DSH-CFG-004', 'DSH-CFG-005', 'DSH-CFG-006', 'DSH-PLG-002', 'DSH-INST-008', 'DSH-NET-006', 'DSH-LOG-003'],
    nextSteps: [
      '先运行离线预检：`dsh-doctor boot --import-probe` 定位卡在哪个入口或配置项',
      '若为坏插件阻断启动，可先隔离：`dsh-doctor quarantine <entryId> --yes`（不删包，可回滚）',
      '若刚升级或改配置后起不来，用快照回滚：`dsh-doctor checkpoint list` / `rollback <id> --yes`',
    ],
  }),
  'ui-blank': Object.freeze({
    id: 'ui-blank',
    title: '界面空白 / 插件面板不显示',
    description: '宿主已运行，但侧栏、设置页或某插件区域空白或未挂载。',
    rules: ['DSH-PLG-006', 'DSH-CFG-006', 'DSH-NET-001', 'DSH-NET-006'],
    nextSteps: [
      '查看「界面分层证据」与 Shell `data-slot` 锚点，区分资源未获取、入口失败与渲染异常',
      '核对插件是否声明 `dsh.bundle.patch` 与 `exports["./client"]`，并检查是否有禁用前端条目',
      '安装或启用前端条目后，请刷新页面（F5）；若管理器提示重启，请重启 DSH',
    ],
  }),
  'model-error': Object.freeze({
    id: 'model-error',
    title: '模型报错 / 连接超时 / 401·404·429',
    description: '对话发不出请求、频繁超时、返回 401/404/400 或代理路由异常。',
    rules: ['DSH-CFG-007', 'DSH-NET-002', 'DSH-NET-003', 'DSH-NET-004', 'DSH-NET-005', 'DSH-SEC-001', 'DSH-SEC-002'],
    nextSteps: [
      '核对 `DSH-CFG-007`：OpenAI 协议需带 `/v1`、Anthropic 协议不能带 `/v1`，非推理模型不配 `reasoningEfforts`',
      '核对 `DSH-NET-002` 四步探测（DNS → TCP → TLS → HTTP），确认当前网络或代理放行目标域名',
      '401/403 请核对 `.credentials.yaml` 或 `apiKeyEnv` 是否配置且未过期',
    ],
  }),
  'slow-token': Object.freeze({
    id: 'slow-token',
    title: '响应变慢 / Token 开销大 / 冷启动慢',
    description: '首轮提示词过重、工具定义吃大量上下文、或超大会话拖慢冷启动。',
    rules: ['DSH-LOG-004', 'DSH-RUN-001', 'DSH-PLG-001', 'DSH-LOG-002'],
    nextSteps: [
      '查看「插件上下文与热路径开销」（`/doctor tax`），排查 schema token 过重或热事件监听器过多的插件',
      '若命中 `DSH-LOG-004` 超大会话（>50MB），建议归档旧会话并拆分成短任务会话',
      '若可用内存不足 5%（`DSH-RUN-001`），关闭冗余进程后再重试',
    ],
  }),
  'install-fail': Object.freeze({
    id: 'install-fail',
    title: '插件安装 / 卸载 / 升级报错',
    description: 'pnpm 安装失败、lockfile 与 manifest 漂移、BOM 报错或本地依赖断链。',
    rules: ['DSH-PLG-004', 'DSH-CFG-005', 'DSH-INST-001', 'DSH-INST-003', 'DSH-INST-004', 'DSH-INST-005', 'DSH-INST-006', 'DSH-INST-007', 'DSH-INST-008', 'DSH-INST-010', 'DSH-WS-002'],
    nextSteps: [
      '若命中 `DSH-CFG-005`（UTF-8 BOM），可使用 `/doctor repair prepare strip-bom` 预览并清除 BOM',
      '若命中 `DSH-PLG-004`（manifest ↔ lockfile 漂移），在 profile 目录执行 `pnpm install` 对齐锁文件',
      '若为本地 `file:`/`link:` 路径失效（`DSH-INST-003`），核对目标目录并重新安装或移除无效依赖',
    ],
  }),
})

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeResults(report) {
  if (!isObject(report)) return []
  if (Array.isArray(report.results)) return report.results.filter(isObject)
  if (Array.isArray(report.checks)) {
    return report.checks.filter(isObject).map((c) => ({
      id: c.id,
      category: c.category ?? c.group,
      status: c.status === 'ok' ? 'pass' : c.status === 'fail' || c.status === 'warn' ? 'issue' : 'unknown',
      severity: c.status === 'fail' ? 'error' : c.status === 'warn' ? 'warning' : 'info',
      title: c.title ?? c.id,
      summary: c.summary ?? c.detail ?? '',
      evidence: Array.isArray(c.evidence) ? c.evidence : [],
      recommendations: Array.isArray(c.recommendations) ? c.recommendations : c.hint ? [c.hint] : [],
    }))
  }
  return []
}

function collectSignals(report, symptomId) {
  const signals = []
  if (symptomId === 'ui-blank' && isObject(report?.frontend)) {
    const fe = report.frontend
    if (fe.stale === true) signals.push('浏览器回报已过期（>2 分钟），请先点击刷新体检数据')
    const failedMods = Array.isArray(fe.modules) ? fe.modules.filter((m) => m?.error && m.error !== 'none') : []
    if (failedMods.length) {
      signals.push(`浏览器模块异常：${failedMods.slice(0, 5).map((m) => `${m.id}(${m.error})`).join('、')}`)
    }
    const sa = fe.slotAnchors
    if (isObject(sa) && sa.available === true) {
      signals.push(`Shell data-slot 锚点：共 ${sa.total} 个 · 渲染异常 ${sa.activeErrors} · 曾异常已恢复 ${sa.recoveredErrors} · 空容器 ${sa.empty}`)
      const badSlots = Array.isArray(sa.slots) ? sa.slots.filter((s) => s?.state === 'error' || s?.state === 'empty').slice(0, 5) : []
      if (badSlots.length) {
        signals.push(`异常/空 slot：${badSlots.map((s) => `${s.key}[${s.state}]`).join('、')}`)
      }
    }
  }
  if (symptomId === 'slow-token' && isObject(report?.pluginTax)) {
    const tax = report.pluginTax
    if (tax.available === true) {
      signals.push(`工具定义上下文开销：${tax.toolCount} 个工具 ≈ ${tax.estimatedTokens} tokens/请求`)
      if (Number.isFinite(tax.totalHotListeners)) {
        signals.push(`热路径事件监听器扇出总数：${tax.totalHotListeners}`)
      }
    } else if (tax.reason) {
      signals.push(String(tax.reason))
    }
  }
  return signals
}

/** 对一份体检报告执行单个症状分诊；未知症状或无效报告返回 null。 */
export function triageReport(report, symptomId) {
  const id = typeof symptomId === 'string' ? symptomId.trim() : ''
  const profile = SYMPTOM_PROFILES[id]
  if (!profile || !isObject(report)) return null

  const results = normalizeResults(report)
  const byId = new Map()
  for (const row of results) {
    if (typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row)
  }

  const matchedIssues = []
  const unknownRules = []
  const passedRules = []

  for (const ruleId of profile.rules) {
    const row = byId.get(ruleId)
    if (!row) continue
    if (row.status === 'issue') {
      matchedIssues.push({
        id: row.id,
        severity: row.severity === 'error' ? 'error' : 'warning',
        title: String(row.title ?? row.id),
        summary: String(row.summary ?? ''),
        recommendations: Array.isArray(row.recommendations) ? row.recommendations.slice(0, 3) : [],
      })
    } else if (row.status === 'unknown') {
      unknownRules.push({
        id: row.id,
        title: String(row.title ?? row.id),
        summary: String(row.summary ?? ''),
      })
    } else if (row.status === 'pass') {
      passedRules.push(row.id)
    }
  }

  matchedIssues.sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error'))
  const signals = collectSignals(report, id)

  return {
    id: profile.id,
    title: profile.title,
    description: profile.description,
    matchedIssues,
    unknownRules,
    passedCount: passedRules.length,
    signals,
    nextSteps: profile.nextSteps.slice(),
  }
}

/** 生成全部 5 类症状的分诊摘要数组（供面板和视图模型消费）。 */
export function buildAllSymptomTriage(report) {
  if (!isObject(report)) return []
  return SYMPTOM_IDS.map((id) => triageReport(report, id)).filter(Boolean)
}

/** 把单个症状分诊结果渲染为可读文本。 */
export function renderTriageText(triage) {
  if (!triage) return '未知症状，可用：' + SYMPTOM_IDS.join(' / ')
  const lines = [
    `## 症状分诊：${triage.title} (${triage.id})`,
    triage.description,
  ]
  if (triage.matchedIssues.length) {
    lines.push('', `命中异常（${triage.matchedIssues.length} 条）：`)
    for (const item of triage.matchedIssues) {
      lines.push(`- [${item.severity === 'error' ? '错误' : '提醒'}] ${item.id} ${item.title} — ${item.summary}`)
    }
  } else {
    lines.push('', '关联规则未命中明确故障。')
  }
  if (triage.signals.length) {
    lines.push('', '运行期补充信号：')
    for (const s of triage.signals) lines.push(`- ${s}`)
  }
  if (triage.unknownRules.length) {
    lines.push('', `尚待核对（${triage.unknownRules.length} 条）：${triage.unknownRules.map((u) => u.id).join('、')}`)
  }
  lines.push('', '排查建议：')
  for (const step of triage.nextSteps) lines.push(`- ${step}`)
  return lines.join('\n')
}

export default {
  SYMPTOM_IDS,
  SYMPTOM_PROFILES,
  triageReport,
  buildAllSymptomTriage,
  renderTriageText,
}
