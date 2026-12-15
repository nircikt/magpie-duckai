const MAX_TOOLS = 48
const MAX_NOTE_CHARS = 6_000
// 核心文件/命令工具必须置顶：客户端工具顺序不保证核心在前，截断时把 read/write 整个丢掉
// 等于模型彻底无法操作本机文件（实测工具 100+ 时按顺序截断会丢核心工具）。
const CORE_TOOL_NAMES = ["read", "write", "edit", "apply_patch", "glob", "grep", "list", "pwsh", "shell", "bash"]
const matchesTool = (name, wanted) => name === wanted || name.endsWith(`__${wanted}`) || name.endsWith(`.${wanted}`)
const isCore = (name) => CORE_TOOL_NAMES.some((wanted) => matchesTool(name, wanted))

export function normalizeClientTools(tools, { maxTools = MAX_TOOLS } = {}) {
  const seen = new Set()
  const core = []
  const rest = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    const definition = tool?.type === "function" ? tool.function : null
    const name = String(definition?.name ?? "").trim()
    if (!name || name === "web_search" || seen.has(name)) continue
    seen.add(name)
    const schema = definition?.parameters
    const properties = schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {}
    const entry = {
      name,
      description: String(definition?.description ?? "").replace(/\s+/g, " ").slice(0, 240),
      required: Array.isArray(schema?.required) ? schema.required.filter((key) => typeof key === "string") : [],
      properties: Object.fromEntries(
        Object.entries(properties).slice(0, 24).map(([key, value]) => [
          key,
          {
            type: String(value?.type ?? "string").slice(0, 40),
            description: String(value?.description ?? "").replace(/\s+/g, " ").slice(0, 160),
            ...(Array.isArray(value?.enum) ? { enum: value.enum.slice(0, 20) } : {}),
          },
        ]),
      ),
    }
    if (isCore(name)) core.push(entry)
    else rest.push(entry)
  }
  return [...core, ...rest].slice(0, maxTools)
}

export function toolInstruction(tools, { maxChars = MAX_NOTE_CHARS } = {}) {
  const definitions = normalizeClientTools(tools)
  if (!definitions.length) return ""
  const lines = definitions.map((tool) => JSON.stringify(tool))
  const header = [
    "[Magpie 工具调用规则]",
    "用户的任务和完整对话历史在本条之前。你可以请求 Magpie 执行以下工具；工具由本机代理按其自身权限执行，结果会出现在后续对话中。",
    "需要工具时，只输出一个 JSON 对象，不要代码围栏或说明文字：{\"tool\":\"工具名\",\"args\":{参数}}。每次只请求一个工具。工具名和参数必须符合下列定义。看到工具结果后继续完成用户任务；不要声称工具已执行，除非结果已返回。无需工具时直接用普通文字回答。",
    "可用工具定义：",
  ].join("\n")
  const kept = []
  let used = header.length
  for (const line of lines) {
    if (used + line.length + 1 > maxChars) break
    kept.push(line)
    used += line.length + 1
  }
  if (!kept.length) return `${header}\n（工具列表过长，无法安全提供）`
  return `${header}\n${kept.join("\n")}`
}

function validateCall(candidate, tools) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null
  const name = String(candidate.tool ?? candidate.name ?? candidate.function?.name ?? "")
  const tool = tools.find((entry) => entry.name === name)
  if (!tool) return null
  let args = candidate.args ?? candidate.arguments ?? candidate.function?.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null
  if (tool.required.some((key) => !(key in args))) return null
  if (Object.keys(args).some((key) => !(key in tool.properties))) return null
  return { tool: tool.name, args }
}

export function parseToolCall(text, tools) {
  const normalized = normalizeClientTools(tools)
  const source = String(text ?? "").trim()
  if (!source) return null
  // 整段就是 JSON，或模型把动作包在**唯一一个**代码围栏里（带前后说明文字的常见形态）。
  // 多围栏/多个对象一律不认：那是模型在举例或解释，不是「现在就执行」的指令。
  const fenced = [...source.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
  const json = fenced.length === 1 ? fenced[0][1].trim() : fenced.length > 1 ? "" : source
  if (!json) return null
  let candidate
  try {
    candidate = JSON.parse(json)
  } catch {
    return null
  }
  if (Array.isArray(candidate?.tool_calls)) candidate = candidate.tool_calls[0]
  const call = validateCall(candidate, normalized)
  return call ? [call] : null
}

const now = () => Math.floor(Date.now() / 1000)

export function toolCallJsonResponse({ model, action, usage, id }) {
  const call = action[0]
  return new Response(JSON.stringify({
    id: id ?? `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: now(),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
          type: "function",
          function: { name: call.tool, arguments: JSON.stringify(call.args) },
        }],
      },
      finish_reason: "tool_calls",
    }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
}

export function toolCallSseResponse({ model, action, usage, id }) {
  const call = action[0]
  const responseId = id ?? `chatcmpl-${crypto.randomUUID()}`
  const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`
  const created = now()
  const frames = [
    { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name: call.tool, arguments: "" } }] },
    { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call.args) } }] },
  ].map((delta) => ({ id: responseId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: null }] }))
  frames.push({ id: responseId, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })
  if (usage) frames.push({ id: responseId, object: "chat.completion.chunk", created, model, choices: [], usage })
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } })
}
