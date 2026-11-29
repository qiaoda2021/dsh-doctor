/**
 * Owner-only governance & checkpoint panel transport.
 *
 * Exposes `/api/dsh-doctor/governance` over Connection's authenticated browser-owner
 * fence for safe interactive UI actions (saving baseline, muting/unmuting rules with
 * explicit reason, and creating/listing/inspecting configuration checkpoints).
 */

import { saveBaseline, muteRule, unmuteRule } from './governance.js'
import { createCheckpoint, listCheckpoints, inspectCheckpoint } from './checkpoint.js'

export const GOVERNANCE_PANEL_PATH = '/api/dsh-doctor/governance'

const MAX_BODY_BYTES = 16 * 1024
const ACTIONS = Object.freeze([
  'baseline-save',
  'mute',
  'unmute',
  'checkpoint-create',
  'checkpoint-inspect',
  'checkpoint-list',
])

const FIELDS = Object.freeze({
  'baseline-save': Object.freeze(['note']),
  mute: Object.freeze(['ruleId', 'reason']),
  unmute: Object.freeze(['ruleId']),
  'checkpoint-create': Object.freeze(['note']),
  'checkpoint-inspect': Object.freeze(['checkpointId']),
  'checkpoint-list': Object.freeze([]),
})

const ERROR = Object.freeze({
  method: '只接受 POST 请求。',
  aborted: '请求已取消。',
  unauthenticated: '请求未通过浏览器认证。',
  notOwner: '只有本机浏览器所有者可以操作治理面板。',
  notUi: '缺少治理面板请求头。',
  notJson: '请求体必须是 application/json。',
  tooLarge: '请求体超过 16KiB 上限。',
  badBody: '请求体读取失败。',
  badJson: '请求体不是合法 JSON 对象。',
  unknownAction: '未知的治理面板动作。',
  extraField: '请求包含未支持的字段。',
  badRuleId: '规则编号格式无效。',
  badReason: '静音原因须为 2-200 字的非空说明。',
  badCheckpointId: '快照编号格式无效。',
  noReport: '暂无有效体检报告，无法执行基线保存。',
  failed: '治理操作失败，请稍后重试。',
})

const RESPONSE_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
})

const headerOf = (headers, name) => {
  if (typeof headers?.get === 'function') return headers.get(name) ?? undefined
  if (headers && typeof headers === 'object') {
    const value = headers[name] ?? headers[name.toLowerCase()]
    return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

const trimText = (value, max) => (typeof value === 'string' ? value.replace(/\u0000/g, '').trim().slice(0, max) : undefined)

function publicCheckpointSummary(item) {
  if (!item || typeof item !== 'object') return undefined
  return {
    id: String(item.id ?? ''),
    profile: String(item.profile ?? ''),
    createdAt: item.createdAt ?? null,
    note: typeof item.note === 'string' ? item.note : '',
    fileCount: Number.isInteger(item.fileCount) ? item.fileCount : 0,
  }
}

export function registerGovernancePanel(connection, options = {}) {
  const { getReport, getRuntime, onChanged } = options ?? {}

  if (typeof connection?.fetch?.register !== 'function') return undefined
  if (typeof connection.admit !== 'function' || !connection.browserPeer) return undefined
  if (typeof getRuntime !== 'function') throw new TypeError('治理面板需要 getRuntime')

  const reply = (status, body) => Response.json(body, { status, headers: RESPONSE_HEADERS })

  async function readBody(request) {
    const raw = await request.text()
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return { tooLarge: true }
    if (!raw.trim()) return { error: ERROR.badJson }
    try {
      return { body: JSON.parse(raw) }
    } catch {
      return { error: ERROR.badJson }
    }
  }

  async function refreshPanel() {
    if (typeof onChanged !== 'function') return false
    try {
      await onChanged()
      return true
    } catch {
      return false
    }
  }

  async function handle(request) {
    if (request?.method !== 'POST') return reply(405, { ok: false, error: ERROR.method })
    if (request.signal?.aborted) return reply(499, { ok: false, error: ERROR.aborted })

    const headers = request.headers
    let admission
    try {
      admission = connection.admit({ headers })
    } catch {
      return reply(401, { ok: false, error: ERROR.unauthenticated })
    }
    if (!admission || admission.rejection) {
      return reply(admission?.rejection === 403 ? 403 : 401, { ok: false, error: ERROR.unauthenticated })
    }
    const owner = connection.browserPeer?.id
    if (typeof owner !== 'string' || !owner || admission.peer?.id !== owner) {
      return reply(403, { ok: false, error: ERROR.notOwner })
    }
    if (String(headerOf(headers, 'x-dsh-doctor-ui') ?? '') !== '1') return reply(403, { ok: false, error: ERROR.notUi })
    if (!/^application\/json\b/i.test(String(headerOf(headers, 'content-type') ?? ''))) {
      return reply(415, { ok: false, error: ERROR.notJson })
    }
    const declared = Number(headerOf(headers, 'content-length'))
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reply(413, { ok: false, error: ERROR.tooLarge })

    let parsed
    try {
      parsed = await readBody(request)
    } catch {
      return reply(400, { ok: false, error: ERROR.badBody })
    }
    if (parsed.tooLarge) return reply(413, { ok: false, error: ERROR.tooLarge })
    if (parsed.error) return reply(400, { ok: false, error: parsed.error })

    const body = parsed.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply(400, { ok: false, error: ERROR.badJson })
    }

    const action = typeof body.action === 'string' ? body.action : ''
    if (!ACTIONS.includes(action)) {
      return reply(400, { ok: false, error: ERROR.unknownAction })
    }
    const allowedFields = FIELDS[action]
    for (const key of Object.keys(body)) {
      if (key !== 'action' && !allowedFields.includes(key)) {
        return reply(400, { ok: false, error: ERROR.extraField })
      }
    }

    const rt = await getRuntime()
    const scope = {
      home: rt?.home,
      profile: rt?.profile,
      profileDir: rt?.profileDir,
    }

    try {
      if (action === 'baseline-save') {
        const report = typeof getReport === 'function' ? await getReport() : undefined
        if (!report || !Array.isArray(report.results)) {
          return reply(200, { action, ok: false, status: 'refused', error: ERROR.noReport })
        }
        const note = trimText(body.note, 200) ?? ''
        const res = await saveBaseline(report, { home: scope.home, profile: scope.profile, note })
        if (!res.ok) {
          return reply(200, { action, ok: false, status: res.status ?? 'refused', error: res.reason ?? ERROR.failed })
        }
        await refreshPanel()
        return reply(200, {
          action,
          ok: true,
          status: res.status,
          baseline: {
            savedAt: res.baseline?.savedAt ?? null,
            score: res.baseline?.score ?? null,
            note: res.baseline?.note ?? '',
            ruleCount: Array.isArray(res.baseline?.rules) ? res.baseline.rules.length : 0,
          },
        })
      }

      if (action === 'mute') {
        const ruleId = trimText(body.ruleId, 32)
        if (!ruleId || !/^DSH-[A-Z]+-\d{3}$/i.test(ruleId)) {
          return reply(400, { action, ok: false, error: ERROR.badRuleId })
        }
        const reason = trimText(body.reason, 220) ?? ''
        if (reason.length < 2 || reason.length > 200) {
          return reply(400, { action, ok: false, error: ERROR.badReason })
        }
        const res = await muteRule({ home: scope.home, profile: scope.profile, ruleId, reason })
        if (res.ok) await refreshPanel()
        return reply(200, {
          action,
          ok: res.ok === true,
          status: res.status,
          entry: res.entry,
          error: res.ok ? undefined : res.reason ?? ERROR.failed,
        })
      }

      if (action === 'unmute') {
        const ruleId = trimText(body.ruleId, 32)
        if (!ruleId || !/^DSH-[A-Z]+-\d{3}$/i.test(ruleId)) {
          return reply(400, { action, ok: false, error: ERROR.badRuleId })
        }
        const res = await unmuteRule({ home: scope.home, profile: scope.profile, ruleId })
        if (res.ok && res.removed > 0) await refreshPanel()
        return reply(200, {
          action,
          ok: res.ok === true,
          status: res.status,
          removed: res.removed ?? 0,
          error: res.ok ? undefined : res.reason ?? ERROR.failed,
        })
      }

      if (action === 'checkpoint-create') {
        const note = trimText(body.note, 200) ?? ''
        const created = await createCheckpoint({ ...scope, note })
        await refreshPanel()
        return reply(200, {
          action,
          ok: true,
          checkpoint: publicCheckpointSummary(created),
        })
      }

      if (action === 'checkpoint-list') {
        const list = await listCheckpoints({ home: scope.home, profile: scope.profile })
        return reply(200, {
          action,
          ok: true,
          checkpoints: list.map(publicCheckpointSummary).filter(Boolean),
        })
      }

      // checkpoint-inspect
      const checkpointId = trimText(body.checkpointId, 100)
      if (!checkpointId || !/^ckpt-[A-Za-z0-9._-]{4,80}$/.test(checkpointId)) {
        return reply(400, { action, ok: false, error: ERROR.badCheckpointId })
      }
      const inspected = await inspectCheckpoint(checkpointId, scope)
      if (!inspected.ok) {
        return reply(200, {
          action,
          ok: false,
          status: inspected.status ?? 'refused',
          checkpointId,
          error: inspected.reason ?? ERROR.failed,
        })
      }
      return reply(200, {
        action,
        ok: true,
        status: inspected.status ?? 'ready',
        checkpointId: inspected.id ?? checkpointId,
        integrityOk: inspected.ok === true,
        diffs: (Array.isArray(inspected.diffs) ? inspected.diffs : []).map((d) => ({
          scope: String(d.scope ?? ''),
          name: String(d.name ?? ''),
          status: String(d.status ?? ''),
        })),
      })
    } catch {
      return reply(200, { action, ok: false, status: 'failed', error: ERROR.failed })
    }
  }

  return connection.fetch.register({
    path: GOVERNANCE_PANEL_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: handle,
  })
}

export default { GOVERNANCE_PANEL_PATH, registerGovernancePanel }
