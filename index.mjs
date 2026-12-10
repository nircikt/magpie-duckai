// Duck.ai 供应商插件：匿名/订阅双通道、流式对话、生图、额度与每日签到。
import { randomUUID } from "node:crypto"

import {
  ANON_ACCESS,
  ANON_LABEL,
  CHAT_BASE,
  CHAT_TIMEOUT_MS,
  ICON,
  IMAGE_MODEL_ID,
  IMAGE_TURN_MODEL,
  PROVIDER,
  PROVIDER_NAME,
  PROVIDER_WEBSITE,
  SDK,
} from "./src/context.mjs"
import { CODES, asApiError, errorResponse } from "./src/errors.mjs"
import {
  allModelIds,
  catalogueFallback,
  catalogueStale,
  clampEffort,
  definitionFor,
  FELL_BACK,
  modelTable,
  staticTable,
} from "./src/models.mjs"
import { buildHistory, textOfContent } from "./src/history.mjs"
import { imageHistoryOf, imageResponseBody, readImageRequest } from "./src/images.mjs"
import { accountLabelOf, accessOf, normalizeToken, subscriptionMeta, subscriptionValid, statusOfAuth } from "./src/auth.mjs"
import { openChatStream, readStatus, refreshSubscriptionToken } from "./src/upstream.mjs"
import { collectFrames, collectImages, completionOf, sseResponse, streamToOpenAI } from "./src/relay.mjs"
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
  return typeof getAuth === "function" ? getAuth() : Promise.resolve(undefined)
}

export const DuckAiPlugin = async (input = {}, options = {}) => {
  // 可配置项：python 解释器路径、出站代理（默认读环境变量 HTTPS_PROXY 等）
  const pythonPath = String(options?.python || input?.magpie?.python || "").trim()
  if (pythonPath) process.env.DUCKAI_PYTHON = pythonPath
  const proxy = String(options?.proxy || input?.magpie?.proxy || "").trim()
  if (proxy) process.env.DUCKAI_PROXY = proxy

  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : fetch
  const chatBase = String(options?.chatBase || CHAT_BASE).replace(/\/+$/, "")
  const cardActions = input?.magpie?.cardActions !== false

  let catalogueInFlight = null

  const refreshCatalogue = () => {
    if (catalogueInFlight) return catalogueInFlight
    catalogueInFlight = (async () => {
      try {
        const [{ listCatalogue }, models] = await Promise.all([
          import("./src/upstream.mjs"),
          import("./src/models.mjs"),
        ])
        const payload = await listCatalogue({ statusBase: chatBase, fetchImpl })
        return models.adoptCatalogue(payload)
      } catch {
        const { markCatalogueFailure } = await import("./src/models.mjs")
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
    return modelTable({ paidIds: info.paidIds })
  }

  // 额度卡片/签到面板刷新很勤，每次都打上游 /status 会白烧配额并可能撞 429：
  // 成功缓存 60s、失败缓存 5s（与模型目录层同一套 TTL 思路）。
  const STATUS_TTL_OK_MS = 60_000
  const STATUS_TTL_FAIL_MS = 5_000
  const statusCache = new Map() // 账号维度 -> { at, status }
  const statusKeyOf = (auth) => `${accessOf(auth) || "anonymous"}|${auth?.uid ?? auth?.accountId ?? ""}`

  const cachedStatus = async (auth, info, signal) => {
    const key = statusKeyOf(auth)
    const hit = statusCache.get(key)
    if (hit) {
      const ttl = hit.status?.ok ? STATUS_TTL_OK_MS : STATUS_TTL_FAIL_MS
      if (Date.now() - hit.at < ttl) return hit.status
    }
    const status = await readStatus({
      authorization: info.anonymous ? undefined : accessOf(auth),
      chatBase,
      fetchImpl,
      signal,
    }).catch((error) => ({ ok: false, status: 503, message: String(error?.message ?? error) }))
    statusCache.set(key, { at: Date.now(), status })
    // 多账号 + 反复换代理时别把缓存撑大：只留最近 32 条。
    if (statusCache.size > 32) {
      for (const stale of [...statusCache.keys()].slice(0, statusCache.size - 32)) statusCache.delete(stale)
    }
    return status
  }

  const actions = () => [
    { id: "open-duckai", label: "打开 Duck.ai" },
    { id: "open-plans", label: "订阅与活动" },
    { id: "refresh-models", label: "刷新模型目录" },
  ]

  const relayChat = async ({ body, auth, signal }) => {
    const info = statusOf(auth)
    const wantsStream = body?.stream === true
    const includeUsage = body?.stream_options?.include_usage === true
    const rawModel = body?.model
    const definition = definitionFor(rawModel, { paidIds: info.paidIds })
    if (!definition) {
      return errorResponse(
        404,
        CODES.modelNotFound,
        `Duck.ai 没有这个模型：${String(rawModel ?? "(空)")}。可用：${allModelIds({ paidIds: info.paidIds }).join("、")}`,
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
    const { history, characters } = buildHistory(messages)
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
        webSearch,
        authorization: info.anonymous ? undefined : accessOf(auth),
        chatBase,
        fetchImpl,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal,
      })
    } catch (error) {
      const mapped = asApiError(error)
      return errorResponse(mapped.status || 503, mapped.code || CODES.upstreamUnavailable, mapped.message, {
        ...(mapped.signIn ? { "x-magpie-sign-in": mapped.signIn } : {}),
      })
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
    if (wantsStream) {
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
      return new Response(
        JSON.stringify(
          completionOf({
            id: `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
            model: modelLabel,
            created: Math.floor(Date.now() / 1000),
            content: collected.content,
            reasoning: collected.reasoning,
            promptChars: characters,
          }),
        ),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
      )
    } catch (error) {
      const mapped = asApiError(error)
      return errorResponse(mapped.status || 502, mapped.code || CODES.upstreamError, mapped.message)
    }
  }

  const relayImage = async ({ body, auth, signal }) => {
    let request
    try {
      request = readImageRequest(body)
    } catch (error) {
      const mapped = asApiError(error)
      return errorResponse(mapped.status || 400, mapped.code || CODES.invalidRequest, mapped.message)
    }
    const info = statusOf(auth)
    if (signal?.aborted) return errorResponse(499, CODES.invalidRequest, "请求已被取消")
    try {
      const upstream = await openChatStream({
        history: imageHistoryOf(request.prompt),
        model: IMAGE_TURN_MODEL,
        image: true,
        reasoningEffort: "none",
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
      const mapped = asApiError(error)
      return errorResponse(mapped.status || 502, mapped.code || CODES.upstreamError, mapped.message)
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: chatBase,
        models: staticTable(),
        website: PROVIDER_WEBSITE,
        searches: false,
      }
      cfg.provider[PROVIDER].website ??= PROVIDER_WEBSITE
      return cfg.provider[PROVIDER]
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,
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

        const table = modelTable({ paidIds: info.paidIds })
        const freeCount = Object.values(table).filter((model) => model.free).length
        const paidCount = Object.values(table).filter((model) => !model.free).length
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
                ? `模型目录已刷新（${allModelIds({ paidIds: [] }).length} 个匿名模型）`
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

            const signals = [AbortSignal.timeout(CHAT_TIMEOUT_MS)]
            if (init?.signal) signals.push(init.signal)
            if (input instanceof Request && input.signal) signals.push(input.signal)
            const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]

            try {
              return isImage ? await relayImage({ body, auth, signal }) : await relayChat({ body, auth, signal })
            } catch (error) {
              const mapped = asApiError(error)
              return errorResponse(mapped.status || 502, mapped.code || CODES.internalError, mapped.message)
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
    },
  }
}

export default DuckAiPlugin
