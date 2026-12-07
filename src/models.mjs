// 模型目录：静态兜底 + 上游 live 目录（/duckchat/v1/models）。
import {
  CHARS_PER_TOKEN,
  FREE_MODELS,
  MAX_MESSAGE_CHARS,
  OUTPUT_TOKENS,
  PAID_MODELS,
  TAG_FREE,
  TAG_PAID,
  TAG_SEARCH,
  TAG_VISION,
} from "./context.mjs"

let catalogue = null // { at, models }

function normalizeEfforts(list) {
  return (Array.isArray(list) ? list : []).map(String).filter(Boolean)
}

function definitionOf(id) {
  return (
    FREE_MODELS.find((m) => m.id === id) ??
    PAID_MODELS.find((m) => m.id === id) ?? { id, name: id, tier: "free", vision: false, efforts: [], webSearch: false }
  )
}

export function magpieModel(def) {
  const tags = [def.tier === "free" ? TAG_FREE : TAG_PAID]
  if (def.vision) tags.push(TAG_VISION)
  if (def.webSearch) tags.push(TAG_SEARCH)
  return {
    id: def.id,
    name: def.name || def.id,
    limit: { context: Math.floor(MAX_MESSAGE_CHARS / CHARS_PER_TOKEN), output: OUTPUT_TOKENS },
    reasoning: def.efforts.length > 0,
    tool_call: false,
    attachment: false, // 附件与图片上传通道不转发，避免客户端以为发得出去
    ...(def.tier === "free" ? { free: true } : {}),
    tag: tags.join(" · "),
  }
}

export function staticTable({ paidIds = [] } = {}) {
  const allowed = new Set(paidIds)
  const table = {}
  for (const def of FREE_MODELS) table[def.id] = magpieModel(def)
  for (const def of PAID_MODELS) if (allowed.has(def.id)) table[def.id] = magpieModel(def)
  return table
}

// 把上游目录折成内部定义；上游的 accessTier 含 "free" 即匿名可用。
export function adoptCatalogue(payload, { now = Date.now() } = {}) {
  const list = Array.isArray(payload?.models) ? payload.models : []
  const models = []
  for (const entry of list) {
    const id = String(entry?.id ?? "").trim()
    if (!id) continue
    const tiers = Array.isArray(entry.accessTier) ? entry.accessTier.map(String) : []
    const free = tiers.includes("free")
    const fallback = definitionOf(id)
    const efforts = normalizeEfforts(entry.supportedReasoningEffort ?? fallback.efforts)
    models.push({
      id,
      name: String(entry.name ?? fallback.name ?? id),
      tier: free ? "free" : String(entry.tier ?? "") || (PAID_MODELS.find((m) => m.id === id)?.tier ?? "plus"),
      vision: entry.supportsImageUpload === true,
      webSearch: Array.isArray(entry.supportedTools) && entry.supportedTools.includes("WebSearch"),
      efforts: efforts.length > 0 ? efforts : fallback.efforts,
    })
  }
  if (models.length === 0) return false
  catalogue = { at: now, models }
  return true
}

export function catalogueStale(now = Date.now()) {
  return !catalogue || now - catalogue.at >= 600_000
}

export function catalogueAge(now = Date.now()) {
  return catalogue ? now - catalogue.at : -1
}

export function paidIdsFor(entitlements) {
  const tiers = new Set((entitlements ?? []).map((t) => String(t).toLowerCase()))
  return PAID_MODELS.filter((m) => tiers.has(m.tier) || tiers.has("pro")).map((m) => m.id)
}

export function modelTable({ paidIds = [] } = {}) {
  const allowed = new Set(paidIds)
  const table = {}
  const source = catalogue?.models?.length ? catalogue.models : null
  if (source) {
    for (const def of source) {
      if (def.tier !== "free" && !allowed.has(def.id)) continue
      table[def.id] = magpieModel(def)
    }
    if (allowed.size > 0) {
      for (const def of PAID_MODELS) if (allowed.has(def.id) && !table[def.id]) table[def.id] = magpieModel(def)
    }
    if (Object.keys(table).length > 0) return table
  }
  return staticTable({ paidIds })
}

export function definitionFor(id, { paidIds = [] } = {}) {
  const bare = String(id ?? "").trim().replace(/^(?:duckai|duck\.ai|duckduckgo)\//i, "")
  const source = catalogue?.models ?? []
  const live = source.find((m) => m.id === bare)
  if (live) {
    if (live.tier !== "free" && !paidIds.includes(live.id)) return null
    return live
  }
  const allowed = new Set(paidIds)
  return [...FREE_MODELS, ...PAID_MODELS.filter((m) => allowed.has(m.id))].find((m) => m.id === bare) ?? null
}

export function allModelIds({ paidIds = [] } = {}) {
  return Object.keys(modelTable({ paidIds }))
}

export function defaultEffort(def) {
  const efforts = def?.efforts ?? []
  if (efforts.length === 0) return ""
  if (efforts.includes("none")) return "none"
  return efforts[0]
}

export function clampEffort(def, requested) {
  const effort = String(requested ?? "").trim().toLowerCase()
  if (!effort) return defaultEffort(def)
  const efforts = def?.efforts ?? []
  if (efforts.includes(effort)) return effort
  return defaultEffort(def)
}

export function resetCatalogue() {
  catalogue = null
}
