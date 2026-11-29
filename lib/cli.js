#!/usr/bin/env node
/**
 * DSH Doctor — 零依赖离线 CLI 入口（支持在宿主无法启动时独立运行）。
 *
 * 子命令：
 *   scan (默认)     体检运行环境（支持 --envelope 输出 dsh-doctor/v1 社区标准信封）
 *   boot            离线启动预检（--import-probe 可选隔离动态导入）
 *   checkpoint      创建 / 列出 / 对比配置健康快照
 *   rollback        从快照恢复（默认预览，加 --yes 才写盘）
 *   quarantine      在 cordis.patch.yml 隔离插件（默认预览，加 --yes 才写盘）
 *   unquarantine    解除插件隔离（默认预览，加 --yes 才写盘）
 */
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runDoctor } from './checks.js'
import { renderCompact, renderDiscussionReport, renderJson, renderMarkdown } from './render.js'
import { redactReport } from './redact.js'
import { SYMPTOM_IDS, renderTriageText, triageReport } from './triage.js'
import { listMutedRules, muteRule, saveBaseline, unmuteRule } from './governance.js'
import { createCheckpoint, inspectCheckpoint, listCheckpoints, restoreCheckpoint } from './checkpoint.js'
import { prepareQuarantinePlan, runBootCheck } from './boot-check.js'
import { executePlan } from './repair-exec.js'

function readVersion() {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url)
    return JSON.parse(readFileSync(pkgUrl, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? '')
    if (!token.startsWith('--') && !(token.startsWith('-') && token.length === 2)) {
      positionals.push(token)
      continue
    }
    if (token === '-h' || token === '--help') { flags.help = true; continue }
    if (token === '-V' || token === '--version') { flags.version = true; continue }
    if (token === '--yes' || token === '-y') { flags.yes = true; continue }
    if (token === '--json') { flags.json = true; continue }
    if (token === '--envelope') { flags.envelope = true; continue }
    if (token === '--online') { flags.online = true; continue }
    if (token === '--import-probe') { flags.importProbe = true; continue }
    const eq = token.indexOf('=')
    if (eq > 2) {
      flags[token.slice(2, eq)] = token.slice(eq + 1)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !String(next).startsWith('-')) {
      flags[key] = String(next)
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { positionals, flags }
}

function resolveScope(flags, env = process.env, cwd = process.cwd()) {
  const home = typeof flags.home === 'string' && flags.home ? resolve(flags.home)
    : env.DSH_HOME ? resolve(env.DSH_HOME)
      : join(homedir(), '.dsh')
  const profileDir = typeof flags['profile-dir'] === 'string' && flags['profile-dir'] ? resolve(flags['profile-dir'])
    : env.DSH_PROFILE_DIR ? resolve(env.DSH_PROFILE_DIR)
      : typeof flags.profile === 'string' && flags.profile ? join(home, 'profiles', flags.profile)
        : env.DSH_PROFILE ? join(home, 'profiles', env.DSH_PROFILE)
          : undefined
  const profile = typeof flags.profile === 'string' && flags.profile ? flags.profile
    : env.DSH_PROFILE || (profileDir ? basename(profileDir) : undefined)
  const dshRoot = typeof flags['dsh-root'] === 'string' && flags['dsh-root'] ? resolve(flags['dsh-root']) : undefined
  return { home, profile, profileDir, dshRoot, cwd, env }
}

/** 构造社区 dsh-doctor/v1 信封（pass / warn / fail / skip + 0/1/2 退出码）。 */
export function toDoctorV1Envelope(report) {
  const checks = (report?.results ?? []).map((r) => {
    let status = 'skip'
    if (r.status === 'pass') status = 'pass'
    else if (r.status === 'issue') status = r.severity === 'error' ? 'fail' : 'warn'
    return { name: String(r.id), status, detail: String(r.summary ?? '') }
  })
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 }
  for (const item of checks) summary[item.status] += 1
  const exitCode = summary.fail > 0 ? 2 : summary.warn > 0 ? 1 : 0
  return {
    schema: 'dsh-doctor/v1',
    generatedAt: report?.generatedAt ?? new Date().toISOString(),
    profile: report?.env?.profile ?? null,
    exitCode,
    summary,
    ok: exitCode === 0,
    checks,
  }
}

function helpText() {
  return [
    'DSH Doctor 离线命令行工具',
    '',
    '用法:',
    '  dsh-doctor [scan] [--profile <name>] [--format compact|markdown|json|discussion] [--envelope] [--online]',
    '  dsh-doctor boot [--profile <name>] [--import-probe] [--host <ver>] [--json]',
    '  dsh-doctor triage [<symptom>] [--profile <name>] [--json]',
    '  dsh-doctor discussion [--profile <name>] [--online]',
    '  dsh-doctor baseline [--note <text>] [--profile <name>] [--json]',
    '  dsh-doctor diff [--profile <name>] [--json]',
    '  dsh-doctor verify [--profile <name>] [--json]',
    '  dsh-doctor mute <ruleId> --reason <text> [--profile <name>] [--json]',
    '  dsh-doctor unmute <ruleId> [--profile <name>] [--json]',
    '  dsh-doctor muted [--profile <name>] [--json]',
    '  dsh-doctor checkpoint [create|list|diff <id>] [--profile <name>] [--note <text>] [--json]',
    '  dsh-doctor rollback <checkpointId> [--profile <name>] [--yes] [--json]',
    '  dsh-doctor quarantine <entryId> [--profile <name>] [--yes] [--json]',
    '  dsh-doctor unquarantine <entryId> [--profile <name>] [--yes] [--json]',
    '',
    '通用选项:',
    '  --home <dir>         指定 DSH_HOME',
    '  --profile <name>     指定 profile（如 web / desktop）',
    '  --profile-dir <dir>  显式指定 profile 目录',
    '  --dsh-root <dir>     显式指定 DSH 安装根目录',
    '  --yes                确认执行写盘动作（默认只读预览）',
    '  --json               输出 JSON',
    '  -V, --version        显示版本号',
    '  -h, --help           显示此帮助',
  ].join('\n')
}

export async function runCli(argv = [], io = {}) {
  const stdout = io.stdout ?? ((msg) => process.stdout.write(`${msg}\n`))
  const stderr = io.stderr ?? ((msg) => process.stderr.write(`${msg}\n`))
  const env = io.env ?? process.env
  const cwd = io.cwd ?? process.cwd()

  const { positionals, flags } = parseArgs(argv)
  if (flags.help) { stdout(helpText()); return 0 }
  if (flags.version) { stdout(readVersion()); return 0 }

  const cmd = positionals[0] ?? 'scan'
  const scope = resolveScope(flags, env, cwd)

  try {
    if (cmd === 'scan') {
      const report = await runDoctor({
        ...scope,
        connectivity: flags.online === true,
      })
      if (flags.envelope) {
        const envelope = toDoctorV1Envelope(report)
        stdout(JSON.stringify(envelope, null, 2))
        return envelope.exitCode
      }
      const format = flags.json ? 'json' : (flags.format ?? 'compact')
      if (format === 'json') stdout(renderJson(report))
      else if (format === 'discussion') stdout(renderDiscussionReport(redactReport(report, { home: scope.home }).report))
      else if (format === 'markdown') stdout(renderMarkdown(report))
      else stdout(renderCompact(report))
      return report.summary.fail > 0 ? 1 : 0
    }

    if (cmd === 'discussion') {
      const report = await runDoctor({ ...scope, connectivity: flags.online === true })
      stdout(renderDiscussionReport(redactReport(report, { home: scope.home }).report))
      return 0
    }

    if (cmd === 'triage') {
      const symptom = positionals[1]
      if (!symptom) {
        stdout(flags.json ? JSON.stringify({ symptoms: SYMPTOM_IDS }) : `可用症状：${SYMPTOM_IDS.join(' / ')}`)
        return 0
      }
      const report = await runDoctor({ ...scope, connectivity: flags.online === true })
      const res = triageReport(report, symptom)
      if (!res) { stderr(`未知症状：${symptom}（可用：${SYMPTOM_IDS.join(' / ')}）`); return 2 }
      stdout(flags.json ? JSON.stringify(res, null, 2) : renderTriageText(res))
      return res.matchedIssues.some((i) => i.severity === 'error') ? 1 : 0
    }

    if (cmd === 'baseline') {
      const report = await runDoctor({ ...scope, connectivity: flags.online === true })
      const note = typeof flags.note === 'string' ? flags.note : positionals.slice(1).join(' ')
      const res = await saveBaseline(report, { ...scope, note })
      stdout(flags.json ? JSON.stringify(res, null, 2) : res.ok ? `已保存基线（score=${res.baseline.score ?? 'na'}）` : res.reason)
      return res.ok ? 0 : 1
    }

    if (cmd === 'diff') {
      const report = await runDoctor({ ...scope, connectivity: flags.online === true })
      const diff = report.governance?.diff ?? { available: false, reason: '尚无基线' }
      if (flags.json) stdout(JSON.stringify(diff, null, 2))
      else if (!diff.available) stdout(diff.reason)
      else stdout(`基线对比：新增 ${diff.newlyAdded.length} · 真修好 ${diff.trulyFixed.length} · 已静音 ${diff.mutedNotFixed.length} · 仍未解决 ${diff.stillOpen.length}`)
      return 0
    }

    if (cmd === 'verify') {
      const report = await runDoctor({ ...scope, connectivity: flags.online === true })
      const ver = report.governance?.repairVerification ?? []
      if (flags.json) stdout(JSON.stringify(ver, null, 2))
      else stdout(ver.length ? ver.map((v) => `${v.recordId} (${v.title}): ${v.verdict}`).join('\n') : '暂无可验回的修复记录。')
      return 0
    }

    if (cmd === 'mute') {
      const ruleId = positionals[1]
      const reason = typeof flags.reason === 'string' ? flags.reason : positionals.slice(2).join(' ')
      const res = await muteRule({ ...scope, ruleId, reason })
      stdout(flags.json ? JSON.stringify(res, null, 2) : res.ok ? `已静音 ${res.entry.ruleId}` : res.reason)
      return res.ok ? 0 : 2
    }

    if (cmd === 'unmute') {
      const res = await unmuteRule({ ...scope, ruleId: positionals[1] })
      stdout(flags.json ? JSON.stringify(res, null, 2) : res.ok ? `已取消静音（移除 ${res.removed} 条）` : res.reason)
      return res.ok ? 0 : 2
    }

    if (cmd === 'muted') {
      const list = await listMutedRules(scope)
      stdout(flags.json ? JSON.stringify(list, null, 2) : list.length ? list.map((m) => `${m.ruleId} (${m.profile}): ${m.reason}`).join('\n') : '暂无已静音规则。')
      return 0
    }

    if (cmd === 'boot') {
      const res = runBootCheck({
        ...scope,
        importProbe: flags.importProbe === true,
        hostVersion: typeof flags.host === 'string' ? flags.host : undefined,
      })
      if (flags.json) {
        stdout(JSON.stringify(res, null, 2))
      } else {
        const lines = [
          `Boot 预检 (${res.mode}) · profile=${res.profile} · ${res.ok ? 'PASS' : 'FAIL'}`,
          ...res.findings.map((f) => `[${f.severity.toUpperCase()}] ${f.code}: ${f.summary}`),
          ...res.limitations.map((l) => `说明：${l}`),
        ]
        stdout(lines.join('\n'))
      }
      return res.ok ? 0 : 1
    }

    if (cmd === 'checkpoint') {
      const sub = positionals[1] ?? 'list'
      if (sub === 'create') {
        const res = await createCheckpoint({ ...scope, note: typeof flags.note === 'string' ? flags.note : '' })
        stdout(flags.json ? JSON.stringify(res, null, 2) : `已创建快照 ${res.id}（${res.fileCount} 个配置文件）`)
        return 0
      }
      if (sub === 'list') {
        const list = await listCheckpoints(scope)
        stdout(flags.json ? JSON.stringify(list, null, 2) : list.length ? list.map((c) => `${c.id} · ${c.profile} · ${c.fileCount} 文件 · ${c.createdAt}${c.note ? ` · ${c.note}` : ''}`).join('\n') : '暂无快照。')
        return 0
      }
      if (sub === 'diff') {
        const id = positionals[2]
        if (!id) { stderr('用法：dsh-doctor checkpoint diff <checkpointId>'); return 2 }
        const diff = await inspectCheckpoint(id, scope)
        stdout(flags.json ? JSON.stringify(diff, null, 2) : diff.ok ? diff.diffs.map((d) => `${d.scope}/${d.name}: ${d.status}`).join('\n') : diff.reason)
        return diff.ok ? 0 : 1
      }
      stderr(`未知 checkpoint 子命令：${sub}`)
      return 2
    }

    if (cmd === 'rollback') {
      const id = positionals[1]
      if (!id) { stderr('用法：dsh-doctor rollback <checkpointId> [--yes]'); return 2 }
      if (!flags.yes) {
        const diff = await inspectCheckpoint(id, scope)
        if (flags.json) {
          stdout(JSON.stringify({ preview: true, ...diff }, null, 2))
        } else if (!diff.ok) {
          stderr(`快照校验未通过：${diff.reason}`)
        } else {
          stdout([
            `预览回滚快照 ${id}（尚未写盘）：`,
            ...diff.diffs.map((d) => `· ${d.scope}/${d.name} → ${d.status}`),
            `确认执行请加 --yes：dsh-doctor rollback ${id} --yes`,
          ].join('\n'))
        }
        return diff.ok ? 0 : 1
      }
      const res = await restoreCheckpoint(id, { ...scope, confirm: id })
      stdout(flags.json ? JSON.stringify(res, null, 2) : res.ok ? `已回滚到 ${id}（已先保存回滚前快照 ${res.preRollbackId}）` : `回滚失败：${res.reason}`)
      return res.ok ? 0 : 1
    }

    if (cmd === 'quarantine' || cmd === 'unquarantine') {
      const entryId = positionals[1]
      if (!entryId) { stderr(`用法：dsh-doctor ${cmd} <entryId> [--yes]`); return 2 }
      const disabled = cmd === 'quarantine'
      const effectiveScope = { ...scope, profileDir: scope.profileDir ?? join(scope.home, 'profiles', scope.profile ?? 'web') }
      const plan = await prepareQuarantinePlan({ ...effectiveScope, target: entryId, disabled })
      if (!flags.yes) {
        if (flags.json) {
          stdout(JSON.stringify({ preview: true, planId: plan.id, title: plan.title, changes: plan.changes.map((c) => ({ operation: c.operation, path: c.path })) }, null, 2))
        } else {
          stdout([
            `预览：${plan.title}（尚未写盘）`,
            plan.changes.length ? `· [${plan.changes[0].operation}] ${plan.changes[0].path}` : '· 无需改动（当前已处于目标状态）',
            plan.changes.length ? `确认执行请加 --yes：dsh-doctor ${cmd} ${entryId} --yes` : '',
          ].filter(Boolean).join('\n'))
        }
        return 0
      }
      if (!plan.changes.length) {
        stdout(flags.json ? JSON.stringify({ status: 'noop', planId: plan.id }, null, 2) : `无需改动：${entryId} 已处于目标状态。`)
        return 0
      }
      const record = await executePlan(plan, { home: effectiveScope.home, confirmToken: plan.id })
      stdout(flags.json ? JSON.stringify(record, null, 2) : `执行 ${record.recordId}：${record.status}（备份目录：${record.backup?.dir ?? '无'}）`)
      return record.status === 'applied' || record.status === 'noop' ? 0 : 1
    }

    stderr(`未知命令：${cmd}\n${helpText()}`)
    return 2
  } catch (error) {
    stderr(`执行失败：${String(error?.message ?? error)}`)
    return 1
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  }
}

if (isMainEntry()) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code })
}

export default { runCli, toDoctorV1Envelope }
