// 上游错误分类与 OpenAI 形状的错误响应。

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
  if (error?.name === "AbortError" || error?.name === "TimeoutError") {
    return new ApiError(`等待上游超时：${message}`, { status: 504, code: CODES.upstreamTimeout })
  }
  const status = Number(error?.status) || 0
  if (status >= 400) {
    const code = Object.values(CODES).includes(error?.code) ? error.code : CODES.upstreamError
    return new ApiError(message, {
      status,
      code,
      retryHint: typeof error?.retryHint === "string" ? error.retryHint : "",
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
      code,
      status,
    },
  }
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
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
      code,
      status,
    },
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

// 嵌套信封：{error:{type,message}} / {data:{type,message}} —— 向内找第一个自带 type/message 的对象。
function envelopeOf(json) {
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
  // 上游偶尔回数组信封（[{type,...}]）、数组套数组、或数组里塞 JSON 字符串（可能带 BOM）：
  // 逐层取第一个可用对象，避免类型丢失被误判成 502 通用错误。
  for (let depth = 0; Array.isArray(json) && depth < 4; depth++) {
    const objectItem = json.find((item) => item && typeof item === "object")
    if (objectItem) {
      json = objectItem
      continue
    }
    const textItem = json.find((item) => typeof item === "string" && item.trim().replace(/^\uFEFF/, "").startsWith("{"))
    if (!textItem) {
      json = null
      break
    }
    try {
      json = JSON.parse(textItem.trim().replace(/^\uFEFF/, ""))
    } catch {
      json = null
      break
    }
  }
  if (!json || typeof json !== "object") return { ...empty, raw }
  const env = envelopeOf(json)
  const message =
    (typeof json.error === "string" && json.error) ||
    (typeof json.error?.message === "string" && json.error.message) ||
    (typeof json.message === "string" && json.message) ||
    (typeof json.detail === "string" && json.detail) ||
    (typeof json.reason === "string" && json.reason) ||
    (typeof env.message === "string" && env.message) ||
    (typeof env.detail === "string" && env.detail) ||
    (typeof env.reason === "string" && env.reason) ||
    ""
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
    return `Duck.ai 要求重解一次人机挑战（${detail}）${model ? `（模型：${model}）` : ""}。插件已自动换了新挑战，连续出现说明出口 IP 被临时标记：换一条代理线路后重试一次。`
  }
  return `Duck.ai 拒绝了这次请求（${detail || "HTTP 418"}）${model ? `（模型：${model}）` : ""}。这是出口网络的风控判定，不是额度、也不是模型不存在：换一条干净的代理线路，或等几分钟再试。`
}

export function classifyUpstream(status, text, { model = "" } = {}) {
  const body = parseUpstreamBody(text)
  const type = body.type
  const parts = []
  if (type) parts.push(type)
  if (body.overrideCode) parts.push(`overrideCode=${body.overrideCode}`)
  if (body.message) parts.push(body.message)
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
    return { status: 404, code: CODES.modelNotFound, message: `Duck.ai 不提供这个模型：${detail}` }
  }
  if (type === "ERR_COUNTRY_NOT_SUPPORTED") {
    return {
      status: 403,
      code: CODES.countryNotSupported,
      message: `Duck.ai 不向当前出口地区提供服务：${detail}。换一条能访问 duck.ai 的线路。`,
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
    // 否则 kept + 503，避免一次 WAF 抖动打死账号（A5/A6）。
    const authish = /AUTH|TOKEN|SIGN|UNAUTHOR/i.test(type)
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
    return { status: 400, code: CODES.invalidRequest, message: `上游返回 HTTP ${status}：${detail}` }
  }
  if (status === 404) {
    return { status: 404, code: CODES.modelNotFound, message: `上游返回 HTTP 404：${detail}` }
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
      message: `Duck.ai 上游暂时不可用（HTTP ${status}）：${detail}`,
    }
  }
  return { status: 502, code: CODES.upstreamError, message: `Duck.ai 上游返回无法归类的结果（HTTP ${status}）：${detail}` }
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
