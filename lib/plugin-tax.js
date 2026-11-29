/**
 * DSH Doctor — 轻量「插件税」只读观测（借鉴 dsh-plugin-profiler）。
 *
 * 仅从当前活跃宿主会话的 tools.schemas() 与 events._hooks 读取元数据：
 *   - 统计每次请求注入的工具定义总数与估算 token（约 4 字符/token）
 *   - 列出最重的 Top 5 工具定义（仅工具名 + 估算大小，不保存 schema 正文）
 *   - 统计热路径事件上挂了多少监听器（仅扇出数量，不包裹回调、不修改行为）
 * 离线或能力缺失时诚实降级为 available: false，绝不抛错、绝不写文件。
 */

export const HOT_EVENTS = Object.freeze([
  'agent/pre-step',
  'agent/request',
  'llm/stream',
  'tools/pre-execute',
  'tools/result',
])

const MAX_TOOLS = 256
const MAX_TOP_TOOLS = 5
const TOOL_NAME_RE = /^[A-Za-z0-9_.:/-]{1,120}$/

const LIMITATIONS = Object.freeze([
  'token 按约 4 字符/token 估算，仅作相对上下文权重参考，不代表精确计费口径。',
  '宿主未暴露逐插件回调耗时与工具注册归属 fiber，监听器扇出只反映挂载数量而非毫秒耗时。',
])

function safeSchemaChars(entry) {
  if (!entry || typeof entry !== 'object') return 0
  try {
    const slim = {
      name: typeof entry.name === 'string' ? entry.name : '',
      description: typeof entry.description === 'string' ? entry.description : '',
      parameters: entry.parameters ?? entry.inputSchema ?? null,
    }
    return JSON.stringify(slim).length
  } catch {
    return String(entry.name ?? '').length + String(entry.description ?? '').length
  }
}

function collectToolTax(tools) {
  if (!tools) return { ok: false }
  let raw
  if (typeof tools.schemas === 'function') {
    try {
      raw = tools.schemas()
    } catch {
      raw = undefined
    }
  }
  if (raw === undefined && typeof tools.definitions === 'function') {
    try {
      raw = tools.definitions()
    } catch {
      raw = undefined
    }
  }
  if (raw === undefined) return { ok: false }
  let list = []
  if (Array.isArray(raw)) {
    list = raw
  } else if (raw instanceof Set) {
    list = Array.from(raw)
  } else if (raw instanceof Map) {
    list = Array.from(raw.entries()).map(([name, val]) => (val && typeof val === 'object' ? { name, ...val } : { name }))
  } else if (raw && typeof raw === 'object') {
    list = Object.entries(raw).map(([name, val]) => (val && typeof val === 'object' ? { name, ...val } : { name }))
  } else {
    return { ok: false }
  }

  const rows = []
  let totalSchemaChars = 0
  for (const item of list.slice(0, MAX_TOOLS)) {
    const rawName = typeof item?.name === 'string' ? item.name.trim() : ''
    const name = TOOL_NAME_RE.test(rawName) ? rawName : '(unnamed)'
    const chars = safeSchemaChars(item)
    totalSchemaChars += chars
    rows.push({ name, chars, estimatedTokens: Math.ceil(chars / 4) })
  }
  rows.sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name))
  return {
    ok: true,
    toolCount: Math.min(list.length, MAX_TOOLS),
    truncated: list.length > MAX_TOOLS,
    totalSchemaChars,
    estimatedTokens: Math.ceil(totalSchemaChars / 4),
    heaviestTools: rows.slice(0, MAX_TOP_TOOLS),
  }
}

function listenerCountOf(bucket) {
  if (!bucket) return 0
  if (Array.isArray(bucket)) return bucket.length
  if (bucket instanceof Set) return bucket.size
  if (typeof bucket.size === 'number') return Math.max(0, Math.floor(bucket.size))
  if (typeof bucket.length === 'number') return Math.max(0, Math.floor(bucket.length))
  return 0
}

function collectListenerFanout(events) {
  const hooks = events?._hooks
  if (!hooks || typeof hooks !== 'object') {
    return { ok: false, hotListeners: [], totalHotListeners: null }
  }
  const hotListeners = []
  let total = 0
  try {
    for (const event of HOT_EVENTS) {
      const bucket = hooks instanceof Map ? hooks.get(event) : Object.hasOwn(hooks, event) ? hooks[event] : undefined
      const count = listenerCountOf(bucket)
      total += count
      hotListeners.push({ event, count })
    }
    return { ok: true, hotListeners, totalHotListeners: total }
  } catch {
    return { ok: false, hotListeners: [], totalHotListeners: null }
  }
}

/** 采集当前宿主会话的工具定义上下文税与热路径监听器扇出。 */
export function collectPluginTax({ tools, events } = {}) {
  const toolTax = collectToolTax(tools)
  const fanout = collectListenerFanout(events)

  if (!toolTax.ok && !fanout.ok) {
    return {
      available: false,
      reason: '当前不在活跃宿主会话或宿主未暴露 tools.schemas / events._hooks；离线模式不估计插件税。',
      toolCount: null,
      totalSchemaChars: null,
      estimatedTokens: null,
      heaviestTools: [],
      hotListeners: [],
      totalHotListeners: null,
      limitations: [...LIMITATIONS],
    }
  }

  return {
    available: true,
    toolCount: toolTax.ok ? toolTax.toolCount : null,
    truncated: toolTax.ok ? toolTax.truncated : false,
    totalSchemaChars: toolTax.ok ? toolTax.totalSchemaChars : null,
    estimatedTokens: toolTax.ok ? toolTax.estimatedTokens : null,
    heaviestTools: toolTax.ok ? toolTax.heaviestTools : [],
    hotListeners: fanout.ok ? fanout.hotListeners : [],
    totalHotListeners: fanout.ok ? fanout.totalHotListeners : null,
    limitations: [...LIMITATIONS],
  }
}

export default { HOT_EVENTS, collectPluginTax }
