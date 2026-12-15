// 模型目录：静态兜底 + 上游 live 目录（/duckchat/v1/models）。
import {
  CATALOGUE_FAILURE_TTL_MS,
  CATALOGUE_STALE_MS,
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

// 档位可见性：上游给每个思考档一张 accessTier 名单（如 gpt-5.4-mini 的
// medium → ["pro","internal"]，none/low → ["free","plus","pro","internal"]）。
// 名单里含 "free" = 谁都能用；否则只有持有对应权益的账号能用。
// 修前完全忽略这张表：免费/匿名账号在 GUI 里能看到并选择 medium，请求发上去必然
// 400 ERR_BAD_REQUEST（实测 2/2），而那条 400 的文案写的是「多为出口 IP 被风控」——
// 用户照着换代理、重装插件都修不好，真因是档位不属于本账号。
function effortGranted(tiers, mine) {
  const list = Array.isArray(tiers) ? tiers.map((t) => String(t).toLowerCase()) : []
  if (list.length === 0) return true // 没上报限制 → 视为可用（fail-open，不误伤）
  if (list.includes("free")) return true // 免费档包含 = 任何账号都能用
  // pro 是 plus 的超集：持 pro 的账号同时拥有 plus 档位。
  for (const tier of mine) {
    if (list.includes(tier)) return true
    if (tier === "pro" && list.includes("plus")) return true
  }
  return false
}

/** 该账号实际可用的思考档（account 视角，与 GUI 展示同源）。 */
export function effortsForAccount(def, entitlements = []) {
  const efforts = def?.efforts ?? []
  const access = def?.effortTiers
  if (!access || efforts.length === 0) return efforts
  const mine = new Set((Array.isArray(entitlements) ? entitlements : []).map((t) => String(t).toLowerCase()))
  return efforts.filter((effort) => effortGranted(access[effort], mine))
}

function definitionOf(id) {
  if (id === IMAGE_MODEL_ID) return IMAGE_MODEL_DEF
  return (
    FREE_MODELS.find((m) => m.id === id) ??
    PAID_MODELS.find((m) => m.id === id) ?? { id, name: id, tier: "free", vision: false, efforts: [], webSearch: false }
  )
}

// 统一模型形状：config 静态用 modalities/tool_call，provider.models 用 capabilities/toolcall。
// toolcall=true 表示插件能把受限 JSON 动作转换为宿主工具调用；本机工具仍由宿主执行。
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
    // 生图模型不是对话模型，不参与工具桥；对话模型由插件把 JSON 动作转成宿主工具调用。
    tool_call: !isImage,
    toolcall: !isImage,
    attachment: false,
    modalities: {
      input: Object.keys(input).filter((k) => input[k]),
      output: Object.keys(output).filter((k) => output[k]),
    },
    capabilities: { reasoning, toolcall: !isImage, attachment: false, input, output },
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
// 同 id 重复出现时**逐字段合并**（第十一轮）：修前是整条覆盖，于是同一条模型在目录里出现两次
// （上游按 accessTier 分组返回是常见形态，实测形态如 [{"id":"x","accessTier":["free"],
// "supportedReasoningEffort":["low"],"supportedTools":["WebSearch"]}, {"id":"x","accessTier":["plus"]}]）
// 时后一条把前一条的 free 标记、efforts、webSearch、name 全部抹掉 ——
// ① 匿名用户看不到本该免费的模型（可见性取决于目录里条目的先后顺序）；
// ② 能力字段丢失 → variants 消失、联网标签消失、名字退化成 id。
// 合并规则：accessTier 取并集；字段缺失（undefined）沿用已有值；显式空数组仍然尊重
// （上游显式给 [] = 该模型确实没有思考档，不能复活静态兜底）。
export function adoptCatalogue(payload, { now = Date.now(), generation } = {}) {
  // 世代不一致 = 期间发生过 dispose：这份目录属于已下线的实例，丢弃（成功/失败都不记）。
  if (Number.isFinite(generation) && generation !== catalogueGeneration) return false
  const list = Array.isArray(payload?.models) ? payload.models : []
  const byId = new Map()
  for (const entry of list) {
    const id = String(entry?.id ?? "").trim()
    if (!id) continue
    const prev = byId.get(id)
    const incoming = Array.isArray(entry.accessTier) ? entry.accessTier.map((t) => String(t).toLowerCase()) : []
    const tiers = new Set([...(prev?.tiers ?? []), ...incoming])
    const fallback = definitionOf(id)
    const rawEfforts = entry.supportedReasoningEffort
    // 显式空数组 = 该模型确实没有思考档；只有「字段缺失」才沿用先前的值与静态兜底。
    const efforts = Array.isArray(rawEfforts) ? normalizeEfforts(rawEfforts) : (prev?.efforts ?? fallback.efforts)
    // 档位 → 权益名单：同一 id 多次出现时取并集（与 accessTier 同样的合并口径）。
    const effortTiers = { ...(prev?.effortTiers ?? {}) }
    if (Array.isArray(entry.reasoningEffortAccess)) {
      for (const row of entry.reasoningEffortAccess) {
        const effortId = String(row?.id ?? "").trim()
        if (!effortId) continue
        const tiers = Array.isArray(row?.accessTier) ? row.accessTier.map((t) => String(t).toLowerCase()) : []
        effortTiers[effortId] = [...new Set([...(effortTiers[effortId] ?? []), ...tiers])]
      }
    }
    // 付费档位判定顺序：上游显式 tier 字段 → 静态表 → 上游 accessTier 推导 → 兜底 plus。
    // accessTier 只用于「静态表里没有的新模型」（P1-8：新付费模型此前落到兜底，付费用户看不到）；
    // 静态表已有的模型保持原档位，避免上游字段抖动把 plus 模型误升成 pro 专属。
    // 注意不能用 definitionOf 的兜底对象（它对未知 id 合成 tier:"free"，会把付费模型放给匿名）。
    const explicitTierNow = ["plus", "pro"].includes(String(entry.tier ?? "").toLowerCase())
      ? String(entry.tier).toLowerCase()
      : ""
    byId.set(id, {
      id,
      tiers,
      // 名字：本条给了就用本条（后写仍胜），没给就沿用前一条，最后才退到 id。
      name: (typeof entry.name === "string" && entry.name.trim()) || prev?.name || String(fallback.name ?? id),
      // vision 只留档：本通道不转发附件（见 magpieModel 注释），采集它是为了将来接入时不丢数据。
      vision: entry.supportsImageUpload === true || prev?.vision === true,
      webSearch:
        (Array.isArray(entry.supportedTools) && entry.supportedTools.includes("WebSearch")) || prev?.webSearch === true,
      efforts,
      effortTiers,
      explicitTier: explicitTierNow || (prev?.explicitTier ?? ""),
    })
  }
  const models = [...byId.values()].map((acc) => {
    const free = acc.tiers.has("free")
    const staticTier = FREE_MODELS.find((m) => m.id === acc.id)?.tier ?? PAID_MODELS.find((m) => m.id === acc.id)?.tier ?? ""
    const tierFromAccess = acc.tiers.has("plus") ? "plus" : acc.tiers.has("pro") ? "pro" : ""
    return {
      id: acc.id,
      name: acc.name,
      tier: free ? "free" : acc.explicitTier || staticTier || tierFromAccess || "plus",
      vision: acc.vision,
      webSearch: acc.webSearch,
      efforts: acc.efforts,
      effortTiers: acc.effortTiers,
    }
  })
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
    if (now - catalogue.at < CATALOGUE_STALE_MS) return false
    // 目录过期之后同样要吃失败退避。早先这一支直接 `return now - catalogue.at >= 600_000`，
    // catalogueFailureAt 只在 catalogue === null 时才被读 → 一旦曾经成功拿到过目录，上游目录
    // 挂掉后每次 provider.models() 都会重打 /models 并等满 6.5s deadline（BUG #152-9 在
    // 「已有过期目录」这个分支复发）。实测：t=601001 刷新失败后，catalogueStale(601002)、
    // (610000)、(631000) 全部 true（期望 30s 内 false）。
    return !catalogueFailureAt || now - catalogueFailureAt >= CATALOGUE_FAILURE_TTL_MS
  }
  if (catalogueFailureAt) return now - catalogueFailureAt >= CATALOGUE_FAILURE_TTL_MS
  return true
}

export function catalogueFallback(now = Date.now()) {
  return !catalogue || now - catalogue.at >= CATALOGUE_STALE_MS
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

export function modelTable({ paidIds = [], entitlements = [] } = {}) {
  const allowed = new Set(paidIds)
  const table = {}
  const source = catalogue?.models?.length ? catalogue.models : null
  if (source) {
    for (const def of source) {
      if (def.tier !== "free" && !allowed.has(def.id)) continue
      // 档位按本账号权益裁剪：GUI 上不给「选了必 400」的档位（见 effortsForAccount 注释）。
      table[def.id] = magpieModel({ ...def, efforts: effortsForAccount(def, entitlements) })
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

export function definitionFor(id, { paidIds = [], entitlements = [] } = {}) {
  const bare = String(id ?? "").trim().replace(/^(?:duckai|duck\.ai|duckduckgo)\//i, "")
  if (bare === IMAGE_MODEL_ID) return IMAGE_MODEL_DEF
  const source = catalogue?.models ?? []
  const live = source.find((m) => m.id === bare)
  if (live) {
    if (live.tier !== "free" && !paidIds.includes(live.id)) return null
    return { ...live, efforts: effortsForAccount(live, entitlements) }
  }
  const allowed = new Set(paidIds)
  return [...FREE_MODELS, ...PAID_MODELS.filter((m) => allowed.has(m.id))].find((m) => m.id === bare) ?? null
}

export function allModelIds({ paidIds = [], entitlements = [] } = {}) {
  return Object.keys(modelTable({ paidIds, entitlements }))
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
