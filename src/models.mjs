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
// 目录世代：dispose（resetCatalogue）时 +1。老实例在 dispose 前发起的 refreshCatalogue
// 在 dispose 之后才落地时，若仍 adoptCatalogue，会把「旧目录 + 新时间戳」写回模块级缓存，
// 新实例误判「目录还新鲜」而跳过首次刷新（与 upstream.mjs challengeGeneration 同型竞态）。
let catalogueGeneration = 0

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
    // 契约里 free 是布尔判据：修前只有免费模型带 `free: true, rate: 0`，付费档（tier: plus / pro）
    // 一个键都不带 → 宿主拿到的 `model.free` 是 undefined 而不是 false，「是否免费」的分支全走默认路。
    // rate / cost 故意不给：duck.ai 付费档是订阅制，没有可信的每 token 单价，编数字比省略更糟。
    free: def.tier === "free",
    ...(def.tier === "free" ? { rate: 0 } : {}),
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
// 同 id 重复出现时统一「后写覆盖」：修前 modelTable（对象赋值，后者胜）与
// definitionFor（find，前者胜）会给出两条不同的定义 —— 表现为「模型列表里有、对话 404」。
export function adoptCatalogue(payload, { now = Date.now(), generation } = {}) {
  // 世代不一致 = 期间发生过 dispose：这份目录属于已下线的实例，丢弃（成功/失败都不记）。
  if (Number.isFinite(generation) && generation !== catalogueGeneration) return false
  const list = Array.isArray(payload?.models) ? payload.models : []
  const byId = new Map()
  for (const entry of list) {
    const id = String(entry?.id ?? "").trim()
    if (!id) continue
    const tiers = Array.isArray(entry.accessTier) ? entry.accessTier.map((t) => String(t).toLowerCase()) : []
    const free = tiers.includes("free")
    const fallback = definitionOf(id)
    const rawEfforts = entry.supportedReasoningEffort
    // 上游显式给空数组 = 该模型确实没有思考档；不能复活静态兜底（否则宿主显示无效档位，发送即 400）。
    const efforts = Array.isArray(rawEfforts) ? normalizeEfforts(rawEfforts) : fallback.efforts
    // 付费档位判定顺序：上游显式 tier 字段 → 静态表 → 上游 accessTier 推导 → 兜底 plus。
    // accessTier 只用于「静态表里没有的新模型」（P1-8：新付费模型此前落到兜底，付费用户看不到）；
    // 静态表已有的模型保持原档位，避免上游字段抖动把 plus 模型误升成 pro 专属。
    // 注意不能用 definitionOf 的兜底对象（它对未知 id 合成 tier:"free"，会把付费模型放给匿名）。
    const explicitTier = ["plus", "pro"].includes(String(entry.tier ?? "").toLowerCase())
      ? String(entry.tier).toLowerCase()
      : ""
    const staticTier = FREE_MODELS.find((m) => m.id === id)?.tier ?? PAID_MODELS.find((m) => m.id === id)?.tier ?? ""
    const tierFromAccess = tiers.includes("plus") ? "plus" : tiers.includes("pro") ? "pro" : ""
    byId.set(id, {
      id,
      name: String(entry.name ?? fallback.name ?? id),
      tier: free ? "free" : explicitTier || staticTier || tierFromAccess || "plus",
      vision: entry.supportsImageUpload === true,
      webSearch: Array.isArray(entry.supportedTools) && entry.supportedTools.includes("WebSearch"),
      efforts,
    })
  }
  const models = [...byId.values()]
  if (models.length === 0) return false
  catalogue = { at: now, models }
  catalogueFailureAt = 0
  return true
}

export function markCatalogueFailure(now = Date.now()) {
  catalogueFailureAt = now
  return false
}

// 契约：成功缓存 10min，失败退避 30s；失败退避期间直接用静态兜底，不再每次卡 6s。
export function catalogueStale(now = Date.now()) {
  if (catalogue) {
    if (now - catalogue.at < 600_000) return false
    // 目录过期之后同样要吃失败退避。早先这一支直接 `return now - catalogue.at >= 600_000`，
    // catalogueFailureAt 只在 catalogue === null 时才被读 → 一旦曾经成功拿到过目录，上游目录
    // 挂掉后每次 provider.models() 都会重打 /models 并等满 6.5s deadline（BUG #152-9 在
    // 「已有过期目录」这个分支复发）。实测：t=601001 刷新失败后，catalogueStale(601002)、
    // (610000)、(631000) 全部 true（期望 30s 内 false）。
    return !catalogueFailureAt || now - catalogueFailureAt >= 30_000
  }
  if (catalogueFailureAt) return now - catalogueFailureAt >= 30_000
  return true
}

export function catalogueFallback(now = Date.now()) {
  return !catalogue || now - catalogue.at >= 600_000
}

// 付费可见集合 = 静态 PAID_MODELS（兜底）∪ live 目录里档位与权益匹配的条目。
// 修前只看静态表：上游新上的付费模型（不在 PAID_MODELS 里）即使 accessTier 含 plus/pro，
// 付费用户的 modelTable / definitionFor 也拿不到它 —— 列表里看不见、点名聊也 404。
export function paidIdsFor(entitlements) {
  const tiers = new Set((entitlements ?? []).map((t) => String(t).toLowerCase()))
  if (tiers.size === 0) return []
  const grants = (tier) => tiers.has(String(tier).toLowerCase()) || tiers.has("pro")
  const ids = new Set()
  for (const def of PAID_MODELS) if (grants(def.tier)) ids.add(def.id)
  for (const def of catalogue?.models ?? []) {
    if (def.tier === "free") continue
    if (grants(def.tier)) ids.add(def.id)
  }
  return [...ids]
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
  catalogueGeneration++
}

// 当前目录世代（refreshCatalogue 开局抓取、落地前比对）。
export function catalogueGenerationNow() {
  return catalogueGeneration
}