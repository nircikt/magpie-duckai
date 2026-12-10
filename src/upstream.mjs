// 上游请求：挑战链 + 指纹传输 + 目录/状态/续期。
import { randomUUID } from "node:crypto"

import {
  CHAT_PATH,
  CHAT_TIMEOUT_MS,
  MINIMUM_GAP_MS,
  MODELS_PATH,
  QUACK_TOKEN_URL,
  STATUS_PATH,
  STATUS_TIMEOUT_MS,
  UA,
} from "./context.mjs"
import { ApiError, CODES, apiErrorFromUpstream, classifyUpstream, parseUpstreamBody } from "./errors.mjs"
import { cffiFetch, effectiveProxy } from "./cffi-transport.mjs"

let challengePromise = null
// 挑战链按出口隔离：不同代理出口/IP 的挑战不能混用（A 出口解的挑战被 B 出口消费会 418）。
// key = baseUrl | userAgent | effectiveProxy。同出口的多账号共享一条滚动链（正确）。
const challengeManagers = new Map()
const pendingManagers = new Map()
// dispose 与「manager 创建中」竞态：创建完成时若世代已变，说明期间发生过 dispose，
// 那个 manager 已作废，不能再 set 回缓存被后续请求命中。
let challengeGeneration = 0
let lastChatAt = 0
let gapChain = Promise.resolve()

// 调用方 signal 与本地超时叠加：只传 signal 会丢掉超时（上游静默挂死时钩子永不返回）。
export function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal) return timeout
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout])
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(signal.reason)
  const onTimeout = () => controller.abort(timeout.reason)
  if (signal.aborted) onCallerAbort()
  else signal.addEventListener("abort", onCallerAbort, { once: true })
  timeout.addEventListener("abort", onTimeout, { once: true })
  return controller.signal
}

async function challengeModule() {
  challengePromise ??= import("./challenge.mjs").catch((error) => {
    challengePromise = null
    throw new ApiError(
      `挑战求解器加载失败：${error?.message ?? error}。插件需要 jsdom 依赖，请执行 npm install（或 magpie plugin update）。`,
      { status: 500, code: CODES.internalError },
    )
  })
  return challengePromise
}

// 导出仅为离线回归测试：验证挑战 GET 与 chat POST 走同一出口。
export async function challengeFetchFor(fetchImpl) {
  // chat POST 走 cffiFetch → effectiveProxy()（DUCKAI_PROXY / HTTPS_PROXY / HTTP_PROXY）。
  // 挑战 GET 必须走同一个出口：早先只在 DUCKAI_PROXY 显式设置时才包装，于是
  // 「宿主只设了 HTTPS_PROXY」时装机环境挑战走直连/旧出口、chat 走代理，
  // 挑战被另一个 IP 消费 → 418 循环。
  const exit = effectiveProxy()
  if (!exit) return fetchImpl
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "")
    return cffiFetch({
      url,
      method: String(init.method ?? "GET").toUpperCase(),
      headers: init.headers,
      body: init.body,
      timeoutMs: STATUS_TIMEOUT_MS,
      proxy: exit,
      signal: init.signal,
    })
  }
}

export async function challengeManagerFor({ userAgent = UA, fetchImpl = fetch, baseUrl = "https://duck.ai" } = {}) {
  const key = `${baseUrl}|${userAgent}|${effectiveProxy()}`
  const existing = challengeManagers.get(key)
  if (existing) return existing
  const pending = pendingManagers.get(key)
  if (pending) return pending
  const generation = challengeGeneration
  const task = (async () => {
    const module = await challengeModule()
    const manager = new module.ChallengeManager({
      baseUrl,
      userAgent,
      fetchImpl: await challengeFetchFor(fetchImpl),
      logger: { debug: () => {}, warn: () => {} },
    })
    if (generation === challengeGeneration) challengeManagers.set(key, manager)
    else await manager.dispose?.().catch?.(() => {})
    return manager
  })().finally(() => pendingManagers.delete(key))
  pendingManagers.set(key, task)
  return task
}

export function invalidateChallenge(reason = "reset") {
  for (const manager of challengeManagers.values()) manager.invalidate(reason).catch(() => {})
}

export async function disposeChallenge() {
  challengeGeneration++
  const managers = [...challengeManagers.values()]
  const pending = [...pendingManagers.values()]
  challengeManagers.clear()
  pendingManagers.clear()
  // 先等在途创建落地（它们因世代变化不会回写缓存），再统一 dispose，避免僵尸 manager 留在内存里。
  const created = await Promise.all(pending.map((item) => Promise.resolve(item).catch(() => null)))
  for (const manager of [...managers, ...created]) {
    try {
      await manager?.dispose?.()
    } catch {
      /* ignore */
    }
  }
}

export function buildChatBody({ history, model, reasoningEffort = "", webSearch = false, image = false }) {
  const body = {
    model: String(model ?? ""),
    messages: Array.isArray(history) ? history : [],
    canUseTools: image === true,
    canUseWebSearch: webSearch === true,
    canUseApproxLocation: null,
    canDelegateImageGeneration: image === true ? true : null,
    canUploadFiles: false,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
  }
  const effort = String(reasoningEffort ?? "").trim()
  if (effort) body.reasoningEffort = effort
  if (image === true) body.metadata = { toolChoice: { GenerateImage: true } }
  return body
}

export function buildChatHeaders({ authorization, userAgent, challengeHeader }) {
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    "accept-language": "en-US,en;q=0.9",
    "user-agent": userAgent,
    origin: "https://duck.ai",
    referer: "https://duck.ai/",
    "x-vqd-hash-1": challengeHeader,
    "x-duckai-response-id": randomUUID(),
    ...(authorization ? { authorization } : {}),
  }
}

function isStream(response) {
  return String(response.headers?.get?.("content-type") ?? "").toLowerCase().includes("text/event-stream")
}

async function sendChat({ chatBase, headers, body, timeoutMs, signal }) {
  const response = await cffiFetch({
    url: `${String(chatBase).replace(/\/+$/, "")}${CHAT_PATH}`,
    headers,
    body: JSON.stringify(body),
    timeoutMs,
    signal,
  })
  return response
}

// 串行化“取请求间隔”这一段：并发 openChatStream 不能同时看到同一个 lastChatAt 而一起冲出去。
async function takeChatGap(signal) {
  const run = gapChain.then(async () => {
    if (signal?.aborted) throw new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
    const gap = MINIMUM_GAP_MS - (Date.now() - lastChatAt)
    if (gap > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener("abort", onAbort)
          resolve()
        }, gap)
        const onAbort = () => {
          clearTimeout(timer)
          reject(new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest }))
        }
        if (signal) {
          if (signal.aborted) onAbort()
          else signal.addEventListener("abort", onAbort, { once: true })
        }
      })
    }
    if (signal?.aborted) throw new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
    lastChatAt = Date.now()
  })
  gapChain = run.catch(() => {})
  return run
}

// chat：取挑战 → 发请求 → 提交滚动挑战；418 ERR_CHALLENGE 自动换新挑战重试一次。
export async function openChatStream({
  history,
  model,
  reasoningEffort = "",
  webSearch = false,
  image = false,
  authorization,
  userAgent = UA,
  chatBase = "https://duck.ai",
  fetchImpl = fetch,
  timeoutMs = CHAT_TIMEOUT_MS,
  signal,
} = {}) {
  const manager = await challengeManagerFor({ userAgent, fetchImpl, baseUrl: chatBase })
  const body = buildChatBody({ history, model, reasoningEffort, webSearch, image })

  let lastFailure = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
    // 最小请求间隔：串行取槽，避免并发请求同时绕过 MINIMUM_GAP_MS。
    await takeChatGap(signal)
    const lease = await manager.acquire({ reason: `chat:${model}` })
    // 第 3 次尝试是降级形态：去掉 reasoningEffort 与联网开关，只发最朴素的对话体。
    const attemptBody =
      attempt < 2 ? body : buildChatBody({ history, model, reasoningEffort: "", webSearch: false, image: false })
    let response
    try {
      response = await sendChat({
        chatBase,
        headers: buildChatHeaders({ authorization, userAgent, challengeHeader: lease.header }),
        body: attemptBody,
        timeoutMs,
        signal,
      })
      lease.commit(response.headers)
    } catch (error) {
      lease.release()
      if (signal?.aborted) throw new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
      throw new ApiError(`连不上 Duck.ai 上游：${String(error?.message ?? error).slice(0, 200)}`, {
        status: 503,
        code: CODES.upstreamUnavailable,
      })
    }

    if (response.ok && !isStream(response)) {
      const text = await response.text().catch(() => "")
      lease.release()
      throw apiErrorFromUpstream(response.status, text, { model })
    }
    if (response.ok) {
      lease.release()
      return response
    }

    const text = await response.text().catch(() => "")
    lease.release()
    const mapped = classifyUpstream(response.status, text, { model })
    if (response.status === 429) await manager.invalidate("chat:429").catch(() => {})

    const upstreamType = parseUpstreamBody(text).type
    const retryChallenge = response.status === 418 && upstreamType === "ERR_CHALLENGE" && attempt === 0
    const retryBadRequest = response.status === 400 && upstreamType === "ERR_BAD_REQUEST" && attempt === 1
    if (retryChallenge) {
      await manager.invalidate("chat:418").catch(() => {})
      lastFailure = mapped
      continue
    }
    if (retryBadRequest) {
      lastFailure = mapped
      continue
    }
    throw new ApiError(mapped.message, { status: mapped.status, code: mapped.code, signIn: mapped.signIn ?? "" })
  }
  throw new ApiError(lastFailure?.message ?? "上游连续拒绝请求", {
    status: lastFailure?.status ?? 502,
    code: lastFailure?.code ?? CODES.challengeFailed,
  })
}

const CATALOGUE_HEADERS = {
  accept: "application/json",
  "user-agent": UA,
  referer: "https://duck.ai/",
  origin: "https://duck.ai",
  "x-vqd-accept": "1",
  "x-vqd-hash-1": "initial",
  "cache-control": "no-store",
}

export async function listCatalogue({ statusBase = "https://duck.ai", fetchImpl = fetch, signal } = {}) {
  let response
  try {
    response = await fetchImpl(`${String(statusBase).replace(/\/+$/, "")}${MODELS_PATH}`, {
      headers: CATALOGUE_HEADERS,
      signal: withTimeout(signal, 6_000),
    })
  } catch (error) {
    throw new ApiError(`读取模型目录失败：${String(error?.message ?? error).slice(0, 160)}`, {
      status: 503,
      code: CODES.upstreamUnavailable,
    })
  }
  const text = await response.text()
  if (!response.ok) throw apiErrorFromUpstream(response.status, text)
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError("模型目录不是合法 JSON", { status: 502, code: CODES.upstreamError })
  }
}

const STATUS_HEADERS = {
  accept: "application/json",
  "user-agent": UA,
  referer: "https://duck.ai/",
  origin: "https://duck.ai",
  "x-vqd-accept": "1",
  "x-vqd-hash-1": "initial",
  "cache-control": "no-store",
}

// /status 不校验指纹，普通 fetch 即可；带上订阅 token 时返回该账号的额度窗口。
export async function readStatus({ authorization, fetchImpl = fetch, chatBase = "https://duck.ai", signal } = {}) {
  const response = await fetchImpl(`${String(chatBase).replace(/\/+$/, "")}${STATUS_PATH}`, {
    method: "GET",
    headers: { ...STATUS_HEADERS, ...(authorization ? { authorization } : {}) },
    signal: withTimeout(signal, STATUS_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const mapped = classifyUpstream(response.status, text)
    // 保留原始 HTTP 状态：401 才是身份失效，403 可能是 WAF/地区限制，不能一律当过期。
    return { ok: false, status: response.status, code: mapped.code, message: mapped.message }
  }
  try {
    return { ok: true, status: response.status, body: JSON.parse(text) }
  } catch {
    return { ok: false, status: 502, code: CODES.upstreamError, message: "状态接口返回的不是 JSON" }
  }
}

// 订阅 token 续期：用 ddg_auth_refresh_token cookie 换新的 access token。
export async function refreshSubscriptionToken(refreshCookie, { fetchImpl = fetch, signal } = {}) {
  const cookie = String(refreshCookie ?? "").trim()
  if (!cookie) throw new ApiError("没有保存 refresh cookie，无法自动续期", { status: 401, code: CODES.signInRequired, signIn: "expired" })
  const header = cookie.includes("=") ? cookie : `ddg_auth_refresh_token=${cookie}`
  const response = await fetchImpl(QUACK_TOKEN_URL, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": UA, cookie: header, referer: "https://duck.ai/" },
    signal: withTimeout(signal, 15_000),
  })
  if (response.status === 401) {
    throw new ApiError("refresh cookie 已失效，请重新登录", { status: 401, code: CODES.signInRequired, signIn: "expired" })
  }
  if (response.status === 403) {
    // 403 不一定是凭据失效：出口 WAF/地区限制也回 403（多为 HTML）。只有 JSON 里明确鉴权错误才标 expired，
    // 否则保留现有登录（kept），避免一次 WAF 抖动打死订阅账号。
    const text = await response.text().catch(() => "")
    const body = parseUpstreamBody(text)
    const authish = /AUTH|TOKEN|SIGN|UNAUTHOR/i.test(body.type) || /refresh|token.*(expired|invalid|invalid.*token)|sign in/i.test(body.message)
    if (authish) {
      throw new ApiError("refresh cookie 已失效，请重新登录", { status: 401, code: CODES.signInRequired, signIn: "expired" })
    }
    throw new ApiError("刷新订阅 token 被出口/WAF 拒绝（HTTP 403），保留现有登录；换一条代理线路后重试。", {
      status: 503,
      code: CODES.upstreamUnavailable,
      signIn: "kept",
    })
  }
  if (!response.ok) throw new ApiError(`刷新订阅 token 失败：HTTP ${response.status}`, { status: 502, code: CODES.upstreamError })
  const json = await response.json().catch(() => null)
  // 归一化 + 校验：早先 `if (!access)` 会把 "   "（全空白）与数字 12345 当合法 token 落库，
  // 结果是账号变成「空白 key 的订阅账号」——isAnonymous=false 但请求必被上游拒。
  const rawAccess = json?.access_token
  const access = typeof rawAccess === "string" ? rawAccess.replace(/^\s*bearer\s+/i, "").replace(/\s+/g, "") : ""
  if (!access) throw new ApiError("刷新响应里没有可用的 access_token（缺失、非字符串或全空白）", { status: 502, code: CODES.upstreamError })
  if (access.split(".").length !== 3) {
    throw new ApiError("刷新响应里的 access_token 不是完整 JWT，已拒绝落库（保留现有登录）", { status: 502, code: CODES.upstreamError })
  }
  const expiresIn = Number(json?.expires_in) || 14_400
  return { access, expires: Date.now() + expiresIn * 1000 }
}
