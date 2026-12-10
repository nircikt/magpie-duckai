// OpenAI messages → duck.ai 的 messages 形状（role + content parts）。
import { CONTEXT_BUDGET_CHARS, MAX_MESSAGE_CHARS } from "./context.mjs"

const IMAGE_NOTE = "[图片已省略：本通道不转发附件]"
const FILE_NOTE = "[附件已省略：本通道不转发附件]"
const TOOL_RESULT_PREFIX = "[工具结果]"

function partsText(parts) {
  const out = []
  for (const part of parts ?? []) {
    if (part == null) continue
    if (typeof part === "string") {
      out.push(part)
      continue
    }
    const type = String(part.type ?? "")
    if (type === "text" || type === "input_text" || type === "output_text") {
      out.push(String(part.text ?? ""))
      continue
    }
    if (type === "image_url" || type === "image" || type === "input_image") {
      out.push(IMAGE_NOTE)
      continue
    }
    if (type === "file" || type === "input_file" || type === "attachment" || type === "document") {
      out.push(FILE_NOTE)
      continue
    }
    if (typeof part.text === "string") out.push(part.text)
  }
  return out.join("\n").trim()
}

export function textOfContent(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (typeof content === "number" || typeof content === "boolean") return String(content)
  if (Array.isArray(content)) return partsText(content)
  if (typeof content === "object") {
    if (typeof content.text === "string") return content.text
    if (typeof content.content === "string") return content.content
    if (Array.isArray(content.content)) return partsText(content.content)
  }
  return ""
}

function normalizeRole(role) {
  const r = String(role ?? "user").toLowerCase()
  if (r === "assistant") return "assistant"
  if (r === "system" || r === "developer") return "system"
  return "user"
}

export function toParts(messages) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const originalRole = String(message?.role ?? "user").toLowerCase()
    let text = textOfContent(message?.content)
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
    if (calls.length > 0) {
      const notes = calls.map(
        (call) =>
          `[调用工具 ${call?.function?.name ?? call?.name ?? "tool"}：${String(call?.function?.arguments ?? "").slice(0, 300)}]`,
      )
      text = [text, ...notes].filter(Boolean).join("\n")
    }
    if (originalRole === "tool" || originalRole === "function") text = `${TOOL_RESULT_PREFIX}\n${text}`
    if (!text.trim()) continue
    parts.push({ role: normalizeRole(message?.role), text })
  }
  return parts
}

// duck.ai 只认 user / assistant；system 折进第一条 user。
export function foldSystem(parts) {
  const system = parts.filter((p) => p.role === "system").map((p) => p.text)
  const rest = parts.filter((p) => p.role !== "system")
  if (system.length === 0) return rest
  const instructions = system.join("\n\n")
  const index = rest.findIndex((p) => p.role === "user")
  if (index >= 0) {
    rest[index] = { ...rest[index], text: `${instructions}\n\n${rest[index].text}` }
    return rest
  }
  return [{ role: "user", text: instructions }, ...rest]
}

export function mergeAdjacent(parts) {
  // 这里曾经把连续同 role 的消息拼成一条：拼完再交给 trimParts 按单条上限（19000）裁剪，
  // 于是预算（60000）内的内容被 clipText 砍成「头 + 尾」白丢——实测 40 条 user×1500
  // （总 60078）先合并成 1 条、再裁到 19000，丢 41000+ 字符。
  // 上游实测接受多条独立 user 消息（见 toUpstream 注释），所以现在**不合并**：
  // 每条消息保留为独立条目，只有单条自己超过 MAX_MESSAGE_CHARS 时才被裁剪；
  // 预算裁剪的粒度也随之变成「整条丢弃最早轮次」，不再一次损失上万字符。
  // 丢弃规则：trimParts 从最新一条往前累加，装不下就停（最早的轮次被丢，并留一条省略说明）。
  // 函数名保留（外部/测试仍按此名导入），语义已改为「规范化相邻消息」。
  const out = []
  for (const part of Array.isArray(parts) ? parts : []) {
    const text = String(part?.text ?? "")
    if (!text.trim()) continue // 不产生空消息
    out.push({ ...part, text })
  }
  return out
}

// 截断点落在 UTF-16 代理对中间会留下孤立代理：末尾高位代理（0xD800-0xDBFF）或
// 开头低位代理（0xDC00-0xDFFF）。孤立代理经 JSON.stringify 变成 "\ud83d"，
// Python 端 encode("utf-8") 直接 UnicodeEncodeError（本通道走 bin/transport.py）。
// 修边宁可少一个码元（结果仍 ≤ max），也不留孤立代理。
// end=false 用于「尾段」（其末尾就是原文末尾，没被截断）；start=false 用于「头段」。
function trimSurrogateEdge(text, { start = true, end = true } = {}) {
  let s = String(text ?? "")
  if (end && /[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1)
  if (start && /^[\uDC00-\uDFFF]/.test(s)) s = s.slice(1)
  return s
}

export function clipText(text, max) {
  const s = String(text ?? "")
  if (!Number.isFinite(max) || max <= 0) return ""
  if (s.length <= max) return s
  const marker = "\n…(中间省略)…\n"
  if (max <= marker.length + 8) return trimSurrogateEdge(s.slice(0, max), { start: false })
  const usable = max - marker.length
  const head = Math.max(1, Math.floor(usable * 0.55))
  const tail = Math.max(0, usable - head)
  const headText = trimSurrogateEdge(s.slice(0, head), { start: false })
  const tailText = tail > 0 ? trimSurrogateEdge(s.slice(-tail), { end: false }) : ""
  return headText + marker + tailText
}

export function trimParts(parts, { budget = CONTEXT_BUDGET_CHARS, maxMessage = MAX_MESSAGE_CHARS } = {}) {
  const clipped = parts.map((p) => ({ ...p, text: clipText(p.text, maxMessage) }))
  const total = clipped.reduce((sum, p) => sum + p.text.length, 0)
  if (total <= budget) return clipped
  const kept = []
  let used = 0
  for (let i = clipped.length - 1; i >= 0; i--) {
    const cost = clipped[i].text.length + 2
    if (used + cost > budget) break
    kept.unshift(clipped[i])
    used += cost
  }
  const omitted = clipped.length - kept.length
  if (omitted > 0 && kept.length > 0) {
    kept.unshift({ role: "user", text: `[早前的 ${omitted} 条消息因长度限制已省略]` })
  }
  return kept
}

// duck.ai 的 chat 端点拒绝 assistant role（实测带 assistant→400 空体），但接受多条独立
// user 消息（实测多条 user→200 且答案正确）。因此把 assistant 轮转成带「助手：」前缀的
// user 消息、保留多条结构，而不是压平成单条——单条会撞上游 ~19000 字符的单条上限。
export function toUpstream(parts) {
  const list = (Array.isArray(parts) ? parts : []).filter((p) => String(p?.text ?? "").trim())
  return list.map((part) => {
    const text = String(part.text).trim()
    const finalText = part.role === "assistant" ? `助手：${text}` : text
    // 前缀在裁剪之后追加，可能把单条推过上游上限；这里再夹一次保证 ≤19000。
    return { role: "user", content: [{ type: "text", text: clipText(finalText, MAX_MESSAGE_CHARS) }] }
  })
}

export function buildHistory(messages, options = {}) {
  const raw = toParts(messages)
  const instructions = raw.filter((p) => p.role === "system").map((p) => p.text).join("\n\n")
  const rest = raw.filter((p) => p.role !== "system")
  const budget = Number.isFinite(options.budget) ? Math.max(0, options.budget - instructions.length) : options.budget
  const trimmed = trimParts(mergeAdjacent(rest), { ...options, ...(budget === 0 ? { budget: 0 } : { budget }) })
  const parts = foldSystem(instructions ? [{ role: "system", text: instructions }, ...trimmed] : trimmed)
  const history = toUpstream(parts)
  const characters = history.reduce(
    (sum, message) => sum + message.content.reduce((inner, part) => inner + part.text.length, 0),
    0,
  )
  return { history, characters }
}
