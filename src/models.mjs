// 模型目录：静态兜底 + 上游 live 目录（/duckchat/v1/models）。
import {
  CHAT_BASE,
  CONTEXT_TOKENS,
  FREE_MODELS,
  IMAGE_MODEL_DEF,
  IMAGE_MODEL_ID,
  OUTPUT_TOKENS,
  PAID_MODELS,
  SDK,
  TAG_FREE,
  TAG_PAID,
  TAG_SEARCH,
} from "./context.mjs"

let catalogue = null // { at, models }
let catalogueFailureAt = 0 // 最近一次目录刷新失败的时间（失败 TTL 30s）

// 动态目录失败标记：宿主据此知道这是兜底而非真实目录（局部成功不标）。
export const FELL_BACK = Symbol.for("magpie.fellBack")

const INPUT_MODALITIES = { text: true, image: false, audio: false, video: false, pdf: false }
const TEXT_OUTPUT = { text: true, image: false, audio: false, video: false, pdf: false }
const IMAGE_OUTPUT = { text: false, image: true, audio: false, video: false, pdf: false }

function normalizeEfforts(list) {
  return (Array.isArray(list) ? list : []).map(String).filter(Boolean)
}

function definitionOf(id) {
  if (id === IMAGE_MODEL_ID) return IMAGE_MODEL_DEF
  return (
    FREE_MODELS.find((m) => m.id === id) ??
    PAID_MODELS.find((m) => m.id === id) ?? { id, name: id, tier: "free", vision: false, efforts: [], webSearch: false }
  )
}

// 统一模型形状：config 静态用 modalities/tool_call，provider.models 用 capabilities/toolcall，
// 两处都写全（五类布尔显式），避免「只写 {text:true} 回退 models.dev 投票」的静默失效。
// 看图/PDF：上游模型虽支持上传，但本通道未实现转发（inline base64 实测被上游 400 拒），
// 因此诚实声明 input.image/pdf=false、attachment=false，不虚假宣称能力。
export function magpieModel(def) {
  const isImage = def.image === true || def.id === IMAGE_MODEL_ID
  const efforts = isImage ? [] : (def.efforts ?? [])
  const reasoning = efforts.length > 0
  const input = { ...INPUT_MODALITIES }
  const output = isImage ? { ...IMAGE_OUTPUT } : { ...TEXT_OUTPUT }
  const tags = [def.tier === "free" ? TAG_FREE : TAG_PAID]
  if (def.webSearch) tags.push(TAG_SEARCH)
  const variants = {}
  for (const effort of efforts) variants[effort] = { reasoningEffort: effort }
  return {
    id: def.id,
    name: def.name || def.id,
    api: { id: def.id, url: CHAT_BASE, npm: SDK },
    status: "active",
    limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
    reasoning,
    tool_call: false,
    toolcall: false,
    attachment: false,
    modalities: {
      input: Object.keys(input).filter((k) => input[k]),
      output: Object.keys(output).filter((k) => output[k]),
    },
    capabilities: { reasoning, toolcall: false, attachment: false, input, output },
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(def.tier === "free" ? { free: true, rate: 0 } : {}),
    tag: tags.join(" · "),
  }
}

export function staticTable({ paidIds = [] } = {}) {
  const allowed = new Set(paidIds)
  const table = {}
  for (const def of FREE_MODELS) table[def.id] = magpieModel(def)
  for (const def of PAID_MODELS) if (allowed.has(def.id)) table[def.id] = magpieModel(def)
  table[IMAGE_MODEL_ID] = magpieModel(IMAGE_MODEL_DEF)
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
    const rawEfforts = entry.supportedReasoningEffort
    // 上游显式给空数组 = 该模型确实没有思考档；不能复活静态兜底（否则宿主显示无效档位，发送即 400）。
    const efforts = Array.isArray(rawEfforts) ? normalizeEfforts(rawEfforts) : fallback.efforts
    models.push({
      id,
      name: String(entry.name ?? fallback.name ?? id),
      tier: free ? "free" : String(entry.tier ?? "") || (PAID_MODELS.find((m) => m.id === id)?.tier ?? "plus"),
      vision: entry.supportsImageUpload === true,
      webSearch: Array.isArray(entry.supportedTools) && entry.supportedTools.includes("WebSearch"),
      efforts,
    })
  }
  if (models.length === 0) return false
  catalogue = { at: now, models }
  catalogueFailureAt = 0
  return true
}

export function markCatalogueFailure(now = Date.now()) {
  catalogueFailureAt = now
  return false
}

// 契约：成功缓存 10min，失败只退避 30s；失败退避期间直接用静态兜底，不再每次卡 6s。
export function catalogueStale(now = Date.now()) {
  if (catalogue) return now - catalogue.at >= 600_000
  if (catalogueFailureAt) return now - catalogueFailureAt >= 30_000
  return true
}

export function catalogueFallback(now = Date.now()) {
  return !catalogue || now - catalogue.at >= 600_000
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
    if (Object.keys(table).length > 0) {
      table[IMAGE_MODEL_ID] = magpieModel(IMAGE_MODEL_DEF)
      return table
    }
  }
  return staticTable({ paidIds })
}

export function definitionFor(id, { paidIds = [] } = {}) {
  const bare = String(id ?? "").trim().replace(/^(?:duckai|duck\.ai|duckduckgo)\//i, "")
  if (bare === IMAGE_MODEL_ID) return IMAGE_MODEL_DEF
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
  catalogueFailureAt = 0
}