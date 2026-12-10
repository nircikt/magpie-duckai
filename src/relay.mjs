// duck.ai SSE → OpenAI chat.completion(.chunk)；顺带解析图像帧。
import { randomUUID } from "node:crypto"
import { ApiError, CODES, errorFrame, errorFromFrame } from "./errors.mjs"

const CONTROL_MARKER =
  /\[(?:PING|DONE|LIMIT_CONVERSATION(?::[^\]]*)?|CHAT_TITLE(?::[^\]]*)?|FIXED_COST_WINDOW_USAGE(?::[^\]]*)?|SUMMARY_REFRESH_HINT(?::[^\]]*)?)\]/g

const EMPTY_ANSWER = "（Duck.ai 上游这次没有返回文本：可能是出口被风控或额度已用尽，换个代理线路或稍后重试）"

export function stripMarkers(text) {
  // 只删控制标记，绝不 trim：上游按 token 分片，每帧首尾空格/换行是正文的一部分。
  return String(text ?? "").replace(CONTROL_MARKER, "")
}

export async function* frames(source) {
  let buffer = ""
  let dataLines = []
  const takeEvent = () => {
    const value = dataLines.join("\n")
    dataLines = []
    return value
  }
  for await (const chunk of source ?? []) {
    buffer += String(chunk ?? "")
    for (;;) {
      const newline = buffer.search(/\r?\n/)
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + (buffer[newline] === "\r" ? 2 : 1))
      const trimmed = line.trim()
      if (!trimmed) {
        if (dataLines.length) yield takeEvent()
        continue
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""))
        continue
      }
      if (/^(?:event|id|retry):/.test(trimmed) || trimmed.startsWith(":")) continue
      if (dataLines.length) yield takeEvent()
      yield line
    }
  }
  const tail = buffer.replace(/\r?\n$/, "")
  if (dataLines.length) {
    dataLines.push(tail)
    yield takeEvent()
  } else if (tail) {
    yield tail
  }
}

// 应用层空闲看门狗：只认真实数据帧续期，[PING]/控制标记 keepalive 不续期。
// 上游首字节后长时间只有 keepalive 或完全无真实帧 → 504，而不是挂到总时长上限。
const KEEPALIVE_FRAME = /^\s*\[(?:PING|DONE|LIMIT_CONVERSATION|CHAT_TITLE|FIXED_COST_WINDOW_USAGE|SUMMARY_REFRESH_HINT)\]/
export async function* withIdleWatchdog(source, { idleMs = 120_000 } = {}) {
  const iterator = source[Symbol.asyncIterator]()
  let timer
  let wake
  let expired = false
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      expired = true
      wake?.()
    }, idleMs)
    timer.unref?.()
  }
  arm()
  try {
    for (;;) {
      const result = await new Promise((resolve, reject) => {
        wake = () => resolve(null)
        iterator.next().then(resolve, reject)
      })
      if (expired) {
        throw new ApiError("上游流空闲超时：长时间没有真实数据帧（出口可能被风控或连接挂死）", {
          status: 504,
          code: CODES.upstreamTimeout,
        })
      }
      if (!result || result.done) break
      // 只有真实数据帧才续期；keepalive 不重置计时，持续 PING 无正文也会超时。
      // 兼容 frames() 已剥 data: 的载荷与原始 SSE 行两种形态。
      const payload = String(result.value ?? "").replace(/^data:\s*/, "")
      if (!KEEPALIVE_FRAME.test(payload)) arm()
      yield result.value
    }
  } finally {
    clearTimeout(timer)
    try {
      iterator.return?.()
    } catch {
      /* ignore */
    }
  }
}

function partsText(parts) {
  const out = []
  for (const part of parts) {
    if (typeof part === "string") {
      out.push(part)
      continue
    }
    if (!part || typeof part !== "object") continue
    const type = String(part.type ?? "")
    if (type && type !== "text" && type !== "input_text" && type !== "output_text") continue
    if (typeof part.text === "string") out.push(part.text)
    else if (typeof part.content === "string") out.push(part.content)
  }
  return out.join("")
}

function textOf(body) {
  if (typeof body === "string") return body
  if (!body || typeof body !== "object") return ""
  for (const key of ["message", "content", "text", "delta"]) {
    const value = body[key]
    if (typeof value === "string") return value
    if (Array.isArray(value)) {
      const text = partsText(value)
      if (text) return text
      continue
    }
    if (value && typeof value === "object") {
      const nested = value.message ?? value.content ?? value.text
      if (typeof nested === "string") return nested
      if (Array.isArray(nested)) {
        const text = partsText(nested)
        if (text) return text
      }
    }
  }
  return ""
}

function parseJson(raw) {
  const text = String(raw ?? "").trim()
  if (!text.startsWith("{")) return null
  for (const candidate of [text, text.replace(/\s*\n\s*/g, "")]) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === "object" && !Array.isArray(value)) return value
    } catch {
      /* try next */
    }
  }
  return null
}

export function readFrame(raw) {
  const text = String(raw ?? "")
  if (!text.trim()) return { kind: "ignored" }
  // 先解析 JSON：正文里出现字面量 [DONE] 不能把整帧当控制帧（否则提前终止 + JSON 泄漏）。
  const body = parseJson(text)
  if (!body) {
    const content = stripMarkers(text)
    if (/\[DONE\]/.test(text)) {
      return content.trim() ? { kind: "text", text: content, terminal: true } : { kind: "terminal" }
    }
    if (!content.trim()) return { kind: "ignored" }
    return { kind: "text", text: content }
  }
  const action = typeof body.action === "string" ? body.action : ""
  const type = typeof body.type === "string" ? body.type : ""
  if (action === "error" || type.startsWith("ERR_")) return { kind: "error", payload: body }
  const role = typeof body.role === "string" ? body.role : ""
  if (role === "generated-image" || role === "partial-image" || role === "ui-component") {
    return { kind: "image", payload: body }
  }
  if (role === "" || role === "assistant") {
    const reasoning =
      typeof body.reasoning === "string"
        ? body.reasoning
        : typeof body.reasoning_content === "string"
          ? body.reasoning_content
          : ""
    const content = stripMarkers(textOf(body))
    if (content) return { kind: "text", text: content, reasoning: reasoning ? stripMarkers(reasoning) : "" }
    if (reasoning) return { kind: "reasoning", reasoning: stripMarkers(reasoning) }
  }
  return { kind: "ignored" }
}

export function readImageFrame(raw) {
  const body = parseJson(raw)
  if (!body) return null
  const role = String(body.role ?? "")
  if ((role === "generated-image" || role === "partial-image") && typeof body.result === "string" && body.result) {
    return {
      kind: role === "partial-image" ? "partial" : "final",
      id: String(body.id ?? body.toolCallId ?? ""),
      base64: body.result,
      format: String(body.format ?? "png"),
      width: Number(body.width) || 0,
      height: Number(body.height) || 0,
      title: "",
      error: "",
    }
  }
  if (role === "ui-component" && body.name === "generate-image") {
    const data = body.data && typeof body.data === "object" ? body.data : {}
    const id = String(body.id ?? data.id ?? body.toolCallId ?? "")
    const failure = data.error || (String(data.status ?? "") === "error" ? "generate-image 上报 error" : "")
    if (failure) return { kind: "error", id, base64: "", format: "", width: 0, height: 0, title: "", error: String(failure) }
    const base64 = typeof data.b64Image === "string" ? data.b64Image : ""
    if (!base64) return null
    return {
      kind: String(data.status ?? "") === "success" ? "final" : "partial",
      id,
      base64,
      format: String(data.format ?? "png"),
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      title: String(data.imageTitle ?? data.title ?? ""),
      error: "",
    }
  }
  return null
}

export async function* textChunks(reader) {
  const decoder = new TextDecoder()
  if (!reader) return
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
    try {
      reader.releaseLock()
    } catch {
      /* ignore */
    }
  }
}

export function estimateUsage(promptChars, completionChars) {
  const prompt = Math.max(1, Math.round(Number(promptChars || 0) / 4))
  const completion = Math.max(1, Math.round(Number(completionChars || 0) / 4))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function chunkOf({ id, model, created, delta = {}, finishReason = null, usage, emptyChoices = false }) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: emptyChoices ? [] : [{ index: 0, delta, finish_reason: finishReason }],
  }
  if (usage) payload.usage = usage
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function sseResponse(stream) {
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}

export function completionOf({ id, model, created, content, reasoning, promptChars }) {
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    usage: estimateUsage(promptChars, content.length + (reasoning?.length ?? 0)),
  }
}

export function streamToOpenAI({ source, model, promptChars = 0, includeUsage = false, onCancel, signal }) {
  const id = `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const created = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  let sentRole = false
  let sentReasoning = false
  let completionChars = 0
  let sawText = false
  let closed = false

  return new ReadableStream({
    async start(controller) {
      const push = (data) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(data))
        } catch {
          closed = true
        }
      }
      const sendRole = () => {
        if (sentRole) return
        sentRole = true
        push(chunkOf({ id, model, created, delta: { role: "assistant", content: "" } }))
      }
      const sendReasoning = (text) => {
        if (!text || closed) return
        sendRole()
        sentReasoning = true
        completionChars += text.length
        push(chunkOf({ id, model, created, delta: { reasoning_content: text } }))
      }
      const sendText = (text) => {
        if (!text || closed) return
        sendRole()
        sawText = true
        completionChars += text.length
        push(chunkOf({ id, model, created, delta: { content: text } }))
      }

      try {
        for await (const frame of withIdleWatchdog(frames(source))) {
          if (closed) return
          const read = readFrame(frame)
          if (read.kind === "error") throw errorFromFrame(read.payload)
          if (read.kind === "reasoning") sendReasoning(read.reasoning)
          if (read.kind === "text") {
            if (read.reasoning) sendReasoning(read.reasoning)
            sendText(read.text)
          }
          if (read.terminal) break
        }
        if (closed) return
        if (signal?.aborted) {
          const reason = signal.reason
          throw new ApiError(
            reason && !/AbortError/i.test(String(reason?.name ?? "")) ? String(reason?.message ?? "等待上游超时") : "请求已被取消",
            { status: reason?.name === "TimeoutError" ? 504 : 499, code: reason?.name === "TimeoutError" ? CODES.upstreamTimeout : CODES.invalidRequest },
          )
        }
        if (!sawText && !sentReasoning) {
          throw new ApiError(EMPTY_ANSWER, { status: 502, code: CODES.upstreamError })
        }
        sendRole()
        push(chunkOf({ id, model, created, delta: {}, finishReason: "stop" }))
        if (includeUsage) {
          push(
            chunkOf({
              id,
              model,
              created,
              emptyChoices: true,
              usage: estimateUsage(promptChars, completionChars),
            }),
          )
        }
        push("data: [DONE]\n\n")
        controller.close()
      } catch (error) {
        push(errorFrame(error))
        push("data: [DONE]\n\n")
        try {
          controller.close()
        } catch {
          /* ignore */
        }
      } finally {
        if (typeof onCancel === "function") {
          try {
            onCancel()
          } catch {
            /* ignore */
          }
        }
      }
    },
    cancel() {
      closed = true
      if (typeof onCancel === "function") {
        try {
          onCancel()
        } catch {
          /* ignore */
        }
      }
    },
  })
}

export async function collectFrames(source, { signal } = {}) {
  const chunks = []
  let reasoning = ""
  for await (const frame of withIdleWatchdog(frames(source))) {
    const read = readFrame(frame)
    if (read.kind === "error") throw errorFromFrame(read.payload)
    if (read.kind === "reasoning") reasoning += read.reasoning
    if (read.kind === "text") {
      if (read.reasoning) reasoning += read.reasoning
      chunks.push(read.text)
    }
    if (read.terminal) break
  }
  if (signal?.aborted) {
    const reason = signal.reason
    throw new ApiError(
      reason?.name === "TimeoutError" ? `等待上游超时：${reason?.message ?? ""}` : "请求已被取消",
      { status: reason?.name === "TimeoutError" ? 504 : 499, code: reason?.name === "TimeoutError" ? CODES.upstreamTimeout : CODES.invalidRequest },
    )
  }
  const content = chunks.join("")
  return { content, reasoning: reasoning.trim(), empty: content.length === 0 }
}

export async function collectImages(source, { signal } = {}) {
  const byId = new Map()
  const order = []
  let failure = ""
  let text = ""
  for await (const frame of withIdleWatchdog(frames(source))) {
    const image = readImageFrame(frame)
    if (image) {
      if (image.kind === "error") {
        failure = failure || image.error
        continue
      }
      // partial-image 是生成中的半成品，不能当成功结果返回；只收 final。
      if (image.kind !== "final") continue
      const key = image.id || "__single__"
      if (!byId.has(key)) order.push(key)
      byId.set(key, image)
      continue
    }
    const read = readFrame(frame)
    if (read.kind === "error") throw errorFromFrame(read.payload)
    if (read.kind === "text") text += read.text
    if (read.terminal) break
  }
  if (signal?.aborted) {
    const reason = signal.reason
    throw new ApiError(
      reason?.name === "TimeoutError" ? `等待上游超时：${reason?.message ?? ""}` : "请求已被取消",
      { status: reason?.name === "TimeoutError" ? 504 : 499, code: reason?.name === "TimeoutError" ? CODES.upstreamTimeout : CODES.invalidRequest },
    )
  }
  if (failure && byId.size === 0) {
    throw new ApiError(`上游图像生成失败：${failure}`, { status: 502, code: CODES.upstreamError })
  }
  return { images: order.map((key) => byId.get(key)).filter(Boolean), text: text.trim(), failure }
}
