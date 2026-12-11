// duck.ai SSE → OpenAI chat.completion(.chunk)；顺带解析图像帧。
import { randomUUID } from "node:crypto"
import { ApiError, CODES, envelopeOf, errorFrame, errorFromFrame, unwrapEnvelope } from "./errors.mjs"

const EMPTY_ANSWER = "（Duck.ai 上游这次没有返回文本：可能是出口被风控或额度已用尽，换个代理线路或稍后重试）"

// 上游交互式组件（非生图）→ 本文本通道无法渲染。天气/位置类问句上游会回
// location-permission-prompt 索要位置权限而无正文；早先这类帧被当图像丢弃，误报
// 「空回答 / IP 风控 / 换代理」（确定性结果，换代理/重试都无效）。这里给出可操作的真实原因。
// 422：请求本身合法，但上游需要交互授权才能作答 —— 确定性结果，不能让网关当 5xx 反复重试。
export function uiComponentError(names) {
  const list = [...new Set((names ?? []).filter(Boolean))]
  const location = list.includes("location-permission-prompt")
  const detail = location
    ? "Duck.ai 需要位置权限才能回答这类问题（返回了交互式组件 location-permission-prompt），本文本通道无法授予权限。请在问题里直接写明地点，例如「北京今天天气如何」「上海附近有什么好吃的餐厅」。"
    : `Duck.ai 返回了本文本通道无法渲染的交互式组件「${list.join("、") || "unknown"}」，没有给出文本回答。请把问题改写成不需要交互授权的形式（天气/位置类问题直接写明城市）。`
  return new ApiError(detail, { status: 422, code: CODES.upstreamError, signIn: "kept" })
}

// 上游对这条「聊天」请求生成了图像而无文本（第二十三轮实测：网关把生图意图路由到
// chat 模型时，上游回 generated-image 帧 + [DONE]、零正文）。chat 路径把 image 帧丢弃后
// 退化成 EMPTY_ANSWER 502「出口被风控/换代理」—— 误导且触发网关重试，而上游其实已经
// 成功出图（白烧一轮 15.9s）。422 + 明确指路：确定性结果，重试/换代理都无效。
export function imageOnlyError() {
  return new ApiError(
    "Duck.ai 对这条请求生成了图像而不是文本，聊天通道无法交付图像输出。请改用 POST /images/generations（model=gpt-image-2-5 或省略），把同样的描述作为 prompt 传入。",
    { status: 422, code: CODES.upstreamError, signIn: "kept" },
  )
}

// 注：早先这里还有一个 export function stripMarkers(text) + 全局 CONTROL_MARKER 正则，
// 对整帧无锚剥离所有控制标记。生产路径早已改成「只剥帧尾」（splitTailMarkers / TAIL_MARKERS），
// 它只剩一条自测在喂自己 → 假绿 + 死代码，已删除。要剥标记一律走 readFrame。

// 控制标记只从帧尾剥：duck.ai 把标记接在内容之后（"你好[PING]"）或整帧就是标记（"[DONE]"）。
// 早先对整帧无锚剥离 + 任意位置判 [DONE] 终止，会把模型合法讲解协议的正文
// （"结束标记写作 [DONE]"）丢字甚至提前截断整条流。
// \s* 必须写在重复组**里面**：早先写成 (?:\[...\])+\s*$，标记之间只要有任何空白
// （"你好[PING] [DONE]"、多行 data 拼出的 "[PING]\n[DONE]"）连续段就断开，正则退化成只匹配
// 最后一个标记 → 前面的控制标记原样进正文（实测流式 chunk 里出现字面 "[PING]\n"），
// 且 "[DONE]" 不在帧最尾时既不剥也不终止（实测 "你好[DONE]\n[PING]" 拿不到 terminal）。
//
// 第十六轮：上游新增了 [WARN_CONVERSATION_LIMIT:<百分比>]（对话接近上下文上限的告警，
// 与 [LIMIT_CONVERSATION] 的「已截断」不是一回事）。它不在已知名单里时，帧尾那段整体匹配
// 失败 —— 连它**前面**的 [DONE] 一起漏进正文。实测（网关流式，25 轮超预算对话）：
//   原始帧： data: [DONE][WARN_CONVERSATION_LIMIT:71]
//   修前正文："绿松石-77[DONE][WARN_CONVERSATION_LIMIT:71]"（finish_reason=stop，terminal 也没给）
// 所以除了把新名字登记进名单，再加一条兜底分支：**带下划线**的全大写标记一律算控制标记。
// 要求至少一个下划线是刻意的：模型正文里最容易被写出来的形如 [DONE]/[PING]/[TODO] 的无下划线
// 标记仍只按名单处理（"结束标记写作 [DONE]" 这种讲解不会被吃掉）。
// 两处正则（帧尾剥离 TAIL_MARKERS / 整帧即标记的那条）必须同源。
const TAIL_MARKERS =
  /(?:\[(?:PING|DONE|LIMIT_CONVERSATION(?::[^\]]*)?|WARN_CONVERSATION_LIMIT(?::[^\]]*)?|CHAT_TITLE(?::[^\]]*)?|FIXED_COST_WINDOW_USAGE(?::[^\]]*)?|SUMMARY_REFRESH_HINT(?::[^\]]*)?|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::[^\]]*)?)\]\s*)+$/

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

// 应用层空闲看门狗：只认真实数据帧续期，[PING]/控制标记 keepalive 不续期（C7）。
// 上游首字节后长时间只有 keepalive 或完全无真实帧 → 504，而不是挂到总时长上限。
// 必须与 TAIL_MARKERS 同源：带参数的标记（[CHAT_TITLE:标题]、[FIXED_COST_WINDOW_USAGE:0.42]、
// [LIMIT_CONVERSATION:reached]、[SUMMARY_REFRESH_HINT:1]）早先匹配不上这条正则（名字后面跟的是
// ":" 而不是 "]"），于是被当成真实数据帧续期 —— 上游只发这类标记而无正文时永不 504，
// maxConcurrency=1 下整个 provider 被一条挂死请求堵死。同时整帧锚定（^…$）：
// 早先只锚 ^，模型讲 SSE 协议时以字面 "[DONE] …" 开头的真帧反被当成 keepalive 而不续期。
// 名单与兜底分支必须与上面的 TAIL_MARKERS 同源（理由见那里的第十六轮实测）。
const KEEPALIVE_FRAME =
  /^\s*\[(?:PING|DONE|LIMIT_CONVERSATION(?::[^\]]*)?|WARN_CONVERSATION_LIMIT(?::[^\]]*)?|CHAT_TITLE(?::[^\]]*)?|FIXED_COST_WINDOW_USAGE(?::[^\]]*)?|SUMMARY_REFRESH_HINT(?::[^\]]*)?|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::[^\]]*)?)\]\s*$/
// 取消 vs 超时的统一判据（与 src/upstream.mjs 的 cancelError 同一语义）：
// AbortSignal.timeout 触发时 reason.name === "TimeoutError" → 504 upstream_timeout；
// 调用方主动 abort 才是 499。skill §4：499 是用户取消，别当失败；反之超时不能被记成取消，
// 否则网关不重试、账本记 canceled（BUG #165 里 status:499 ms:119950 的分类错误就在这）。
export function cancelErrorOf(signal) {
  const reason = signal?.reason
  if (reason?.name === "TimeoutError") {
    return new ApiError(`等待上游超时：${String(reason?.message ?? "").slice(0, 160)}`, {
      status: 504,
      code: CODES.upstreamTimeout,
    })
  }
  return new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
}

// 循环体抛出时会绕过写在 for await **之后**的 signal 判定：用户取消与源抛错是并发竞态
// （传输层 kill(new Error("worker killed")) 与宿主 abort 同时发生），实测取消被报成
// 502 internal_error（源冒 AbortError 时被报成 504）。真正的上游错误不能被取消掩盖，
// 所以只把「非终局错误」改判成取消。
function rethrowWithCancel(error, signal) {
  if (!signal?.aborted) return error
  const keep = error instanceof ApiError && [401, 403, 429, 504].includes(error.status)
  return keep ? error : cancelErrorOf(signal)
}

export async function* withIdleWatchdog(source, { idleMs = 120_000, onCancel, signal } = {}) {
  const iterator = source[Symbol.asyncIterator]()
  // idleMs 夹进 [1ms, 2^31-1]：超过 2^31-1 时 setTimeout 溢出成 1ms（Node 打
  // TimeoutOverflowWarning: "does not fit into a 32-bit signed integer"），
  // 叠加下面的截止期计算就是立即误杀。0/负数/NaN 都回落成默认 120s——负数是 truthy，
  // 早先 `Number(idleMs) || 120_000` 挡不住它，被 Math.max(-5,1) 夹成 1ms → 全部流瞬间 504
  // （实测 idleMs:-5 → 11ms 内抛「上游流空闲超时」，源每 10ms 出一帧都输给 1ms 窗口）。
  // 下界夹 1 只服务于「确实是正数」的调用方：离线回归要用 idleMs=30 才测得动看门狗。
  const idleNumber = Number(idleMs)
  const windowMs = Math.min(Math.max(Number.isFinite(idleNumber) && idleNumber > 0 ? idleNumber : 120_000, 1), 2 ** 31 - 1)
  let timer
  let wake
  // 只有真实数据帧把 lastRealAt 推后（keepalive 不续期，C7）；
  // 计时器只在「本轮等待上游」期间生效——早先的 expired 标志跨轮粘滞，
  // 消费方背压停顿（yield 悬挂期计时器触发）会让下一轮即便帧立即可得也误抛 504。
  let lastRealAt = Date.now()
  try {
    for (;;) {
      const now = Date.now()
      // 背压期间观察不到上游，那段停顿不计入空闲窗口；但 base 不能夹成 now - windowMs：
      // 那样 delay = base + windowMs - now 恒等于 0，setTimeout(0) 是宏任务，源只要多一次
      // 真实 await 就输 → 实测「背压 150ms + 帧需 8ms」误抛 504（已收 1/3 帧，剩余回答全丢），
      // 而「帧立即可得」的对照组安然无恙 —— 现有测试只覆盖了后者，把这个 bug 钉成了已修。
      // 一轮之内若真等了 >= windowMs 就已经抛了，能走到下一轮说明这段间隔只可能发生在
      // yield 悬挂期（消费方背压），因此整段归因给消费方并重置基准，delay 恢复为完整窗口。
      if (now - lastRealAt >= windowMs) lastRealAt = now
      const base = lastRealAt
      let expired = false
      let aborted = false
      // 看门狗自己也要观察 signal：早先取消只能靠 onCancel 让源自己落定，源若不理会取消
      // 就要白等满一整窗（实测用户 40ms 取消 + 源不落定 → 1201ms 后才报 504，且分类错）。
      const onAbort = () => {
        aborted = true
        wake?.()
      }
      if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true })
      const result = await new Promise((resolve, reject) => {
        wake = () => resolve(null)
        timer = setTimeout(() => {
          expired = true
          wake?.()
        }, base + windowMs - now)
        timer.unref?.()
        if (signal?.aborted) onAbort()
        iterator.next().then(resolve, reject)
      })
      if (signal && !signal.aborted) signal.removeEventListener("abort", onAbort)
      clearTimeout(timer)
      timer = undefined
      if (aborted) {
        if (typeof onCancel === "function") {
          try {
            onCancel()
          } catch {
            /* ignore */
          }
        }
        throw cancelErrorOf(signal)
      }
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

// 这一帧解出来的对象有没有「可用内容」：正文 / 思考 / 错误 / 图像任一即可。
// 用来在多个 JSON 修复候选之间择优。现有测试的多行 data 夹具把切断点放在**键名**里
// （"me + ssage"），那不是现实形态（JSON 编码器不会在键名里产生裸换行），却把「删掉换行」
// 钉成了契约；现实形态是正文里带真实换行（{"message":"line1\nline2"}），删换行会丢字符
// （实测 content 变成 "line1line2"，SSE 语义应是 line1\nline2）。改成「择有可用内容者」
// 之后两种形态同时成立：键名切断的夹具仍能解出正文，真实换行不再被删。
function usableOf(body) {
  if (!body) return ""
  const action = typeof body.action === "string" ? body.action : ""
  const type = typeof body.type === "string" ? body.type : ""
  if (action === "error" || type === "error" || type.startsWith("ERR_")) return "error"
  const role = typeof body.role === "string" ? body.role : ""
  if (role === "generated-image" || role === "partial-image" || role === "ui-component") return "image"
  const thought =
    typeof body.reasoning === "string"
      ? body.reasoning
      : typeof body.reasoning_content === "string"
        ? body.reasoning_content
        : ""
  return textOf(body) || thought
}

function parseJson(raw) {
  // 流首 BOM 会挡住 "{" 判定（实测 <BOM>data: {...} 整串被当正文泄漏），先剥掉。
  const text = String(raw ?? "").trim().replace(/^\uFEFF/, "")
  // 数组信封也要接：上游在 SSE 帧里同样会回 [{action:"error",status:429,...}]，
  // 早先 `if (!text.startsWith("{")) return null` 让数组直接出局、解出数组也丢弃，
  // 于是 429 错误帧被当正文回 200（skill A1「错误吞成 200 正文」的头号灾难）；
  // 而同一个形状在 HTTP body 层（errors.mjs）第四轮就已经会解包了 —— 两层必须同源。
  if (!text.startsWith("{") && !text.startsWith("[")) return null
  const escaped = text.replace(/\r/g, "\\r").replace(/\n/g, "\\n")
  const stripped = text.replace(/\s*\n\s*/g, "")
  let fallback = null
  for (const candidate of [text, escaped, stripped]) {
    try {
      const value = unwrapEnvelope(JSON.parse(candidate))
      if (!value) continue
      if (usableOf(value)) return value
      fallback ??= value
    } catch {
      /* try next */
    }
  }
  return fallback
}

export function readFrame(raw) {
  const text = String(raw ?? "")
  if (!text.trim()) return { kind: "ignored" }
  // 先解析 JSON：正文里出现字面量 [DONE] 不能把整帧当控制帧（否则提前终止 + JSON 泄漏）。
  const body = parseJson(text)
  if (!body) {
    const { content, markers } = splitTailMarkers(text)
    // [LIMIT_CONVERSATION:...] = 上游自报「这轮被限额截断」。早先它被静默剥掉、零信号：
    // 不终止、不报错、finish_reason 恒 "stop" → 截断的回答被当完整回答交付。
    const limitReached = markers.includes("LIMIT_CONVERSATION")
    if (markers.includes("[DONE]")) {
      return content.trim()
        ? { kind: "text", text: content, terminal: true, limitReached }
        : { kind: "terminal", limitReached }
    }
    if (!content.trim()) return limitReached ? { kind: "ignored", limitReached } : { kind: "ignored" }
    return { kind: "text", text: content, limitReached }
  }
  const action = typeof body.action === "string" ? body.action : ""
  // 嵌套 {error:{...}} / {data:{...}} 必须向内看（与 errors.mjs 的 envelopeOf 同源）。早先只认
  // 顶层 action==="error" 或 type.startsWith("ERR_")，实测：
  //   {error:{type:"ERR_USER_LIMIT",status:429}} → kind:"ignored"（429 分类彻底丢失 → 退化成
  //     502 通用空回答 → 网关按文案分类失败 → failRate 指数重试 again=1000/2000/4000 挂死 30–50s）
  //   {type:"error",message:"boom"} / {status:429,message:"limit"} → kind:"text"（错误文案当正文 200）
  const env = envelopeOf(body)
  const nested = env !== body
  const type = typeof body.type === "string" ? body.type : typeof env.type === "string" ? env.type : ""
  const envStatus = Number(body.status) || Number(env.status) || 0
  const envMessage = typeof env.message === "string" ? env.message : ""
  // error 键是字符串的形状（{"error":"boom"}）：body 层 parseUpstreamBody 明确认这种形状
  // （errors.mjs 的 message 候选第一条），帧层不认就会 isError 全假 → role 空 → textOf 空 →
  // kind:"ignored"，错误被静默吞掉、退化成 502 通用空回答（第九轮补齐，两层同源）。
  const stringError = typeof body.error === "string" && body.error
  const isError =
    action === "error" ||
    type === "error" ||
    type.startsWith("ERR_") ||
    (envStatus >= 400 && (envMessage || type)) ||
    // {error:{message:"..."}} 这种「只有内层文案」的形状：只认 error 键下的内层，
    // 不能一律认 data 键（生图 ui-component 的 data 里带 message 是正常进度帧）。
    (nested && envMessage && body.error && typeof body.error === "object") ||
    Boolean(stringError)
  if (isError) {
    // payload 要把内层的 type/message/status 提到顶层：errorFromFrame 走
    // parseUpstreamBody → apiErrorFromUpstream(Number(body.status) || 502, raw)，
    // 字段在顶层才分类得对（否则 429 会退化成 502 通用错误）。
    return {
      kind: "error",
      payload: nested ? { ...body, ...env } : stringError ? { ...body, message: stringError } : body,
    }
  }
  const role = typeof body.role === "string" ? body.role : ""
  if (role === "generated-image" || role === "partial-image") {
    return { kind: "image", payload: body }
  }
  if (role === "ui-component") {
    // 生图组件仍归图像（生图路径走 readImageFrame，这里只是兜底）；其余交互式组件
    // （location-permission-prompt 等）不是图像。第十八轮实测：天气/位置类问句（「今天天气如何」
    // 「我附近有什么好吃的餐厅」）上游回 location-permission-prompt 组件 + [DONE] 而**无正文**，
    // 早先一律 kind:"image"，chat 路径又把 image 帧静默丢弃，退化成「空回答 / IP 风控 / 换代理」
    // 的误导文案（实测 2/2 确定性复现，换代理/重试都无效）。改判 kind:"ui" 并带组件名，让
    // collectFrames / streamToOpenAI 在「无正文」时给出可操作的真实原因（写明地点即可绕过权限提示，
    // 实测「北京今天天气如何」→ 正常正文）。
    const name = String(body.name ?? "")
    if (name === "generate-image") return { kind: "image", payload: body }
    return { kind: "ui", name, payload: body }
  }
  if (role === "reasoning") {
    // 上游思考轨（第十九轮实测）：role:"reasoning" 的 text-delta 帧把推理摘要增量放在
    // body.text（low 档实测 87 帧聚合成完整推理）；末尾 state:"done" 帧另带 summaryText
    // （完整摘要，实测有时为空）与 encryptedText（加密推理，不可读）。早先 readFrame 只认
    // role ""/assistant 里的 reasoning/reasoning_content 字段，role:"reasoning" 整类落到
    // ignored → 思考模型的推理轨被静默丢弃（实测 reasoning_effort:low 仍 reasoning_len=0）。
    // 增量帧给 kind:"reasoning"；done 帧的完整摘要标 final:true，让非流式优先用完整摘要、
    // 流式跳过它（增量已实时下发，再发完整摘要会重复计数）。
    const delta = typeof body.text === "string" ? body.text : ""
    if (delta) return { kind: "reasoning", reasoning: delta, limitReached: false }
    const summary = typeof body.summaryText === "string" ? body.summaryText : ""
    if (summary) return { kind: "reasoning", reasoning: summary, final: true, limitReached: false }
    return { kind: "ignored" }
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
    const limitReached = markers.includes("LIMIT_CONVERSATION")
    if (!content.trim() && markers.includes("[DONE]")) return { kind: "terminal", limitReached }
    if (content) {
      // 与裸文本路径同源：JSON 帧正文非空但帧尾带 [DONE] 时也要给 terminal
      //（早先两条路径对同一形态「你好[DONE]」结论相反——裸文本给 terminal:true、
      // JSON 只给 text，终结只能靠后续裸 [DONE] 帧或断流兜底，多等一轮 IO）。
      return { kind: "text", text: content, reasoning, limitReached, terminal: markers.includes("[DONE]") || undefined }
    }
    if (reasoning) return { kind: "reasoning", reasoning, limitReached }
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

export function completionOf({ id, model, created, content, reasoning, promptChars, finishReason = "stop" }) {
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: estimateUsage(promptChars, content.length + (reasoning?.length ?? 0)),
  }
}

export function streamToOpenAI({ source, model, promptChars = 0, includeUsage = true, onCancel, signal, idleMs }) {
  const id = `chatcmpl-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const created = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  let sentRole = false
  let sentReasoning = false
  let completionChars = 0
  let sawText = false
  let closed = false
  let limitReached = false
  let sawImage = false
  const uiNames = new Set()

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
        // 与非流式路径同一判据（collectFrames 用 reasoning.trim() 判空）：全空白的思考轨
        // 不算有内容。早先这里只判 !text，于是同一份上游产出流式回 200 +
        // reasoning_content:"   \n "、非流式回 502 空回答 —— 两条路径结论相反。
        if (!text || !text.trim() || closed) return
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
        // 循环体抛出时必须先判取消：宿主 abort 与源抛错是并发竞态（传输层
        // kill(new Error("worker killed")) 与取消同时发生），早先 signal 判定写在 for await
        // **之后**，循环体一抛就绕过它 → 用户取消被报成 502 internal_error「worker killed」
        // （源冒 AbortError 时被报成 504）。skill §4：499 是用户取消，别当失败。
        try {
          for await (const frame of withIdleWatchdog(frames(source), { onCancel, signal, ...(idleMs ? { idleMs } : {}) })) {
            if (closed) return
            const read = readFrame(frame)
            if (read.kind === "error") throw errorFromFrame(read.payload)
            if (read.kind === "ui" && read.name) uiNames.add(read.name)
            if (read.kind === "image") sawImage = true
            if (read.limitReached) limitReached = true
            if (read.kind === "reasoning") {
              if (!read.final) sendReasoning(read.reasoning)
              // done 完整摘要：增量已实时下发就跳过（防重复）；但若整段思考只有摘要、
              // 没有有效增量（增量缺失或全空白），非流式 collectFrames 会用摘要回 200，
              // 流式也必须补发——否则同一份上游产出流式误报 502「空回答/换代理」、非流式
              // 200，两路结论相反（第二十轮实测：仅 done 摘要 → 流式 502、非流式 reasoning_len=6）。
              else if (!sentReasoning) sendReasoning(read.reasoning)
            }
            if (read.kind === "text") {
              if (read.reasoning) sendReasoning(read.reasoning)
              sendText(read.text)
            }
            if (read.terminal) break
          }
        } catch (error) {
          throw rethrowWithCancel(error, signal)
        }
        if (closed) return
        if (signal?.aborted) throw cancelErrorOf(signal)
        if (!sawText && !sentReasoning) {
          // 无正文但上游给了交互式组件：与 collectFrames 同源，给可操作的真实原因（422），
          // 别误报「空回答 / 换代理」。errorFrame 会带上 422 与文案。
          // 只有图像帧同理：上游已成功出图，指路 /images/generations（422，不重试）。
          throw uiNames.size > 0
            ? uiComponentError([...uiNames])
            : sawImage
              ? imageOnlyError()
              : new ApiError(EMPTY_ANSWER, { status: 502, code: CODES.upstreamError })
        }
        sendRole()
        // finish_reason 不再写死 "stop"：上游自报 [LIMIT_CONVERSATION:...] 说明这轮被限额截断，
        // 报 "stop" 等于把截断的回答当完整回答交付（早先该标记被静默剥掉、零信号）。
        push(chunkOf({ id, model, created, delta: {}, finishReason: limitReached ? "length" : "stop" }))
        // includeUsage 默认开。duck.ai 不说 OpenAI SSE，chat.completion.chunk 全是插件合成的，
        // usage 帧出不出 100% 由插件决定（插件是生产者，不是透传者）。早先默认 false 且 index.mjs
        // 只在客户端显式要求时才置真 → magpie 网关（agent 的主路径）从不带 include_usage，
        // 所有流式请求的 token 记账恒为 0：实测 conc3 里 3 条流式全 in=0/out=0，同批 5 条非流式
        // 全 in=126/out=15；同一条 prompt 只加 stream_options.include_usage → 尾帧立刻出现
        // {"choices":[],"usage":{...}}。skill §4 把「补 include_usage」列为插件改写流式 body 的义务。
        // 显式传 false 的严格客户端仍然拿不到 usage 帧（符合 OpenAI 语义）。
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
  let limitReached = false
  let sawImage = false
  const uiNames = new Set()
  try {
    for await (const frame of withIdleWatchdog(frames(source), { onCancel, signal, ...(idleMs ? { idleMs } : {}) })) {
      const read = readFrame(frame)
      if (read.kind === "error") throw errorFromFrame(read.payload)
      if (read.kind === "ui" && read.name) uiNames.add(read.name)
      if (read.kind === "image") sawImage = true
      if (read.limitReached) limitReached = true
      if (read.kind === "reasoning") {
        // final:true 是 done 帧的完整摘要：优先用它（替换增量累积），避免与 text-delta 重复计数。
        if (read.final) reasoning = read.reasoning
        else reasoning += read.reasoning
      }
      if (read.kind === "text") {
        if (read.reasoning) reasoning += read.reasoning
        chunks.push(read.text)
      }
      if (read.terminal) break
    }
  } catch (error) {
    // 循环体抛出时先判取消（宿主 abort 与源抛错是并发竞态），但真上游错误不被取消掩盖。
    throw rethrowWithCancel(error, signal)
  }
  if (signal?.aborted) throw cancelErrorOf(signal)
  const content = chunks.join("")
  const thought = reasoning.trim()
  // 无正文但上游给了交互式组件（location-permission-prompt 等）：不是风控/额度问题，
  // 而是上游需要交互授权。给出可操作的真实原因（422，不触发网关重试），别误报「换代理」。
  if (content.length === 0 && thought.length === 0 && uiNames.size > 0) {
    throw uiComponentError([...uiNames])
  }
  // 只有图像帧、零正文：上游已成功出图，chat 通道交付不了 —— 指路生图端点（422），
  // 与 streamToOpenAI 同源；别落进 empty → EMPTY_ANSWER 502「风控/换代理」误导。
  if (content.length === 0 && thought.length === 0 && sawImage) {
    throw imageOnlyError()
  }
  // 思考模型只输出 reasoning、无正文时不算空回答：否则非流式回 502、
  // 流式回 200 + reasoning_content，同一份上游产出两条路径结论相反。
  return {
    content,
    reasoning: thought,
    empty: content.length === 0 && thought.length === 0,
    // 上游自报 [LIMIT_CONVERSATION:...] → 这轮被限额截断，finish_reason 报 "length"
    // （早先该标记被静默剥掉、finish_reason 恒 "stop"，截断的回答被当完整回答交付）。
    finishReason: limitReached ? "length" : "stop",
  }
}

export async function collectImages(source, { signal, onCancel, idleMs } = {}) {
  const byId = new Map()
  const order = []
  let failure = ""
  let text = ""
  try {
    for await (const frame of withIdleWatchdog(frames(source), { onCancel, signal, ...(idleMs ? { idleMs } : {}) })) {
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
  } catch (error) {
    // 生图路径同样要先判取消：kill(new Error("worker killed")) 与宿主 abort 是并发竞态，
    // 早先 signal 判定写在 for await 之后，循环体一抛就绕过 → 取消被报成 502。
    throw rethrowWithCancel(error, signal)
  }
  if (signal?.aborted) throw cancelErrorOf(signal)
  if (failure && byId.size === 0) {
    throw new ApiError(`上游图像生成失败：${failure}`, { status: 502, code: CODES.upstreamError })
  }
  return { images: order.map((key) => byId.get(key)).filter(Boolean), text: text.trim(), failure }
}
