// 上游请求：挑战链 + 指纹传输 + 目录/状态/续期。
import { randomUUID } from "node:crypto"

import {
  CATALOGUE_TIMEOUT_MS,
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
import { decodeJwtPayload } from "./auth.mjs"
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

// 取消 vs 上游超时：AbortSignal.timeout 触发时 reason.name === "TimeoutError"，那是插件自己的
// 预算到期（CHAT_TIMEOUT_MS），必须报 504 upstream_timeout；只有调用方主动 abort 才是 499。
// 早先三处都只判 signal?.aborted，于是上游超时被记成「请求已被取消」→ 网关不重试、账本记 canceled
// （BUG #165 里 status:499 ms:119950 fail:"canceled"：挂死是真的，但分类是这里错的）。
function isTimeoutAbort(signal) {
  return Boolean(signal?.aborted) && signal?.reason?.name === "TimeoutError"
}

export function cancelError(signal) {
  if (isTimeoutAbort(signal)) {
    return new ApiError(`等待上游超时：${String(signal?.reason?.message ?? "").slice(0, 160)}`, {
      status: 504,
      code: CODES.upstreamTimeout,
    })
  }
  return new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
}

// 挑战租约失败的映射。manager.acquire() 打的是 /duckchat/v1/status —— 匿名挑战端点，请求里
// 根本不带账号 authorization，所以它的任何状态都不得让宿主标记账号登录失效。
// 早先 acquire() 在 try 之外，ChallengeError（有 .status/.type、没有 .code）裸抛出去：
// 挑战端点的 401 被宿主当成「这个账号失效」而摘号；429 退化成 code=upstream_error 的英文体
// （无 creditWords/brokeWords → 网关判 failRate 指数重试 again=1000/2000/4000 挂死 30–50s）；
// 418 裸传（宿主不认识的状态码）；网络失败给 502 而不是 503+kept。
function challengeLeaseError(error, signal) {
  if (signal?.aborted) return cancelError(signal)
  // BUG #257：传输层已经分好类的「取消 / 超时」必须原样带出去，不能再降级成 503。
  // 实测（tests/audit-round22.test.mjs，注入 fetchImpl 抛 ApiError(499)）：修前
  //   chatCalls=2 → status=503 upstream_unavailable "连不上挑战端点（网络或代理不可用）：请求已被取消"
  // 而路由日志里对应的是真实事故形态
  //   {"id":"duckai","status":503,"ms":5601,"again":1000,"error":"Duck.ai: 连不上上游：请求已被取消"}
  // 三条 503 各自带来 again=1000/2000 的网关重试 —— 用户点了停止，插件回一个「上游不可用」，
  // 网关按 failRate 指数退避又发了两轮，白烧额度也白占一条 maxConcurrency=1 的出口。
  // skill §4「499 是用户取消，别当失败」+ §8 A1「错误路径必须以真实状态码抛出」。
  const passthrough = Number(error?.status)
  if (passthrough === 499 || passthrough === 504) {
    return new ApiError(String(error?.message ?? "挑战请求被中断").slice(0, 200), {
      status: passthrough,
      code: passthrough === 499 ? CODES.invalidRequest : CODES.upstreamTimeout,
      // 取消不是账号问题，也绝不能让宿主把账号标失效。
      signIn: "kept",
    })
  }
  // 本地求解类失败（jsdom 挂 / 非法 base64 / 结果缺失 / 版本解析失败）不是「上游不可用、重试就好」：
  // 早先 ChallengeError 的默认 status 502 落到下面的兜底 → 503+upstream，网关无限重试、
  // 每次重试再跑一遍注定失败的求解，运维看到的还是「上游不可用」（第十轮按 type 分流 fail-fast）。
  const localType = String(error?.type ?? "")
  if (/^challenge_(solve_failed|decode_failed|result_invalid|version_)/.test(localType) || localType === "timeout") {
    return new ApiError(`挑战求解失败（${localType}）：${String(error?.message ?? "").slice(0, 160)}。这是插件侧环境问题，不是上游不可用；重试通常无效，请检查 python/jsdom 环境或更新插件。`, {
      status: 500,
      code: CODES.challengeFailed,
      signIn: "kept",
    })
  }
  const status = Number(error?.status) || 0
  const body = typeof error?.body === "string" ? error.body : ""
  // 传输层失败（代理没开 / DNS / 连接被重置）走 challenge.mjs 的 network_error：这次**根本没有 HTTP
  // 响应**，`status: 502` 只是 ChallengeError 的默认值。早先它落进下面的 status>=400 分支，被当成
  // 「上游答了 502 但正文为空」→ 文案退化成通用句「上游暂时不可用（HTTP 502）」，真实原因
  // （curl: (7) Failed to connect ... Could not connect to server）整段丢掉：用户看着「上游不可用」
  // 去怪 duck.ai，实际是自己 Clash 没开（第十七轮实测，见 KNOWN_ISSUES #222）。
  if (localType === "network_error") {
    const detail = String(error?.message ?? error)
      .replace(/^request to \S+ failed:\s*/, "")
      .slice(0, 220)
    return new ApiError(`连不上挑战端点（网络或代理不可用）：${detail}`, {
      status: 503,
      code: CODES.upstreamUnavailable,
      signIn: "kept",
    })
  }
  if (status === 429 || status === 418) return apiErrorFromUpstream(status, body)
  if (status === 401 || status === 403) {
    return new ApiError(
      // 宿主会再拼一层 "Duck.ai: " 前缀，插件文案不带自己的前缀（第八轮）。
      `挑战端点拒绝了请求（HTTP ${status}）：${String(body || error?.message || "").slice(0, 160)}`,
      { status: 502, code: CODES.challengeFailed, signIn: "kept" },
    )
  }
  if (status >= 400) return apiErrorFromUpstream(status, body)
  return new ApiError(`连不上挑战端点：${String(error?.message ?? error).slice(0, 160)}`, {
    status: 503,
    code: CODES.upstreamUnavailable,
    signIn: "kept",
  })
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

// 目录/状态/续期三条通道的出口一致性（第十轮）：早先只有挑战 GET 被 challengeFetchFor 包装，
// listCatalogue / readStatus / refreshSubscriptionToken 裸用宿主 fetchImpl —— 设置了代理的环境里
// chat/挑战走代理出口，这三条走直连：模型目录 403/超时 → 恒走静态表；额度卡片永远「读取失败」；
// 最严重是订阅续期失败 → 401 分支把仍有权益的账号标 expired 摘号，且 refresh cookie 从另一个
// IP 发出本身就是风控特征。无代理环境保持原 fetchImpl（零行为变化）。
function plainFetchFor(fetchImpl, timeoutMs) {
  const exit = effectiveProxy()
  if (!exit) return fetchImpl
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "")
    return cffiFetch({
      url,
      method: String(init.method ?? "GET").toUpperCase(),
      headers: init.headers,
      body: init.body,
      timeoutMs,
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

// 串行化「取请求间隔」这一段：并发 openChatStream 不能同时看到同一个 lastChatAt 而一起冲出去。
// 只负责等待，**不打点**：打点由 markChatSent() 在真正发出 chat POST 之前一秒内完成。
// 第十一轮：早先把 lastChatAt = Date.now() 写在这里，而本函数返回后还要 await manager.acquire()
// （挑战 GET + jsdom 求解，实测可达数秒）。于是「间隔」量的是 acquire 之前的时间点，
// 两次真实 POST 的间隔可能只有 acquire 的耗时（比如 800ms < MINIMUM_GAP_MS）→ 上游最小间隔
// 形同虚设，撞 429/418；反过来 acquire 失败（挑战 418）时又白烧一个间隔槽。
async function takeChatGap(signal) {
  const run = gapChain.then(async () => {
    if (signal?.aborted) throw cancelError(signal)
    const gap = MINIMUM_GAP_MS - (Date.now() - lastChatAt)
    if (gap > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener("abort", onAbort)
          resolve()
        }, gap)
        const onAbort = () => {
          clearTimeout(timer)
          // 与 cancelErrorOf/cffi-transport 同一规则：TimeoutError → 504，用户取消 → 499。
          // 早先三处内联 499 不看 reason —— CHAT_TIMEOUT_MS 预算在排队/等待窗内到期时，
          // 插件自己的预算超时被记成用户取消（BUG #165 的 499 误分类在同文件的漏网处，第十轮）。
          reject(cancelError(signal))
        }
        if (signal) {
          if (signal.aborted) onAbort()
          else signal.addEventListener("abort", onAbort, { once: true })
        }
      })
    }
    if (signal?.aborted) throw cancelError(signal)
  })
  gapChain = run.catch(() => {})
  return run
}

// 真正发出的那一刻才记间隔基准（紧挨着 sendChat，见 openChatStream）。
function markChatSent() {
  lastChatAt = Date.now()
}

// 400 是否值得降级重试：上游 400 常带空体（实测 gpt-5.4-mini + 不属于本账号的
// medium 档 → 400 + 空体，2/2 复现），只认 ERR_BAD_REQUEST 时降级形态永远不可达。
export function shouldRetryBadRequest(status, upstreamType, attempt) {
  if (status !== 400) return false
  if (attempt >= 2) return false
  return upstreamType === "ERR_BAD_REQUEST" || !upstreamType
}

// chat：取挑战 → 发请求 → 提交滚动挑战；418 ERR_CHALLENGE 自动换新挑战重试一次。
export async function openChatStream({
  history,
  model,
  reasoningEffort = "",
  // 降级形态用的档位：调用方（index.mjs）传该模型的默认可用档。
  // 不能直接「去掉档位字段」——实测 gpt-5.4-mini 不带档位字段时上游按更高档处理，
  // 直接 400（`reasoningEffort: ""` → 400，2/2），而 `"none"` → 200。也就是说
  // 降级体的「最朴素」必须是「该模型能接受的最朴素档」，不是「没有档」。
  fallbackEffort = "",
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
    if (signal?.aborted) throw cancelError(signal)
    // 最小请求间隔：串行取槽，避免并发请求同时绕过 MINIMUM_GAP_MS。
    await takeChatGap(signal)
    // acquire() 必须映射后再抛：见 challengeLeaseError 注释（挑战端点不带账号凭据）。
    let lease
    try {
      lease = await manager.acquire({ reason: `chat:${model}`, signal })
    } catch (error) {
      throw challengeLeaseError(error, signal)
    }
    // 第 3 次尝试是降级形态：换成该模型的默认可用档（不是「去掉档位」，见 fallbackEffort 注释），
    // 并关掉联网开关，只发最朴素的对话体。
    // 生图请求的降级必须保留 image 标志：早先降级成 image:false → 上游只能产文本 →
    // collectImages 必空 → 必然 502「没有给出图像」，白烧一次挑战与间隔（第十轮）。
    const attemptBody =
      attempt < 2
        ? body
        : buildChatBody({
            history,
            model,
            reasoningEffort: String(fallbackEffort ?? ""),
            webSearch: false,
            image,
          })
    let response
    try {
      // 间隔基准在「真要发」的这一刻才打点（见 takeChatGap 注释）：acquire 耗时与失败都不算。
      markChatSent()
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
      if (signal?.aborted) throw cancelError(signal)
      // BUG #257（同一条错误的第二个降级点）：传输层抛出来的 ApiError 已经分好类了
      // （499 用户取消 / 504 传输超时 / 502 传输串线或元数据异常），这里一律重包成
      // 503 upstream_unavailable 会把 499 变成「可重试」——网关据此又发两轮，
      // 实测路由日志 {"status":503,"again":1000,"error":"...请求已被取消"}。原样透传。
      const transportStatus = Number(error?.status)
      if (transportStatus === 499 || transportStatus === 504 || transportStatus === 502) {
        throw new ApiError(String(error?.message ?? "上游请求被中断").slice(0, 200), {
          status: transportStatus,
          code: error?.code || (transportStatus === 502 ? CODES.upstreamError : CODES.upstreamTimeout),
          retryHint: String(error?.retryHint ?? ""),
          signIn: transportStatus === 499 ? "kept" : String(error?.signIn ?? ""),
        })
      }
      throw new ApiError(`连不上上游：${String(error?.message ?? error).slice(0, 200)}`, {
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
    // 早先门槛 attempt === 1：独立 400（没先吃 418）永远立即抛出，降级体不可达；
    // 放宽为 attempt < 2 —— 400@0 也进重试（attempt 1 同形再试一次，attempt 2 走降级形态）。
    // 「空体 400 也算」的理由见 shouldRetryBadRequest 注释：降级体（去掉 effort 与联网）
    // 本就是为「形状/档位不合规」准备的，而这类 400 恰恰不带 type。
    const retryBadRequest = shouldRetryBadRequest(response.status, upstreamType, attempt)
    if (retryChallenge) {
      await manager.invalidate("chat:418").catch(() => {})
      lastFailure = mapped
      continue
    }
    if (retryBadRequest) {
      lastFailure = mapped
      continue
    }
    // retryHint 必须带出去：宿主/网关据此判 fail-fast（exhausted）还是可重试（rate-limited /
    // client-rejected）。早先这一跳只传 status/code/signIn，classifyUpstream 算好的 retryHint
    // 被丢掉，于是 index.mjs 拿到的 mapped.retryHint 永远是空串（429 也就永远给不出 Retry-After）。
    throw new ApiError(mapped.message, {
      status: mapped.status,
      code: mapped.code,
      retryHint: mapped.retryHint ?? "",
      signIn: mapped.signIn ?? "",
    })
  }
  throw new ApiError(lastFailure?.message ?? "上游连续拒绝请求", {
    status: lastFailure?.status ?? 502,
    code: lastFailure?.code ?? CODES.challengeFailed,
    retryHint: lastFailure?.retryHint ?? "",
    // 跨路径口径一致（O1）：上面单次失败的重抛带 signIn，连续失败的兜底也必须带。
    // 当前可重试路径（400/418）的 signIn 恒为空、无实际差异，但将来若扩大重试范围
    // （如 403 authish），漏传会把「登录失效」静默降级成普通上游错误。
    signIn: lastFailure?.signIn ?? "",
  })
}

// 离线回归测试注入用（takeChatGap 的 499/504 分类、challengeLeaseError 的本地失败分流）。
export const __testables = { takeChatGap, challengeLeaseError, markChatSent, gapSnapshot: () => lastChatAt }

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
  const plainFetch = plainFetchFor(fetchImpl, CATALOGUE_TIMEOUT_MS)
  let response
  try {
    response = await plainFetch(`${String(statusBase).replace(/\/+$/, "")}${MODELS_PATH}`, {
      headers: CATALOGUE_HEADERS,
      // 与 transport 侧超时同源：早先这里硬写 6_000，改 context 的预算时两处会漂移（第十二轮）。
      signal: withTimeout(signal, CATALOGUE_TIMEOUT_MS),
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
  const plainFetch = plainFetchFor(fetchImpl, STATUS_TIMEOUT_MS)
  const response = await plainFetch(`${String(chatBase).replace(/\/+$/, "")}${STATUS_PATH}`, {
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
  const plainFetch = plainFetchFor(fetchImpl, 15_000)
  const response = await plainFetch(QUACK_TOKEN_URL, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": UA, cookie: header, referer: "https://duck.ai/" },
    signal: withTimeout(signal, 15_000),
  })
  if (response.status === 401) {
    throw new ApiError("refresh cookie 已失效，请重新登录", { status: 401, code: CODES.signInRequired, signIn: "expired" })
  }
  if (response.status === 403) {
    // 403 不一定是凭据失效：出口 WAF/地区限制也回 403（多为 HTML）。判据必须与 classifyUpstream
    // 同源。这里曾自己写了一条泛化正则去匹配 message：
    //   /refresh|token.*(expired|invalid|invalid.*token)|sign in/i
    // 而 message 对非 JSON 响应是整段 HTML 原文（errors.mjs 取前 400 字符）：CF 拦截页的
    // <meta http-equiv="refresh">、"please refresh the page"、ERR_RATE_LIMIT 的 "refresh later"、
    // ERR_COUNTRY_NOT_SUPPORTED 文案里的 "sign in" 全部命中；type 那半边 /AUTH|TOKEN|SIGN|UNAUTHOR/i
    // 同样漏（ERR_TOKEN_LIMIT 含 TOKEN、ERR_SIGNATURE_INVALID 含 SIGN）。实测 6 种 body 全被误判成
    // 401+expired，而同一个 body 交给 classifyUpstream 判得全对（503 kept / 429 / 403 country）
    // ——一次 WAF 抖动就能打死有效订阅账号（skill 铁律 7 / battle-tested A5 明文禁止的泛化正则）。
    const text = await response.text().catch(() => "")
    const mapped = classifyUpstream(403, text)
    if (mapped.signIn === "expired") {
      throw new ApiError("refresh cookie 已失效，请重新登录", { status: 401, code: CODES.signInRequired, signIn: "expired" })
    }
    // 其余一律保留现有登录：限流体给 429（让网关 fail-fast，而不是按 failRate 指数重试），
    // 别的（WAF/地区/未知）给 503+kept，宿主 30s 后再试。
    const limited = mapped.status === 429
    throw new ApiError(
      limited
        ? `刷新订阅 token 被上游限流（HTTP 403）：${mapped.message}`
        : `刷新订阅 token 被出口/WAF 拒绝（HTTP 403），保留现有登录；换一条代理线路后重试。${mapped.message}`,
      {
        status: limited ? 429 : 503,
        code: limited ? CODES.rateLimited : CODES.upstreamUnavailable,
        retryHint: mapped.retryHint ?? (limited ? "rate-limited" : "upstream"),
        signIn: "kept",
      },
    )
  }
  if (!response.ok) {
    // 早先兜底把 429/5xx 一律压成 502 upstreamError：429 丢掉限流语义（无 retryHint → 网关按
    // failRate 指数重试 30–50s 挂死，正是 errors.mjs 注释批判的路径）；5xx 应 503+upstream；
    // 上游原因也不读。改为读 body 走 classifyUpstream 同源分类，401/403 特判保持不变（第十轮）。
    const text = await response.text().catch(() => "")
    const mapped = classifyUpstream(response.status, text)
    throw new ApiError(mapped.message || `刷新订阅 token 失败：HTTP ${response.status}`, {
      status: response.status,
      code: mapped.code,
      retryHint: mapped.retryHint ?? "",
      signIn: response.status === 401 ? "expired" : (mapped.signIn ?? ""),
    })
  }
  const json = await response.json().catch(() => null)
  // 归一化 + 校验：早先 `if (!access)` 会把 "   "（全空白）与数字 12345 当合法 token 落库，
  // 结果是账号变成「空白 key 的订阅账号」——isAnonymous=false 但请求必被上游拒。
  const rawAccess = json?.access_token
  const access = typeof rawAccess === "string" ? rawAccess.replace(/^\s*bearer\s+/i, "").replace(/\s+/g, "") : ""
  if (!access) throw new ApiError("刷新响应里没有可用的 access_token（缺失、非字符串或全空白）", { status: 502, code: CODES.upstreamError })
  if (access.split(".").length !== 3) {
    throw new ApiError("刷新响应里的 access_token 不是完整 JWT，已拒绝落库（保留现有登录）", { status: 502, code: CODES.upstreamError })
  }
  const expires = expiresAtForRefresh(json, access)
  return { access, expires }
}

/**
 * 刷新响应的过期时刻（毫秒）。
 * 旧写法 `Number(json?.expires_in) || 14_400`：负数给出已经过期的时刻 →
 * 每次请求都判「需要刷新」→ 刷新风暴并可能被上游按异常流量风控；超大值
 * （`1e12`、`"99999999999"`）把过期推到几十年后 → 永不刷新，最后硬 401。
 * 现在：优先信 JWT 自己的 exp，其次读 expires_in，并钳在 [60s, 7d]。
 */
export function expiresAtForRefresh(json, access) {
  const now = Date.now()
  const MIN_MS = 60_000
  const MAX_MS = 7 * 24 * 3600_000
  const DEFAULT_MS = 14_400_000
  const clamp = (ms) => Math.min(now + MAX_MS, Math.max(now + MIN_MS, ms))

  const jwtExp = Number(decodeJwtPayload(access)?.exp) * 1000
  if (Number.isFinite(jwtExp) && jwtExp > now) return clamp(jwtExp)

  const raw = json?.expires_in
  const seconds = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN
  if (Number.isFinite(seconds) && seconds > 0) return clamp(now + seconds * 1000)
  return clamp(now + DEFAULT_MS)
}
