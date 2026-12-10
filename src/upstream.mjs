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
let lastChatAt = 0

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

export async function challengeManagerFor({ userAgent = UA, fetchImpl = fetch, baseUrl = "https://duck.ai" } = {}) {
  const key = `${baseUrl}|${userAgent}|${effectiveProxy()}`
  const existing = challengeManagers.get(key)
  if (existing) return existing
  const module = await challengeModule()
  const manager = new module.ChallengeManager({
    baseUrl,
    userAgent,
    fetchImpl,
    logger: { debug: () => {}, warn: () => {} },
  })
  challengeManagers.set(key, manager)
  return manager
}

export function invalidateChallenge(reason = "reset") {
  for (const manager of challengeManagers.values()) manager.invalidate(reason).catch(() => {})
}

export async function disposeChallenge() {
  const managers = [...challengeManagers.values()]
  challengeManagers.clear()
  await Promise.all(managers.map((m) => m.dispose?.().catch?.(() => {})))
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
    // 最小请求间隔：降低突发触发出口风控（418 ERR_BN_LIMIT）的概率。
    const gap = MINIMUM_GAP_MS - (Date.now() - lastChatAt)
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap))
    const lease = await manager.acquire({ reason: `chat:${model}` })
    // 第 3 次尝试是降级形态：去掉 reasoningEffort 与联网开关，只发最朴素的对话体。
    const attemptBody =
      attempt < 2 ? body : buildChatBody({ history, model, reasoningEffort: "", webSearch: false, image: false })
    let response
    try {
      lastChatAt = Date.now()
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
      signal: signal ?? AbortSignal.timeout(6_000),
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
    signal: signal ?? AbortSignal.timeout(STATUS_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const mapped = classifyUpstream(response.status, text)
    return { ok: false, status: mapped.status, code: mapped.code, message: mapped.message }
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
    signal,
  })
  if (response.status === 401 || response.status === 403) {
    throw new ApiError("refresh cookie 已失效，请重新登录", { status: 401, code: CODES.signInRequired, signIn: "expired" })
  }
  if (!response.ok) throw new ApiError(`刷新订阅 token 失败：HTTP ${response.status}`, { status: 502, code: CODES.upstreamError })
  const json = await response.json().catch(() => null)
  const access = json?.access_token
  if (!access) throw new ApiError("刷新响应里没有 access_token", { status: 502, code: CODES.upstreamError })
  const expiresIn = Number(json?.expires_in) || 14_400
  return { access, expires: Date.now() + expiresIn * 1000 }
}
