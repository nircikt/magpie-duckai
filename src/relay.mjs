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

// 控制标记只从帧尾剥：duck.ai 把标记接在内容之后（"你好[PING]"）或整帧就是标记（"[DONE]"）。
// 早先对整帧无锚剥离 + 任意位置判 [DONE] 终止，会把模型合法讲解协议的正文
// （"结束标记写作 [DONE]"）丢字甚至提前截断整条流。
const TAIL_MARKERS =
  /(?:\[(?:PING|DONE|LIMIT_CONVERSATION(?::[^\]]*)?|CHAT_TITLE(?::[^\]]*)?|FIXED_COST_WINDOW_USAGE(?::[^\]]*)?|SUMMARY_REFRESH_HINT(?::[^\]]*)?)\])+\s*$/

function tailMarkerRun(text) {
  const match = String(text ?? "").match(TAIL_MARKERS)
  return match ? match[0] : ""
}

function splitTailMarkers(text) {
  const value = String(text ?? "")
  const run = tailMarkerRun(value)
  return { content: run ? value.slice(0, value.length - run.length) : value, markers: run }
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
  if (tail) {
    // 收尾残留必须走与循环体同一套行解析：早先把 tail 原样 push/yield，
    // 上游最后一个事件缺结尾空行时会泄漏 "data:" 前缀与原始 JSON，或给正文多加一个换行。
    const trimmed = tail.trim()
    if (tail.startsWith("data:")) {
      dataLines.push(tail.slice(5).replace(/^ /, ""))
    } else if (/^(?:event|id|retry):/.test(trimmed) || trimmed.startsWith(":")) {
      /* SSE 元信息行，忽略 */
    } else {
      if (dataLines.length) yield takeEvent()
      yield tail
    }
  }
  if (dataLines.length) yield takeEvent()
}

// 应用层空闲看门狗：只认真实数据帧续期，[PING]/控制标记 keepalive 不续期。
// 上游首字节后长时间只有 keepalive 或完全无真实帧 → 504，而不是挂到总时长上限。
const KEEPALIVE_FRAME = /^\s*\[(?:PING|DONE|LIMIT_CONVERSATION|CHAT_TITLE|FIXED_COST_WINDOW_USAGE|SUMMARY_REFRESH_HINT)\]/
export async function* withIdleWatchdog(source, { idleMs = 120_000, onCancel } = {}) {
  const iterator = source[Symbol.asyncIterator]()
  let timer
  let wake
  // 只有真实数据帧把 lastRealAt 推后（keepalive 不续期，C7）；
  // 计时器只在「本轮等待上游」期间生效——早先的 expired 标志跨轮粘滞，
  // 消费方背压停顿（yield 悬挂期计时器触发）会让下一轮即便帧立即可得也误抛 504。
  let lastRealAt = Date.now()
  try {
    for (;;) {
      const now = Date.now()
      // 背压期间观察不到上游，那段停顿不计入空闲窗口。
      const base = Math.max(lastRealAt, now - idleMs)
      let expired = false
      const result = await new Promise((resolve, reject) => {
        wake = () => resolve(null)
        timer = setTimeout(() => {
          expired = true
          wake?.()
        }, base + idleMs - now)
        timer.unref?.()
        iterator.next().then(resolve, reject)
      })
      clearTimeout(timer)
      timer = undefined
      if (expired) {
        // 超时后底层可能正卡在 await source.next()：必须显式取消上游，
        // 否则 iterator.return() 被排队永不执行，reader/连接要等传输层 60s 或 signal 180s 才释放。
        if (typeof onCancel === "function") {
          try {
            onCancel()
          } catch {
            /* ignore */
          }
        }
        throw new ApiError("上游流空闲超时：长时间没有真实数据帧（出口可能被风控或连接挂死）", {
          status: 504,
          code: CODES.upstreamTimeout,
        })
      }
      if (!result || result.done) break
      // 只有真实数据帧才续期；keepalive 不重置计时，持续 PING 无正文也会超时。
      // 兼容 frames() 已剥 data: 的载荷与原始 SSE 行两种形态。
      const payload = String(result.value ?? "").replace(/^data:\s*/, "")
      if (!KEEPALIVE_FRAME.test(payload)) lastRealAt = Date.now()
      yield result.value
    }
  } finally {
    clearTimeout(timer)
    timer = undefined
    // 取消底层源；源若卡在不可中断的 await 上，return() 会永远排队——
    // 给 1s 上限，避免清理动作反过来把 504 拖成挂死。
    try {
      await Promise.race([
        Promise.resolve(iterator.return?.()),
        new Promise((resolve) => {
          const guard = setTimeout(resolve, 1_000)
          guard.unref?.()
        }),
      ])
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
    const { content, markers } = splitTailMarkers(text)
    if (markers.includes("[DONE]")) {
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
    // JSON 正文里的字面标记是模型输出（讲 SSE 协议、贴用户代码），只剥帧尾标记，
    // 绝不无锚全剥：早先 stripMarkers(textOf(body)) 会把 "[PING]/[CHAT_TITLE]" 字样吃掉。
    const { content, markers } = splitTailMarkers(textOf(body))
    if (!content.trim() && markers.includes("[DONE]")) return { kind: "terminal" }
    if (content) return { kind: "text", text: content, reasoning }
    if (reasoning) return { kind: "reasoning", reasoning }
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
        for await (const frame of withIdleWatchdog(frames(source), { onCancel })) {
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

export async function collectFrames(source, { signal, onCancel, idleMs } = {}) {
  const chunks = []
  let reasoning = ""
  for await (const frame of withIdleWatchdog(frames(source), { onCancel, ...(idleMs ? { idleMs } : {}) })) {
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
  const thought = reasoning.trim()
  // 思考模型只输出 reasoning、无正文时不算空回答：否则非流式回 502、
  // 流式回 200 + reasoning_content，同一份上游产出两条路径结论相反。
  return { content, reasoning: thought, empty: content.length === 0 && thought.length === 0 }
}

export async function collectImages(source, { signal, onCancel, idleMs } = {}) {
  const byId = new Map()
  const order = []
  let failure = ""
  let text = ""
  for await (const frame of withIdleWatchdog(frames(source), { onCancel, ...(idleMs ? { idleMs } : {}) })) {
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
