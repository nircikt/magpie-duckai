// Duck.ai 供应商插件：匿名/订阅双通道、流式对话、生图、额度与每日签到。
import { randomUUID } from "node:crypto"

import {
  ANON_ACCESS,
  ANON_LABEL,
  CHAT_BASE,
  CHAT_TIMEOUT_MS,
  CATALOGUE_TIMEOUT_MS,
  ICON,
  IMAGE_MODEL_ID,
  IMAGE_TURN_MODEL,
  PROVIDER,
  PROVIDER_NAME,
  PROVIDER_WEBSITE,
  SDK,
} from "./src/context.mjs"
import { CODES, asApiError, errorResponse, errorResponseOf } from "./src/errors.mjs"
import {
  allModelIds,
  catalogueFallback,
  catalogueStale,
  clampEffort,
  defaultEffort,
  definitionFor,
  FELL_BACK,
  modelTable,
  resetCatalogue,
  staticTable,
} from "./src/models.mjs"
import { buildHistory, textOfContent } from "./src/history.mjs"
import { imageHistoryOf, imageResponseBody, readImageRequest } from "./src/images.mjs"
import { accountLabelOf, accessOf, normalizeToken, subscriptionMeta, subscriptionValid, statusOfAuth } from "./src/auth.mjs"
import { openChatStream, readStatus, refreshSubscriptionToken } from "./src/upstream.mjs"
import { collectFrames, collectImages, completionOf, sseResponse, streamToOpenAI } from "./src/relay.mjs"
import { normalizeClientTools, parseToolCall, toolCallJsonResponse, toolCallSseResponse, toolInstruction } from "./src/toolbridge.mjs"
import { checkinOf } from "./src/checkin.mjs"
import { usageOf } from "./src/usage.mjs"

const NO_EXPIRY = 0

function urlOf(input) {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  if (input?.url) return String(input.url)
  return ""
}

async function bodyTextOf(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") return await new Response(body).text()
  if (body && typeof body.text === "function") return await body.text()
  if (input instanceof Request) return await input.text()
  return ""
}

function statusOf(auth) {
  return statusOfAuth(auth ?? null)
}

function activeAuth(getAuth) {
  // getAuth 抛错不能让调用方炸：usage / checkin / loader.fetch 三处都 await 它，而 loader.fetch
  // 的契约是「必须返回 Response，永不抛」。宿主把 getAuth 写成会 reject 的实现时，早先这里把
  // rejection 原样透传 → fetch 抛出 → 网关侧表现为连接被重置、无从分类（skill A1 的反面）。
  // 取不到账号时返回 undefined，交给下游 statusOfAuth(null) 走匿名路径。
  if (typeof getAuth !== "function") return Promise.resolve(undefined)
  return Promise.resolve()
    .then(() => getAuth())
    .catch(() => undefined)
}

export const DuckAiPlugin = async (input = {}, options = {}) => {
  // 可配置项：python 解释器路径、出站代理（默认读环境变量 HTTPS_PROXY 等）
  const pythonPath = String(options?.python || input?.magpie?.python || "").trim()
  if (pythonPath) process.env.DUCKAI_PYTHON = pythonPath
  const proxy = String(options?.proxy || input?.magpie?.proxy || "").trim()
  if (proxy) process.env.DUCKAI_PROXY = proxy

  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch
  const chatBase = String(options?.chatBase || CHAT_BASE).replace(/\/+$/, "")
  // 契约 §3.2：magpie?.cardActions === true 才声明 actions（同机 magpie-croli-plus 就是这个判据，
  // 且带一条 "cardActions 为 true 时才给签到按钮" 的测试）。早先写 !== false：宿主没传这个字段时
  // （实测 magpie={} 与 magpie={"cardActions":"yes"}）也会声明按钮 → 不支持卡片动作的宿主拿到
  // 一份点了没反应的按钮。
  const cardActions = input?.magpie?.cardActions === true

  let catalogueInFlight = null

  const refreshCatalogue = () => {
    if (catalogueInFlight) return catalogueInFlight
    catalogueInFlight = (async () => {
      // generation 必须在 try 外声明：早先 const 在 try 块里，catch 引用它 → 任何目录拉取失败
      // （网络失败/超时/5xx/非 JSON）都变成 ReferenceError —— markCatalogueFailure 永不执行
      // （失败退避失效 → 每次 models() 都重打 /models）、refresh-models 卡片动作直接抛错。
      // 初值 -1：连 models.mjs import 都失败时，catch 里 current !== -1 恒真 → 保守跳过失败退避。
      let generation = -1
      try {
        const [{ listCatalogue }, models] = await Promise.all([
          import("./src/upstream.mjs"),
          import("./src/models.mjs"),
        ])
        generation = models.catalogueGenerationNow()
        const payload = await listCatalogue({
          statusBase: chatBase,
          fetchImpl,
          // ensureCatalogue 只等 6.5s 就放行，但底层请求修前不带任何信号 → 一直挂着：
          // 既是孤儿请求（白占一条出口），又让 catalogueInFlight 迟迟不清空，
          // 后续所有刷新都被 `if (catalogueInFlight) return` 跳过。给它自己的截止信号。
          signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS),
        })
        // dispose 竞态：请求在途时宿主可能 off/on 掉插件（resetCatalogue 把世代 +1）。
        // 老实例的结果落在世代变化之后就必须整份丢弃 —— adoptCatalogue 把「旧目录+新时间戳」
        // 写回模块缓存、markCatalogueFailure 把失败退避也记上，都会污染新实例的首次刷新。
        if (models.catalogueGenerationNow() !== generation) return false
        const adopted = models.adoptCatalogue(payload)
        // HTTP 200 但目录空/不可解析时 adoptCatalogue 返回 false：修前这里直接 return false，
        // 失败时间戳没记 → catalogueStale 立刻又是 true，于是每次 provider.models() 都重打一遍
        // /models，每遍最坏等满 CATALOGUE_TIMEOUT_MS（和 catch 分支一样该吃 30s 退避）。
        return adopted ? true : models.markCatalogueFailure()
      } catch {
        const { markCatalogueFailure, catalogueGenerationNow } = await import("./src/models.mjs")
        if (catalogueGenerationNow() !== generation) return false
        return markCatalogueFailure()
      } finally {
        catalogueInFlight = null
      }
    })()
    return catalogueInFlight
  }

  const ensureCatalogue = async () => {
    if (!catalogueStale()) return
    let timer
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, 6_500)
      timer.unref?.()
    })
    await Promise.race([refreshCatalogue(), deadline])
    clearTimeout(timer)
  }

  const modelsFor = (auth) => {
    const info = statusOf(auth)
    return modelTable({ paidIds: info.paidIds, entitlements: info.entitlements })
  }

  // 额度卡片/签到面板刷新很勤，每次都打上游 /status 会白烧配额并可能撞 429：
  // 成功缓存 60s、失败缓存 5s（与模型目录层同一套 TTL 思路）。
  const STATUS_TTL_OK_MS = 60_000
  const STATUS_TTL_FAIL_MS = 5_000
  const statusCache = new Map() // 账号维度 -> { at, status }
  const statusInflight = new Map() // 账号维度 -> Promise（并发去重）
  const statusKeyOf = (auth) => `${accessOf(auth) || "anonymous"}|${auth?.uid ?? auth?.accountId ?? ""}`

  const cachedStatus = async (auth, info, signal) => {
    const key = statusKeyOf(auth)
    const hit = statusCache.get(key)
    if (hit) {
      const ttl = hit.status?.ok ? STATUS_TTL_OK_MS : STATUS_TTL_FAIL_MS
      if (Date.now() - hit.at < ttl) return hit.status
    }
    // 并发去重：额度卡片、签到面板、模型刷新可能同一瞬间都要 /status，早先各自打一次上游
    // （实测 3 个并发 cachedStatus → 3 次真实请求），白烧配额还容易把匿名额度撞成 429。
    const pending = statusInflight.get(key)
    if (pending) return pending
    const task = (async () => {
      const status = await readStatus({
        authorization: info.anonymous ? undefined : accessOf(auth),
        chatBase,
        fetchImpl,
        signal,
      }).catch((error) => ({ ok: false, status: 503, message: String(error?.message ?? error) }))
      // 调用方取消（signal 已 abort）不算真实失败：额度卡片关掉、签到面板换页都会 abort。
      // 早先取消照样写 statusCache（失败 TTL 5s），期间同 key 的其他 caller（signal 完好）
      // 拿到同一份假失败 → 卡片显示「读取失败」5 秒，还多打一次上游（第八轮修复）。
      if (!signal?.aborted) {
        statusCache.set(key, { at: Date.now(), status })
        // 多账号 + 反复换代理时别把缓存撑大：只留最近 32 条。
        if (statusCache.size > 32) {
          for (const stale of [...statusCache.keys()].slice(0, statusCache.size - 32)) statusCache.delete(stale)
        }
      }
      return status
    })().finally(() => statusInflight.delete(key))
    statusInflight.set(key, task)
    return task
  }

  const actions = () => [
    { id: "open-duckai", label: "打开 Duck.ai" },
    { id: "open-plans", label: "订阅与活动" },
    { id: "refresh-models", label: "刷新模型目录" },
  ]

  const relayChat = async ({ body, auth, signal }) => {
    const info = statusOf(auth)
    const wantsStream = body?.stream === true
    // include_usage 默认开：duck.ai 不说 OpenAI SSE，chunk 全是插件合成的，usage 帧出不出
    // 由插件决定。早先要求客户端显式声明（=== true），而 magpie 网关从不带 stream_options →
    // 所有流式请求的 token 记账恒为 0（实测 conc3 里 3 条流式全 in=0/out=0，同批 5 条非流式
    // 全 in=126/out=15）。显式传 false 的严格客户端仍然不发（符合 OpenAI 语义）。
    // 上游没有 max_tokens / stop / temperature / top_p / n / logprobs 这些旋钮：收到即忽略，
    // 不报错也不假装生效（README「请求参数」表逐条写明了处理）。限长只能靠提示词与上下文窗口裁剪。
    const includeUsage = body?.stream_options?.include_usage !== false
    const rawModel = body?.model
    const definition = definitionFor(rawModel, { paidIds: info.paidIds, entitlements: info.entitlements })
    if (!definition) {
      return errorResponse(
        404,
        CODES.modelNotFound,
        // 宿主会在 provider 错误前面再加一层 "Duck.ai: " 前缀，插件自己的文案再带 "Duck.ai"
        // 就成了 "Duck.ai: Duck.ai 没有这个模型：…"（实测网关 404 回包就是这个样子）。
        `没有这个模型：${String(rawModel ?? "(空)")}。可用：${allModelIds({ paidIds: info.paidIds, entitlements: info.entitlements }).join("、")}`,
      )
    }
    if (definition.id === IMAGE_MODEL_ID) {
      return errorResponse(400, CODES.invalidRequest, `图像模型请走 POST /images/generations（model 可省略）`)
    }

    const messages = Array.isArray(body?.messages) ? body.messages : []
    const hasContent = messages.some((m) => {
      const role = String(m?.role ?? "user").toLowerCase()
      if (role === "system" || role === "developer") return false
      return textOfContent(m?.content).trim().length > 0 || (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)
    })
    if (!hasContent) {
      return errorResponse(400, CODES.invalidRequest, "messages 里没有可发送的内容（全是空文本或只有 system）")
    }
    const clientTools = normalizeClientTools(body?.tools)
    const bridgeNote = toolInstruction(clientTools)
    // 工具规则走 system 轮次（buildHistory 会为它单独预留预算），**不能**追加成最后一条
    // user：预算裁剪保留最新消息，工具清单一大就会把用户当前请求整条挤掉，模型于是
    // 答非所问（这正是「读不懂上下文」的形态之一）。
    // 规则放 system 段末尾（近因位置，模型对末尾指令最敏感），不改变消息的真实先后顺序。
    const requestMessages = bridgeNote ? [...messages, { role: "system", content: bridgeNote }] : messages
    const { history, characters } = buildHistory(requestMessages)
    if (history.length === 0) {
      return errorResponse(400, CODES.invalidRequest, "messages 里没有可发送的内容（全是空文本）")
    }

    const webSearch =
      body?.web_search === true ||
      body?.tools?.some?.((tool) => tool?.type === "web_search" || tool?.function?.name === "web_search") === true
    const effort = clampEffort(definition, body?.reasoning_effort ?? body?.reasoning?.effort)

    let upstream
    try {
      upstream = await openChatStream({
        history,
        model: definition.id,
        reasoningEffort: effort,
        // 降级重试用该模型自己的默认可用档：不能留空档（实测 gpt-5.4-mini 不带档位直接 400）。
        fallbackEffort: defaultEffort(definition),
        webSearch,
        authorization: info.anonymous ? undefined : accessOf(auth),
        chatBase,
        fetchImpl,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal,
      })
    } catch (error) {
      // 统一走 errorResponseOf：signIn 头 + 429 的 Retry-After 都由它兜住（早先这里是全仓
      // 唯一带 x-magpie-sign-in 的出口，另外三处 catch 都用三参形式把 signIn 丢了）。
      return errorResponseOf(error, { status: 503, code: CODES.upstreamUnavailable })
    }

    if (signal?.aborted) {
      try {
        await upstream.body?.cancel?.()
      } catch {
        /* ignore */
      }
      return errorResponse(499, CODES.invalidRequest, "请求已被取消")
    }

    const reader = upstream.body?.getReader?.() ?? null
    let closed = false
    const onAbort = () => cancelUpstream()
    const cancelUpstream = () => {
      if (closed) return
      closed = true
      if (signal) signal.removeEventListener("abort", onAbort)
      try {
        reader?.cancel?.()
      } catch {
        /* ignore */
      }
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) {
      cancelUpstream()
      return errorResponse(499, CODES.invalidRequest, "请求已被取消")
    }

    const modelLabel = String(rawModel ?? definition.id)
    if (wantsStream && clientTools.length === 0) {
      return sseResponse(
        streamToOpenAI({
          source: (async function* () {
            if (!reader) return
            const decoder = new TextDecoder()
            try {
              for (;;) {
                const { value, done } = await reader.read()
                if (done) break
                const text = decoder.decode(value, { stream: true })
                if (text) yield text
              }
              const tail = decoder.decode()
              if (tail) yield tail
            } finally {
              cancelUpstream()
            }
          })(),
          model: modelLabel,
          promptChars: characters,
          includeUsage,
          onCancel: cancelUpstream,
          signal,
        }),
      )
    }

    try {
      const collected = await collectFrames(
        (async function* () {
          if (!reader) return
          const decoder = new TextDecoder()
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              const text = decoder.decode(value, { stream: true })
              if (text) yield text
            }
            const tail = decoder.decode()
            if (tail) yield tail
          } finally {
            cancelUpstream()
          }
        })(),
        { signal, onCancel: cancelUpstream },
      )
      if (collected.empty) {
        return errorResponse(
          502,
          CODES.upstreamError,
          "上游返回了空回答：常见于出口 IP 被风控（418/ERR_BN_LIMIT）或当日额度用尽。换一条代理线路，或稍后重试。",
        )
      }
      const action = clientTools.length ? parseToolCall(collected.content, clientTools) : null
      if (action) {
        const responseArgs = { model: modelLabel, action, usage: completionOf({
          id: `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
          model: modelLabel,
          created: Math.floor(Date.now() / 1000),
          content: collected.content,
          reasoning: collected.reasoning,
          promptChars: characters,
          finishReason: "tool_calls",
        }).usage }
        return wantsStream ? toolCallSseResponse(responseArgs) : toolCallJsonResponse(responseArgs)
      }
      if (wantsStream) {
        const source = (async function* () {
          if (collected.reasoning) yield JSON.stringify({ role: "reasoning", text: collected.reasoning })
          if (collected.content) yield JSON.stringify({ role: "assistant", content: collected.content })
          yield "[DONE]"
        })()
        return sseResponse(streamToOpenAI({ source, model: modelLabel, promptChars: characters, includeUsage }))
      }
      return new Response(
        JSON.stringify(
          completionOf({
            id: `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
            model: modelLabel,
            created: Math.floor(Date.now() / 1000),
            content: collected.content,
            reasoning: collected.reasoning,
            promptChars: characters,
            // 上游自报 [LIMIT_CONVERSATION:...] 时 collectFrames 给 "length"：这轮被限额截断，
            // 报 "stop" 等于把截断的回答当完整回答交付（早先该标记被静默剥掉、恒 "stop"）。
            finishReason: collected.finishReason,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
      )
    } catch (error) {
      // 正文聚合阶段的错误同样要带 signIn 头：早先这里用三参 errorResponse，
      // 同一个「登录已失效」在握手阶段能标记账号、在正文阶段不能。
      return errorResponseOf(error, { status: 502, code: CODES.upstreamError })
    }
  }

  const relayImage = async ({ body, auth, signal }) => {
    let request
    try {
      request = readImageRequest(body)
    } catch (error) {
      return errorResponseOf(error, { status: 400, code: CODES.invalidRequest })
    }
    const info = statusOf(auth)
    // model 必须校验：早先 readImageRequest 把 model 解出来却从来不用（下面硬写
    // IMAGE_TURN_MODEL），于是 /images/generations 对任意 model 都照单全收 —— 实测
    // model:"no-such-model" → 接受、model:"duckai/gpt-6-luna" → 接受，而 chat 端点对未知
    // model 回 404：两个端点契约不一致，客户端拼错模型名会静默拿到另一个模型的结果。
    const wantedImageModel = String(request.model ?? "").trim()
    if (wantedImageModel && wantedImageModel !== IMAGE_MODEL_ID) {
      return errorResponse(
        404,
        CODES.modelNotFound,
        `不提供这个生图模型：${wantedImageModel}。可用：${IMAGE_MODEL_ID}（model 可省略）`,
      )
    }
    if (signal?.aborted) return errorResponse(499, CODES.invalidRequest, "请求已被取消")
    try {
      const upstream = await openChatStream({
        history: imageHistoryOf(request.prompt),
        model: IMAGE_TURN_MODEL,
        image: true,
        reasoningEffort: "none",
        fallbackEffort: "none",
        authorization: info.anonymous ? undefined : accessOf(auth),
        chatBase,
        fetchImpl,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal,
      })
      const reader = upstream.body?.getReader?.() ?? null
      let closed = false
      const onAbort = () => cancelUpstream()
      const cancelUpstream = () => {
        if (closed) return
        closed = true
        if (signal) signal.removeEventListener("abort", onAbort)
        try {
          reader?.cancel?.()
        } catch {
          /* ignore */
        }
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) {
        cancelUpstream()
        return errorResponse(499, CODES.invalidRequest, "请求已被取消")
      }
      const collected = await collectImages(
        (async function* () {
          if (!reader) return
          const decoder = new TextDecoder()
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              const text = decoder.decode(value, { stream: true })
              if (text) yield text
            }
            const tail = decoder.decode()
            if (tail) yield tail
          } finally {
            cancelUpstream()
          }
        })(),
        { signal, onCancel: cancelUpstream },
      )
      if (collected.images.length === 0) {
        return errorResponse(
          502,
          CODES.upstreamError,
          `上游这一轮没有给出图像${collected.text ? `：${collected.text.slice(0, 200)}` : ""}。可以再发一次，或换 gpt-6-luna。`,
        )
      }
      return new Response(
        JSON.stringify(imageResponseBody({ created: Math.floor(Date.now() / 1000), images: collected.images, prompt: request.prompt })),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
      )
    } catch (error) {
      return errorResponseOf(error, { status: 502, code: CODES.upstreamError })
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // 逐字段 ??=：早先整对象 ??=，宿主里已存在一份「老版本插件写的残缺条目」时
      // （例如只有 website），name/api/models 永远补不回来 → 卡片没名字、目录空。
      // 逐字段既保持幂等（已有值不改写），又能补齐缺失项。
      const entry = (cfg.provider[PROVIDER] ??= {})
      entry.name ??= PROVIDER_NAME
      entry.npm ??= SDK
      entry.api ??= chatBase
      entry.models ??= staticTable()
      entry.website ??= PROVIDER_WEBSITE
      entry.searches ??= false
      // 契约里 config(cfg) 的返回值是 void（官方模板的 config 也没有 return）。早先这里
      // return cfg.provider[PROVIDER]：当前宿主忽略返回值（实测 7 models 正常），但未来版本
      // 若写成 cfg = await config(cfg)，整个 provider 对象就会被当成新配置。删掉零成本。
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      // 真并行（第二十三轮）：transport 层已是每出口 2-worker 池（POOL_SIZE=2），
      // 宿主并发与池对齐才有意义 —— 单改这里而池为 1 只会把并行变成排队。
      // 挑战链 mutex 保证滚动挑战协议在并行下仍然正确；429 由退避兜底。回滚改回 1。
      maxConcurrency: 2,
      refreshLead: 10 * 60 * 1000,

      methods: [
        {
          type: "oauth",
          label: "免登录 · 直接启用",
          async authorize() {
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions:
                "匿名通道不需要账号，也不需要 API key；点继续即可启用。重复添加可以建多个匿名账号，配合不同代理分散出口额度。",
              async callback() {
                return {
                  type: "success",
                  key: ANON_ACCESS,
                  refresh: "",
                  expires: NO_EXPIRY,
                  accountId: `${ANON_LABEL} ${randomUUID().slice(0, 4).toUpperCase()}`,
                  uid: `duckai-anon-${randomUUID().slice(0, 8)}`,
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "订阅账号 · Token 登录",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message:
                "duck.ai 的 access token（登录 duck.ai 后在 DevTools → Network 找 /duckchat/v1/ 请求的 Authorization: Bearer，复制 JWT 部分）",
              validate: (value) =>
                normalizeToken(value).split(".").length === 3 ? undefined : "需要形如 xxx.yyy.zzz 的完整 JWT（可连 Bearer 一起粘贴，会自动清理）",
            },
            {
              type: "password",
              key: "refreshCookie",
              message: "ddg_auth_refresh_token cookie（可选；填了就能自动续期，不用 4 小时换一次）",
            },
          ],
          async authorize(inputs = {}) {
            // 归一化：剥 "Bearer " 前缀、去掉折行带进来的换行/空格，只留裸 JWT。
            const token = normalizeToken(inputs.accessToken)
            const meta = subscriptionMeta(token)
            if (!subscriptionValid(meta)) {
              return { type: "failed", error: "token 无效、已过期，或不含 Duck.ai Plus/Pro 权益" }
            }
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: `已识别 ${meta.email || "订阅账号"}（${meta.entitlements.join(" / ")}）：付费模型已解锁。`,
              async callback() {
                return {
                  type: "success",
                  key: token,
                  refresh: String(inputs.refreshCookie ?? "").trim(),
                  expires: meta.expires,
                  accountId: meta.accountId,
                  uid: `duckai-sub-${meta.email || randomUUID().slice(0, 8)}`,
                  metadata: { plan: meta.plan },
                }
              },
            }
          },
        },
      ],

      async refresh(auth) {
        const cookie = String(auth?.refresh ?? "").trim()
        if (!cookie) return undefined
        try {
          const refreshed = await refreshSubscriptionToken(cookie, { fetchImpl })
          // 合并回宿主：升级为顶层 key（BUG#3），旧 access 由读取层 key??access 兼容。
          return { key: refreshed.access, expires: refreshed.expires }
        } catch (error) {
          // 续期失败 ≠ 账号坏（A5/A6）：只有终局鉴权拒绝才标 expired 让宿主 lapse；
          // 网络/代理死、超时、上游 5xx、WAF 403 一律保留旧 token（返回 undefined，
          // 宿主下个 refreshLead 再试）。早先这里裸抛 TypeError/502，会让宿主误判
          // 账号状态或停掉续期调度——一次代理抖动就把仍有效的订阅账号打成失效。
          if (error?.signIn === "expired") throw error
          return undefined
        }
      },

      async usage(getAuth, _provider, { signal } = {}) {
        const auth = await activeAuth(getAuth)
        const info = statusOf(auth)
        const status = await cachedStatus(auth, info, signal)

        const table = modelTable({ paidIds: info.paidIds, entitlements: info.entitlements })
        // 生图模型不是对话模型：修前它被算进 freeCount（IMAGE_MODEL_DEF 的 tier 是 "free"），
        // 于是额度卡片报「6 个免费模型」而实际列出来 7 个 —— 数字和文案对不上。
        const chatModels = Object.entries(table).filter(([id]) => id !== IMAGE_MODEL_ID).map(([, model]) => model)
        const freeCount = chatModels.filter((model) => model.free).length
        const paidCount = chatModels.filter((model) => !model.free).length
        return {
          ...usageOf({
            auth: { ...info, label: accountLabelOf(auth) || info.label, expires: auth?.expires ?? 0 },
            status,
            plan: info.plan,
            paidModelCount: paidCount,
            freeModelCount: freeCount,
          }),
          ...(cardActions ? { actions: actions() } : {}),
        }
      },

      async checkin(getAuth, _provider, { signal } = {}) {
        const auth = await activeAuth(getAuth)
        const info = statusOf(auth)
        const status = await cachedStatus(auth, info, signal)
        return checkinOf({ auth, status })
      },

      async action(_getAuth, _provider, { id } = {}) {
        switch (id) {
          case "open-duckai":
            return { url: "https://duck.ai/chat" }
          case "open-plans":
            return { url: "https://duckduckgo.com/pro" }
          case "refresh-models": {
            const ok = await refreshCatalogue()
            return {
              message: ok
                // 与额度卡片同口径：allModelIds 含生图模型（修前这里报 7、卡片报 6，两处数字打架）。
                ? `模型目录已刷新（${allModelIds({ paidIds: [] }).filter((id) => id !== IMAGE_MODEL_ID).length} 个匿名对话模型）`
                : "刷新失败：读不到上游目录，稍后再试",
            }
          }
          default:
            return { message: "未知操作" }
        }
      },

      async loader(getAuth) {
        return {
          baseURL: `${chatBase}/v1`,
          apiKey: "",
          headers: {},
          async fetch(input, init) {
            // 契约：loader.fetch 必须返回 Response，永不抛。整个函数体包一层兜底，
            // 任何一处意外异常都变成 502 JSON（早先只有 relay 调用被 try 包住，
            // modelsFor / AbortSignal 这类前置步骤一抛就直接冲出 fetch）。
            try {
              const auth = await activeAuth(getAuth)
              const url = urlOf(input)
              const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
              let pathname = url
              try {
                pathname = new URL(url).pathname
              } catch {
                /* keep raw */
              }

              if (method === "GET" && /\/models\/?$/.test(pathname)) {
                const table = modelsFor(auth)
                return new Response(
                  JSON.stringify({
                    object: "list",
                    data: Object.values(table).map((model) => ({
                      id: model.id,
                      object: "model",
                      created: 0,
                      owned_by: PROVIDER,
                      name: model.name,
                    })),
                  }),
                  { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
                )
              }

              const isChat = method === "POST" && /\/chat\/completions\/?$/.test(pathname)
              const isImage = method === "POST" && /\/images\/generations\/?$/.test(pathname)
              if (!isChat && !isImage) {
                // OpenAI models.retrieve：GET /v1/models/{id}。早先一律落到 501（只实现列表），
                // 直连 loader 的 OpenAI 客户端 models.retrieve() 拿不到模型对象（第十八轮实测
                // GET /v1/models/gpt-6-luna → 501 not_implemented）。网关侧虽自答此路由，插件作为
                // OpenAI 兼容面仍应补齐。id 可能带斜杠（duckai/gpt-6-luna、tinfoil/gpt-oss-120b），
                // 取 /models/ 之后整段；剥 duckai/ 前缀后查表（与 definitionFor 同一归一化）。
                const single = method === "GET" ? pathname.match(/\/models\/(.+)$/) : null
                if (single) {
                  let rawId = single[1].replace(/\/$/, "")
                  try {
                    rawId = decodeURIComponent(rawId)
                  } catch {
                    /* keep raw */
                  }
                  const bare = rawId.replace(/^(?:duckai|duck\.ai|duckduckgo)\//i, "")
                  const table = modelsFor(auth)
                  const model = table[bare] ?? table[rawId]
                  if (!model) {
                    return errorResponse(404, CODES.modelNotFound, `没有这个模型：${rawId}。可用：${Object.keys(table).join("、")}`)
                  }
                  return new Response(
                    JSON.stringify({ id: model.id, object: "model", created: 0, owned_by: PROVIDER, name: model.name }),
                    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
                  )
                }
                return errorResponse(
                  501,
                  CODES.notImplemented,
                  `本插件只实现 /chat/completions、/images/generations 与 /models；收到 ${method} ${pathname}`,
                )
              }

              let body
              try {
                const raw = await bodyTextOf(input, init)
                body = raw ? JSON.parse(raw) : {}
              } catch {
                return errorResponse(400, CODES.invalidRequest, "请求体不是合法 JSON")
              }

              // AbortSignal.any 是 Node 20.3+ 的能力；老宿主上没有它，早先无条件调用会
              // TypeError: AbortSignal.any is not a function → 冲出 fetch。降级时优先保住
              // 调用方的取消信号（用户点停止必须立刻生效），插件自己的超时由 openChatStream
              // 的 timeoutMs 兜住。
              const timeoutSignal = AbortSignal.timeout(CHAT_TIMEOUT_MS)
              const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
              const signal = callerSignal
                ? typeof AbortSignal.any === "function"
                  ? AbortSignal.any([timeoutSignal, callerSignal])
                  : callerSignal
                : timeoutSignal

              return isImage ? await relayImage({ body, auth, signal }) : await relayChat({ body, auth, signal })
            } catch (error) {
              return errorResponseOf(error, { status: 502, code: CODES.internalError })
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        await ensureCatalogue()
        const table = modelsFor(auth)
        // 目录刷新失败（仍 stale）→ 标记兜底，宿主据此知道这不是真实 live 目录。
        if (catalogueFallback()) table[FELL_BACK] = true
        return table
      },
    },

    async dispose() {
      const { closeTransport } = await import("./src/cffi-transport.mjs").catch(() => ({}))
      closeTransport?.()
      const { disposeChallenge } = await import("./src/upstream.mjs").catch(() => ({}))
      await disposeChallenge?.()
      // 目录缓存也要清：dispose 之后宿主可能重新构造插件（off/on、改配置），
      // 早先模块级 catalogue 会带着旧时间戳活下来 → 新实例误判「目录还新鲜」而不刷新。
      resetCatalogue?.()
      statusCache.clear()
      statusInflight.clear()
    },
  }
}
