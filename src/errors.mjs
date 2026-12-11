// 上游错误分类与 OpenAI 形状的错误响应。
import { RATE_LIMIT_BASE_MS } from "./context.mjs"

export const CODES = Object.freeze({
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  clientRejected: "upstream_client_rejected",
  countryNotSupported: "upstream_country_not_supported",
  challengeFailed: "challenge_failed",
  signInRequired: "sign_in_required",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  transportUnavailable: "transport_unavailable",
  internalError: "internal_error",
  notImplemented: "not_implemented",
})

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", retryHint = "", signIn = "" } = {}) {
    super(String(message ?? ""))
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.retryHint = retryHint
    this.signIn = signIn
  }
}

export function asApiError(error, fallback = "插件内部错误") {
  if (error instanceof ApiError) return error
  const message = error?.message ?? String(error ?? fallback)
  if (error?.name === "TimeoutError") {
    return new ApiError(`等待上游超时：${message}`, { status: 504, code: CODES.upstreamTimeout })
  }
  if (error?.name === "AbortError") {
    // 与 transport 层同一规则（499 ≠ 504）：裸 AbortError 是调用方主动取消，
    // 早先一律归 504「等待上游超时」→ 网关可能重试一个客户端已放弃的请求（第十轮）。
    return new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
  }
  const status = Number(error?.status) || 0
  if (status >= 400) {
    const code = Object.values(CODES).includes(error?.code) ? error.code : CODES.upstreamError
    return new ApiError(message, {
      status,
      code,
      retryHint: typeof error?.retryHint === "string" ? error.retryHint : "",
      // signIn 也要透传：早先只带 status/code/retryHint，于是「普通对象 + signIn:"expired"」
      // 经 asApiError 之后 signIn 变空串（实测 {status:403,code:sign_in_required,signIn:""}），
      // 而 x-magpie-sign-in 头正是靠它 —— 这一层是保住 signIn 的最后关口。
      signIn: typeof error?.signIn === "string" ? error.signIn : "",
    })
  }
  return new ApiError(message, { status: 502, code: CODES.internalError })
}

export function errorTypeOf(status, code) {
  if (code === CODES.challengeFailed || code === CODES.clientRejected || status === 418) return "upstream_error"
  if (code === CODES.invalidRequest || status === 400) return "invalid_request_error"
  if (code === CODES.modelNotFound || status === 404) return "not_found_error"
  if (code === CODES.signInRequired || status === 401) return "authentication_error"
  if (code === CODES.rateLimited || status === 429) return "rate_limit_error"
  if (code === CODES.notImplemented || status === 501) return "not_implemented"
  return "upstream_error"
}

export function errorResponse(status, code, message, headers = {}) {
  const payload = {
    error: {
      message: String(message ?? ""),
      type: errorTypeOf(status, code),
      // OpenAI 错误形状带 param（空请求参数指针）：直连 /v1 的严格客户端按字段集解析，
      // 缺 param 会在部分 SDK 里走「未知形状」分支（第八轮 parity 补齐）。
      param: null,
      code,
      status,
    },
  }
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

// 429 的 Retry-After（秒）。skill §4 / battle-tested J16/N5：429 必带 Retry-After。
// 早先全仓 0 处写这个响应头（只有 challenge.mjs 在**读**上游的），classifyUpstream 算好的
// retryHint 又在 openChatStream 重抛时被丢掉 → 按 OpenAI 约定读 Retry-After 的客户端拿不到
// 冷却时间。magpie 网关自身按错误体文案分类（A3 已合规），受益方是直连 /v1 的第三方客户端。
export function retryAfterOf(error) {
  const mapped = error instanceof ApiError ? error : asApiError(error)
  if (mapped.retryHint === "exhausted") {
    // 硬耗尽：当日/当周额度按 UTC 00:00 重置 → 给到下一个 UTC 午夜的秒数。
    const now = new Date()
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
    return Math.max(1, Math.ceil((next - now.getTime()) / 1000))
  }
  if (mapped.retryHint === "rate-limited" || mapped.retryHint === "upstream") {
    return Math.max(1, Math.round(RATE_LIMIT_BASE_MS / 1000))
  }
  return 0
}

// 统一的错误响应出口：从任意错误生成 Response，带上 x-magpie-sign-in 与 429 的 Retry-After。
// 早先四处 catch 各自调 errorResponse(status, code, message) 三参形式，只有 relayChat 的握手
// 那一处传了 signIn 头 → 同一个「登录已失效」在握手阶段能标记账号，在正文聚合 / 生图 / loader
// 兜底三个阶段不能（全仓 grep x-magpie-sign-in 只有一处命中）。
export function errorResponseOf(error, { status, code } = {}) {
  const mapped = asApiError(error)
  const finalStatus = Number(mapped.status) || Number(status) || 502
  const finalCode = mapped.code || code || CODES.upstreamError
  const headers = {}
  if (mapped.signIn) headers["x-magpie-sign-in"] = mapped.signIn
  if (finalStatus === 429) {
    const secs = retryAfterOf(mapped)
    if (secs > 0) headers["retry-after"] = String(secs)
  }
  return errorResponse(finalStatus, finalCode, mapped.message, headers)
}

export function errorFrame(error) {
  const mapped = asApiError(error)
  const status = Number(mapped.status) || 502
  const code = mapped.code || (status >= 500 ? CODES.upstreamUnavailable : CODES.upstreamError)
  const payload = {
    error: {
      message: mapped.message,
      // 与非流式 errorResponse 用同一套 type 映射：早先硬编码 "upstream_error"，
      // 于是流式 429/401 在网关侧看不出是限流还是登录失效，只能按通用上游错误重试。
      type: errorTypeOf(status, code),
      param: null,
      code,
      status,
    },
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

// 嵌套信封：{error:{type,message}} / {data:{type,message}} —— 向内找第一个自带 type/message 的对象。
// 导出给 relay.mjs 复用：SSE 帧层与 HTTP body 层必须同源判据，否则同一个上游形状
// 在 body 层被正确分类、在帧层被判成 ignored（429 分类丢失 → 退化成 502 空回答）。
export function envelopeOf(json) {
  let node = json
  for (let depth = 0; depth < 4; depth++) {
    if (!node || typeof node !== "object" || Array.isArray(node)) break
    if (typeof node.type === "string" || typeof node.message === "string") return node
    const next =
      node.error && typeof node.error === "object" ? node.error : node.data && typeof node.data === "object" ? node.data : null
    if (!next) break
    node = next
  }
  return json
}

// 数组信封 → 取第一个可用对象。上游偶尔回 [{type,...}]、数组套数组、或数组里塞 JSON 字符串
// （可能带 BOM）。导出给 relay.mjs 的 SSE 帧层复用：同一个上游形状，HTTP body 层解包了、
// 帧层不解包就会把 [{action:"error",status:429,...}] 当正文回 200（skill A1 头号灾难）。
export function unwrapEnvelope(json) {
  let node = json
  for (let depth = 0; Array.isArray(node) && depth < 4; depth++) {
    const objectItem = node.find((item) => item && typeof item === "object" && !Array.isArray(item))
    if (objectItem) {
      node = objectItem
      continue
    }
    const arrayItem = node.find((item) => Array.isArray(item))
    if (arrayItem) {
      node = arrayItem
      continue
    }
    const textItem = node.find((item) => typeof item === "string" && item.trim().replace(/^\uFEFF/, "").startsWith("{"))
    if (!textItem) return null
    try {
      node = JSON.parse(textItem.trim().replace(/^\uFEFF/, ""))
    } catch {
      return null
    }
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) return null
  return node
}

// message 本身可能又是一层 JSON 字符串（双层信封：{"message":"{\"message\":\"…\"}"}）。
// 第二十三轮实测 422 location-permission 帧：网关落账文案带原始 `{"message":"…` 前缀，
// 与同源 uiComponentError 的干净文案外观不一致。最多剥 3 层，只认带 message/detail/reason
// 的对象形状；普通正文（哪怕以 { 开头的合法可解析文本）解不出这三个键就原样保留。
export function denestMessage(text) {
  let value = String(text ?? "")
  for (let depth = 0; depth < 3; depth++) {
    const trimmed = value.trim().replace(/^\uFEFF/, "")
    if (!trimmed.startsWith("{")) break
    let inner
    try {
      inner = JSON.parse(trimmed)
    } catch {
      break
    }
    const next =
      (typeof inner?.message === "string" && inner.message) ||
      (typeof inner?.detail === "string" && inner.detail) ||
      (typeof inner?.reason === "string" && inner.reason) ||
      ""
    if (!next) break
    value = next
  }
  return value
}

export function parseUpstreamBody(text) {
  const raw = String(text ?? "").trim().replace(/^\uFEFF/, "")
  const empty = { raw: "", type: "", status: 0, message: "", code: "", overrideCode: "", json: null }
  if (!raw) return empty
  if (!raw.startsWith("{") && !raw.startsWith("[")) return { ...empty, raw, message: raw.slice(0, 400) }
  let json
  try {
    json = JSON.parse(raw)
  } catch {
    return { ...empty, raw, message: raw.slice(0, 400) }
  }
  // 数组信封（[{type,...}]）、数组套数组、数组里的 JSON 字符串（可能带 BOM）：统一交给
  // unwrapEnvelope 逐层取第一个可用对象，避免类型丢失被误判成 502 通用错误。
  json = unwrapEnvelope(json)
  if (!json) return { ...empty, raw }
  const env = envelopeOf(json)
  const message = denestMessage(
    (typeof json.error === "string" && json.error) ||
      (typeof json.error?.message === "string" && json.error.message) ||
      (typeof json.message === "string" && json.message) ||
      (typeof json.detail === "string" && json.detail) ||
      (typeof json.reason === "string" && json.reason) ||
      (typeof env.message === "string" && env.message) ||
      (typeof env.detail === "string" && env.detail) ||
      (typeof env.reason === "string" && env.reason) ||
      "",
  )
  return {
    raw,
    type: typeof json.type === "string" ? json.type : typeof env.type === "string" ? env.type : "",
    status: Number(json.status) || Number(env.status) || 0,
    message,
    code:
      (typeof json.code === "string" && json.code) ||
      (typeof json.error?.code === "string" && json.error.code) ||
      (typeof env.code === "string" && env.code) ||
      "",
    overrideCode: String(json.overrideCode ?? env.overrideCode ?? ""),
    json,
  }
}

const INPUT_LIMIT_TYPES = new Set(["ERR_INPUT_LIMIT", "ERR_SELECTION_INPUT_LIMIT"])
// 硬耗尽：当日/当周/账号额度用尽，重试无意义，须让网关 fail-fast 换号。
// 错误体含 creditWords（余额/credit/balance）+ brokeWords（余额不足/credits exhausted）
// 才会被判 failCredit 立即透传；否则会判 failRate 指数重试 again=1000/2000/4000 挂死 30–50s。
const EXHAUSTED_TYPES = new Set([
  "ERR_CONVERSATION_LIMIT",
  "ERR_USER_LIMIT",
  "ERR_ACCOUNT_LIMIT",
  "ERR_IMAGE_GENERATION_LIMIT",
])
// 软限流：短时间速率限制，稍后可恢复，保留可重试语义。
const RATE_LIMIT_TYPES = new Set([
  "ERR_OUTPUT_LIMIT",
  "ERR_RATE_LIMIT",
  "ERR_VOICE_LIMIT",
  "ERR_SERVICE_LIMIT",
])
const REFUSAL_TYPES = new Set(["ERR_REFUSAL", "ERR_MODERATION_FLAG", "ERR_MODERATION_UNAVAILABLE"])
const BROKEN_TYPES = new Set([
  "ERR_UNKNOWN",
  "ERR_UPSTREAM",
  "ERR_SERVICE_UNAVAILABLE",
  "ERR_SERVICE_OFFLINE",
  "ERR_EMPTY_RESPONSE",
  "ERR_RESPONSE_PARSING",
])

// 418 的两种成因分开讲：挑战没解出来，还是出口节点被风控。
function challengeMessage(body, model) {
  const detail = [body.type, body.overrideCode ? `overrideCode=${body.overrideCode}` : "", body.message]
    .filter(Boolean)
    .join(" ")
  if (body.type === "ERR_CHALLENGE") {
    // 宿主会在 provider 错误前再拼一层 "Duck.ai: " 前缀，插件文案自己不能再带（第八轮修复）。
    return `要求重解一次人机挑战（${detail}）${model ? `（模型：${model}）` : ""}。插件已自动换了新挑战，连续出现说明出口 IP 被临时标记：换一条代理线路后重试一次。`
  }
  return `拒绝了这次请求（${detail || "HTTP 418"}）${model ? `（模型：${model}）` : ""}。这是出口网络的风控判定，不是额度、也不是模型不存在：换一条干净的代理线路，或等几分钟再试。`
}

export function classifyUpstream(status, text, { model = "" } = {}) {
  const body = parseUpstreamBody(text)
  const type = body.type
  const parts = []
  if (type) parts.push(type)
  if (body.overrideCode) parts.push(`overrideCode=${body.overrideCode}`)
  if (body.message) parts.push(body.message)
  // detail 兜底就是 `HTTP ${status}`：模板里再写一遍状态就成了「上游返回 HTTP 404：HTTP 404」
  // （实测 404 空体回包），宿主网关还要再追加一次 (HTTP 404, code) 尾巴 —— 状态出现三遍。
  // body 没给出任何可读信息时只说一遍。
  const bare = parts.length === 0
  const detail = parts.join(" ") || `HTTP ${status}`

  if (status === 418) {
    const code = type === "ERR_CHALLENGE" ? CODES.challengeFailed : CODES.clientRejected
    return {
      status: 502,
      code,
      retryHint: code === CODES.clientRejected ? "client-rejected" : "",
      message: challengeMessage(body, model),
    }
  }
  if (INPUT_LIMIT_TYPES.has(type)) {
    return { status: 400, code: CODES.invalidRequest, message: `上游拒收这段输入：${detail}` }
  }
  if (EXHAUSTED_TYPES.has(type)) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "exhausted",
      message: `额度已耗尽（余额不足 / credits exhausted）：${detail}。当日/当周额度按出口 IP 或订阅计划计算，UTC 00:00 重置；请换账号或等重置，不要原地重试。`,
    }
  }
  if (RATE_LIMIT_TYPES.has(type)) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
      message: `上游短时限流：${detail}。稍后再试。`,
    }
  }
  if (type.startsWith("ERR_MODEL")) {
    return { status: 404, code: CODES.modelNotFound, message: `不提供这个模型：${detail}` }
  }
  if (type === "ERR_COUNTRY_NOT_SUPPORTED") {
    return {
      status: 403,
      code: CODES.countryNotSupported,
      message: `不向当前出口地区提供服务：${detail}。换一条能访问 duck.ai 的线路。`,
    }
  }
  if (REFUSAL_TYPES.has(type)) {
    return { status: 400, code: CODES.invalidRequest, message: `上游拒绝回答这段内容：${detail}` }
  }
  if (type === "ERR_BAD_REQUEST") {
    return {
      status: 400,
      code: CODES.invalidRequest,
      message: `上游认为请求不合法：${detail}。若同一模型重试仍如此，多为出口 IP 被风控（伴随 418 ERR_BN_LIMIT）或消息形状不合规：换一条代理线路后重试。`,
    }
  }
  if (BROKEN_TYPES.has(type)) {
    return {
      status: 503,
      code: CODES.upstreamUnavailable,
      retryHint: "upstream",
      message: `上游这一轮没有产出可用回答：${detail}。重试一次通常就好。`,
    }
  }
  if (status === 401) {
    return {
      status: 403,
      code: CODES.signInRequired,
      signIn: "expired",
      message: `上游拒绝了当前身份：${detail}。订阅账号请重新登录；匿名账号换条线路即可。`,
    }
  }
  if (status === 403) {
    // 403 多为出口 WAF/地区限制（HTML 页、无业务 type），不是登录失效；只有明确鉴权类 JSON 才标 expired，
    // 否则 kept + 503，避免一次 WAF 抖动打死账号（A5/A6）。鉴权判据不止 type：parseUpstreamBody 已解析
    // 出 error.code（早先只看 type，{error:{code:"auth_expired"}} 无 type 的形状会漏 → 503+kept，
    // 登录失效不被标记、账号不进刷新流程）（第十轮）。
    const authish = /AUTH|TOKEN|SIGN|UNAUTHOR/i.test(`${type} ${body.code ?? ""}`)
    if (authish) {
      return {
        status: 403,
        code: CODES.signInRequired,
        signIn: "expired",
        message: `上游拒绝了当前身份：${detail}。订阅账号请重新登录。`,
      }
    }
    return {
      status: 503,
      code: CODES.upstreamUnavailable,
      retryHint: "upstream",
      signIn: "kept",
      message: `上游 403（多为出口 WAF/地区限制，非登录失效）：${detail}。换一条代理线路重试；现有登录保持有效。`,
    }
  }
  if (status === 400 || status === 413) {
    return { status: 400, code: CODES.invalidRequest, message: bare ? `上游返回 HTTP ${status}` : `上游返回 HTTP ${status}：${detail}` }
  }
  if (status === 404) {
    return { status: 404, code: CODES.modelNotFound, message: bare ? "上游返回 HTTP 404" : `上游返回 HTTP 404：${detail}` }
  }
  if (status === 429) {
    return {
      status: 429,
      code: CODES.rateLimited,
      retryHint: "rate-limited",
      message: `上游限流：${detail}。稍后再试。`,
    }
  }
  if (status >= 500) {
    return {
      status: 503,
      code: CODES.upstreamUnavailable,
      retryHint: "upstream",
      message: bare ? `上游暂时不可用（HTTP ${status}）` : `上游暂时不可用（HTTP ${status}）：${detail}`,
    }
  }
  return { status: 502, code: CODES.upstreamError, message: bare ? `上游返回无法归类的结果（HTTP ${status}）` : `上游返回无法归类的结果（HTTP ${status}）：${detail}` }
}

export function apiErrorFromUpstream(status, text, options) {
  const mapped = classifyUpstream(status, text, options)
  return new ApiError(mapped.message, {
    status: mapped.status,
    code: mapped.code,
    retryHint: mapped.retryHint ?? "",
    signIn: mapped.signIn ?? "",
  })
}

export function errorFromFrame(frameBody) {
  const raw = typeof frameBody === "string" ? frameBody : JSON.stringify(frameBody ?? {})
  const body = parseUpstreamBody(raw)
  return apiErrorFromUpstream(Number(body.status) || 502, raw)
}
