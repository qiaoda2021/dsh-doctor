/**
 * DSH Doctor — 修复动作目录（公开 offer 层）。
 *
 * 报告里的诊断结果描述「哪里不对」，这个模块只回答「有哪几个用户可点、可确认的动作」。
 * 它是纯函数：不读环境、不碰磁盘、不生成 id、不看时间——同一份报告永远得到同一份目录，
 * 这样面板取数、Agent 工具和回归测试看到的是同一组承诺。
 *
 * 输出契约（docs/dev-log/2026-10-25-通用发布与确认修复闭环.md「Catalog」）：
 *   buildRepairActions(report, runtime = {}) => Offer[]
 *   Offer = { id, kind, title, summary, ruleIds, prepareArgs, inputs, restartRequired }
 *
 * 文件动作的目标仅来自可信 runtime 与固定文件名；诊断文字不是写目标。
 * plugin-enable 只使用原生管理器关联的 entryId，并在准备及执行前重新取数校验。
 * offer 不是 plan，不授予执行权限；每个计划仍需预览与用户确认。
 * 不承诺自动重装或版本回退，也不把 Host 复检当成浏览器已经显示 UI。
 */

import { createHash } from 'node:crypto'
import { canEnablePlugin, pluginOfferId, PLUGIN_UI_RULE_ID } from './plugin-recovery.js'
import { isProtectedEntry } from './boot-check.js'

const QUARANTINE_RULES = ['DSH-CFG-003', 'DSH-CFG-006', 'DSH-PLG-002', 'DSH-PLG-006']

/** offer id ↔ 执行器 kind 的固定映射。顺序即输出顺序，保证面板稳定。 */
const OFFERS = [
  { id: 'offer-proxy-env', kind: 'proxy-env', rules: ['DSH-NET-002', 'DSH-NET-003'] },
  { id: 'offer-bom-package', kind: 'strip-bom', rules: ['DSH-CFG-005', 'DSH-INST-001'], file: 'package.json' },
  { id: 'offer-bom-patch', kind: 'strip-bom', rules: ['DSH-CFG-005'], file: 'cordis.patch.yml' },
  { id: 'offer-secret-cleanup', kind: 'secret-cleanup', rules: ['DSH-SEC-003'] },
]

/** 规则号的固定次序：合并去重后按它排，避免「谁先出现谁在前」的抖动。 */
const RULE_ORDER = ['DSH-CFG-005', 'DSH-INST-001', 'DSH-NET-002', 'DSH-NET-003', 'DSH-SEC-003']

const CONTROL = /[\x00-\x1f\x7f]/
const WIN_DRIVE = /^[A-Za-z]:[\\/]/
const WIN_UNC = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/

/** 代理地址只能由用户显式输入；目录里不预填任何猜测值（含本机 buzz 例外地址）。 */
function proxyInputs() {
  return [{ name: 'proxyUrl', label: '代理地址', required: true, placeholder: 'http://127.0.0.1:PORT' }]
}

/**
 * 判定 runtime.profileDir 是否是一个可以拼固定文件名的可信绝对路径，并返回它的
 * 路径风格。相对路径、空值、带穿越段、带控制字符的输入一律不给 BOM 动作——
 * 拼不出来就不承诺，而不是退回「证据里那个路径」。
 *
 * 这里刻意不用 node:path 的 join/sep：宿主可能是 Windows，但报告的 runtime 也可能来自
 * POSIX 侧的快照，混用会造成 `\home\user\...` 这种既不是 Windows 也不是 POSIX 的怪路径。
 * 按输入自身的风格拼接，两种写法都能得到各自正确的结果。
 */
function profileBase(value) {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (!raw || CONTROL.test(raw)) return undefined
  let sep
  if (WIN_DRIVE.test(raw)) sep = raw[2]
  else if (WIN_UNC.test(raw)) sep = raw.startsWith('\\\\') ? '\\' : '/'
  else if (raw.startsWith('/')) sep = '/'
  else return undefined
  if (raw.split(/[\\/]+/).includes('..')) return undefined
  const base = raw.replace(/[\\/]+$/, '')
  if (!base) return { base: sep, sep }
  // 盘符根（C:）后面必须还剩分隔符，否则 C:package.json 会被当成驱动器相对路径。
  if (WIN_DRIVE.test(base) && base.length === 2) return { base: `${base}${sep}`, sep }
  return { base, sep }
}

/** 可信目录 + 固定文件名，不读证据、不做 glob、不跟随任何外部输入。 */
function fixedTarget(trusted, name) {
  if (!trusted) return undefined
  return trusted.base.endsWith(trusted.sep) ? `${trusted.base}${name}` : `${trusted.base}${trusted.sep}${name}`
}

/** 只把「确实 issue」的结果算进来；pass / unknown / 脏条目都不产生动作。 */
function issueIds(report) {
  const results = report && typeof report === 'object' ? report.results : undefined
  if (!Array.isArray(results)) return new Set()
  const ids = new Set()
  for (const item of results) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    if (item.status !== 'issue') continue
    const id = typeof item.id === 'string' ? item.id : undefined
    if (id) ids.add(id)
  }
  return ids
}

/** facts 只读，形状不明就当没有——缺事实时宁可不给动作。 */
function configurationOf(report) {
  const facts = report && typeof report === 'object' ? report.facts : undefined
  const cfg = facts && typeof facts === 'object' ? facts.configuration : undefined
  return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
}

function sortRules(ids) {
  const rank = (id) => {
    const index = RULE_ORDER.indexOf(id)
    return index === -1 ? RULE_ORDER.length : index
  }
  return [...ids].sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b)))
}

function proxyOffer(ruleIds) {
  return {
    id: 'offer-proxy-env',
    kind: 'proxy-env',
    title: '配置代理环境变量',
    // 只承诺「按你给的地址写 home/.env 并复检」，不承诺治愈连接；代理是否放行该域名要人来判。
    summary: '把显式填写的 http(s) 代理写进 home/.env，下次启动生效；只在你确认当前网络需要代理时使用，不表示它是根因。',
    ruleIds,
    prepareArgs: { kind: 'proxy-env' },
    inputs: proxyInputs(),
    restartRequired: true,
  }
}

function bomOffer(file, ruleIds) {
  return {
    id: file === 'package.json' ? 'offer-bom-package' : 'offer-bom-patch',
    kind: 'strip-bom',
    title: `移除 profile/${file} 的 UTF-8 BOM`,
    summary: `去掉 ${file} 文件头的 UTF-8 BOM 再重写；写前备份、写后复检，目标固定为当前 profile 的该文件。`,
    ruleIds,
    prepareArgs: { kind: 'strip-bom', target: undefined },
    inputs: [],
    restartRequired: true,
  }
}

function secretOffer(ruleIds) {
  return {
    id: 'offer-secret-cleanup',
    kind: 'secret-cleanup',
    title: '清理日志里的明文密钥',
    summary: '用专用清理器备份并清理命中日志，最近 10 分钟仍有写入的文件延后处理；命中内容不进报告。',
    ruleIds,
    prepareArgs: { kind: 'secret-cleanup' },
    inputs: [],
    restartRequired: false,
  }
}

/**
 * @param {object} report  一次体检报告（至少含 results；facts 可选）
 * @param {{profileDir?: string}} runtime  可信运行时上下文；profileDir 是唯一写目标来源
 * @returns {Array<object>} 纯 JSON 数组，已按固定顺序排列并按 offer 去重
 */
export function buildRepairActions(report, runtime = {}) {
  const issues = issueIds(report)
  if (issues.size === 0) return []
  const cfg = configurationOf(report)
  const trusted = profileBase(runtime && typeof runtime === 'object' ? runtime.profileDir : undefined)

  const collected = new Map()

  const note = (offerId, ruleId) => {
    if (!collected.has(offerId)) collected.set(offerId, new Set())
    collected.get(offerId).add(ruleId)
  }

  for (const rule of ['DSH-NET-002', 'DSH-NET-003']) {
    if (issues.has(rule)) note('offer-proxy-env', rule)
  }
  if (issues.has('DSH-CFG-005')) {
    if (cfg.profilePkgBom === true) note('offer-bom-package', 'DSH-CFG-005')
    if (cfg.patchBom === true) note('offer-bom-patch', 'DSH-CFG-005')
  }
  if (!issues.has('DSH-CFG-005') && issues.has('DSH-INST-001')) {
    if (cfg.profilePkgBom === true || report?.facts?.installer?.channel?.manifest?.bom === true) {
      note('offer-bom-package', 'DSH-INST-001')
    }
  }
  if (issues.has('DSH-SEC-003')) note('offer-secret-cleanup', 'DSH-SEC-003')

  const actions = []
  for (const offer of OFFERS) {
    const rules = collected.get(offer.id)
    if (!rules) continue
    let action
    if (offer.kind === 'proxy-env') action = proxyOffer(sortRules(rules))
    else if (offer.kind === 'strip-bom') {
      const target = fixedTarget(trusted, offer.file)
      // 目录不可信就不给 BOM 动作：没有可信落点时不制造可执行承诺。
      if (!target) continue
      action = bomOffer(offer.file, sortRules(rules))
      action.prepareArgs.target = target
    } else action = secretOffer(sortRules(rules))
    const ordered = ['id', 'kind', 'title', 'summary', 'ruleIds', 'prepareArgs', 'inputs', 'restartRequired']
    const shaped = {}
    for (const key of ordered) shaped[key] = action[key]
    actions.push(shaped)
  }
  if (issues.has(PLUGIN_UI_RULE_ID)) {
    for (const entry of report?.facts?.pluginUi?.entries ?? []) {
      if (!canEnablePlugin(entry)) continue
      actions.push({ id: pluginOfferId(entry.entryId), kind: 'plugin-enable',
        title: `启用 ${entry.moduleName}`, summary: '仅恢复此条目的启用状态；先预览并确认。Host 与资源复检不等于浏览器 UI 已挂载。',
        ruleIds: [PLUGIN_UI_RULE_ID], prepareArgs: { kind: 'plugin-enable', target: entry.entryId }, inputs: [], restartRequired: false })
    }
  }

  const installerChannel = report?.facts?.installer?.channel
  const dshVersion = typeof installerChannel?.compat?.dshVersion === 'string' && installerChannel.compat.dshVersion.trim()
    ? installerChannel.compat.dshVersion.trim()
    : typeof report?.env?.dshVersion === 'string' && report.env.dshVersion.trim()
      ? report.env.dshVersion.trim()
      : undefined
  const quarantineMap = new Map()
  const addQuarantine = (entryId, moduleName, matchedRuleIds) => {
    if (!entryId || isProtectedEntry(entryId, moduleName)) return
    const prev = quarantineMap.get(entryId)
    if (!prev) {
      quarantineMap.set(entryId, new Set(matchedRuleIds))
    } else {
      for (const r of matchedRuleIds) prev.add(r)
    }
  }

  if (trusted && issues.has('DSH-INST-008') && dshVersion) {
    const unmet = Array.isArray(installerChannel?.compat?.unmet) ? installerChannel.compat.unmet : []
    const patchRows = Array.isArray(cfg.patchRows) ? cfg.patchRows : []
    const bundleEntryMap = cfg.bundleEntryIdsByPkg && typeof cfg.bundleEntryIdsByPkg === 'object' ? cfg.bundleEntryIdsByPkg : {}
    for (const rec of unmet.slice(0, 8)) {
      const name = typeof rec?.name === 'string' ? rec.name.trim() : ''
      const version = typeof rec?.version === 'string' ? rec.version.trim() : ''
      const key = typeof rec?.key === 'string' && rec.key.trim() ? rec.key.trim() : (name && version ? `${name}@${version}` : '')
      if (!key) continue
      actions.push({
        id: `offer-compat-exempt-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
        kind: 'compat-exempt',
        title: `授予精确版本豁免 ${key}`,
        summary: `在 profile/compatibility.json 中仅对 ${key} 放行当前 DSH ${dshVersion}；不改动插件文件，随时可备份回滚。`,
        ruleIds: ['DSH-INST-008'],
        prepareArgs: { kind: 'compat-exempt', target: key, dshVersion },
        inputs: [],
        restartRequired: true,
      })
      const rowMatch = patchRows.find((row) => row?.name === name && row?.disabled !== true && typeof row?.id === 'string' && row.id.trim())
      const bundleIds = Array.isArray(bundleEntryMap[name]) ? bundleEntryMap[name] : []
      const candidateId = rowMatch?.id?.trim() || bundleIds.find((id) => !isProtectedEntry(id, name))
      if (candidateId) addQuarantine(candidateId, name, ['DSH-INST-008'])
    }
  }

  if (trusted && issues.has('DSH-INST-004') && installerChannel?.workspacePolicy?.minimumReleaseAge) {
    const entries = (Array.isArray(installerChannel.workspacePolicy.uncovered) ? installerChannel.workspacePolicy.uncovered : [])
      .filter((item) => typeof item === 'string' && item.includes('@'))
      .slice(0, 20)
    if (entries.length > 0) {
      actions.push({
        id: 'offer-workspace-exclude',
        kind: 'workspace-exclude',
        title: `补全发布年龄白名单（${entries.length} 项）`,
        summary: '将未覆盖的精确版本依赖追加到 profile/pnpm-workspace.yaml 的 minimumReleaseAgeExclude；写前备份、可一键回滚。',
        ruleIds: ['DSH-INST-004'],
        prepareArgs: { kind: 'workspace-exclude', entries },
        inputs: [],
        restartRequired: false,
      })
    }
  }

  const si = report?.facts?.sessionIntegrity
  if (issues.has('DSH-LOG-004') && si?.available === true && ((si.corrupt?.length ?? 0) + (si.emptyToolCalls?.length ?? 0)) > 0) {
    actions.push({
      id: 'offer-session-archive',
      kind: 'session-archive',
      title: '隔离归档损坏会话文件',
      summary: '跳过近 10 分钟活跃写入的会话，将其余已确认损坏的文件移入 doctor/quarantined-sessions/；不永久删除，可在修复记录中一键还原。',
      ruleIds: ['DSH-LOG-004'],
      prepareArgs: { kind: 'session-archive' },
      inputs: [],
      restartRequired: false,
    })
  }

  const qRules = QUARANTINE_RULES.filter((id) => issues.has(id))
  if (trusted && qRules.length && Array.isArray(cfg.quarantineCandidates)) {
    for (const item of cfg.quarantineCandidates) {
      const entryId = typeof item?.entryId === 'string' ? item.entryId.trim() : ''
      const moduleName = typeof item?.moduleName === 'string' ? item.moduleName.trim() : entryId
      const matchedRules = Array.isArray(item.ruleIds) ? item.ruleIds.filter((r) => qRules.includes(r)) : qRules
      addQuarantine(entryId, moduleName, matchedRules.length ? matchedRules : qRules)
    }
  }
  if (trusted) {
    for (const [entryId, ruleSet] of quarantineMap) {
      const id = `offer-quarantine-${createHash('sha256').update(entryId).digest('hex').slice(0, 16)}`
      actions.push({
        id,
        kind: 'plugin-quarantine',
        title: `隔离禁用异常插件 ${entryId}`,
        summary: '仅在 cordis.patch.yml 写入 disabled: true，不卸载或删除包文件；可随时备份恢复。',
        ruleIds: sortRules(ruleSet),
        prepareArgs: { kind: 'plugin-quarantine', target: entryId },
        inputs: [],
        restartRequired: true,
      })
    }
  }
  return actions
}

export default { buildRepairActions }
