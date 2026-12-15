// OpenAI messages → duck.ai 的 messages 形状（role + content parts）。
import { CONTEXT_BUDGET_CHARS, MAX_MESSAGE_CHARS, MAX_MESSAGES } from "./context.mjs"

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
          `[调用工具 ${call?.function?.name ?? call?.name ?? "tool"}：${String(call?.function?.arguments ?? call?.arguments ?? "").slice(0, 300)}]`,
      )
      text = [text, ...notes].filter(Boolean).join("\n")
    }
    if (originalRole === "tool" || originalRole === "function") {
      const toolName = String(message?.name ?? "").trim()
      const label = toolName ? `${TOOL_RESULT_PREFIX} ${toolName}` : TOOL_RESULT_PREFIX
      text = `${label}\n${text}`
    }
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

export function trimParts(parts, { budget = CONTEXT_BUDGET_CHARS, maxMessage = MAX_MESSAGE_CHARS, maxMessages = MAX_MESSAGES } = {}) {
  const list = (Array.isArray(parts) ? parts : []).map((p) => ({ ...p, text: clipText(p.text, maxMessage) }))
  // 条数上限：上游把每条消息各自当一轮，实测只验过 13 条；30000 条短消息会产出 7501 条 /
  // body 483KB（见 context.mjs 的 MAX_MESSAGES 注释）。保留最新的，丢弃最早的。
  const clipped =
    Number.isFinite(maxMessages) && maxMessages > 0 && list.length > maxMessages ? list.slice(list.length - maxMessages) : list
  // 口径统一：每条按 text.length + 2 计（role/分隔开销），省略说明也计入预算。
  // 早先初判不计 +2、累加时计 +2、说明本身不计 → 实测总量可比 budget 多 11~20 字符。
  const costOf = (p) => p.text.length + 2
  const total = clipped.reduce((sum, p) => sum + costOf(p), 0)
  if (total <= budget) return clipped
  const kept = []
  let used = 0
  for (let i = clipped.length - 1; i >= 0; i--) {
    const cost = costOf(clipped[i])
    if (used + cost > budget) break
    kept.unshift(clipped[i])
    used += cost
  }
  // 保底：最新一条自己就装不下时也要截断保留，绝不返回空数组。早先循环第一条就 break →
  // kept 为空（实测 trimParts([5000 字], budget:1000) → 0 条）；带 system 时整段对话被清空、
  // 只剩 system，模型对着空问题作答；不带 system 时 index.mjs 回 400「messages 里没有可发送
  // 的内容（全是空文本）」，文案与真因（预算不够）不符。budget 太小（<64）时不硬塞碎片。
  if (kept.length === 0 && clipped.length > 0 && budget >= 64) {
    const newest = clipped[clipped.length - 1]
    kept.push({ ...newest, text: clipText(newest.text, Math.max(16, budget - 2)) })
  }
  const omitted = clipped.length - kept.length
  if (omitted > 0 && kept.length > 0) {
    kept.unshift({ role: "user", text: `[早前的 ${omitted} 条消息因长度限制已省略]` })
    // 说明本身也占预算：加进去若超出，就把最新一条再夹一次，保证总量 ≤ budget。
    const over = kept.reduce((sum, p) => sum + costOf(p), 0) - budget
    if (over > 0) {
      const last = kept[kept.length - 1]
      last.text = clipText(last.text, Math.max(16, last.text.length - over))
    }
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
  const rest = raw.filter((p) => p.role !== "system")
  // system 自己先按单条上限裁：它随后作为独立一条 user 发出去（上游实测接受多条独立 user）。
  const instructions = clipText(
    raw
      .filter((p) => p.role === "system")
      .map((p) => p.text)
      .join("\n\n"),
    MAX_MESSAGE_CHARS,
  )
  // 预留必须**无条件**生效。早先写成
  //   Number.isFinite(options.budget) ? Math.max(0, options.budget - instructions.length) : options.budget
  // 而唯一的生产调用点 index.mjs 是 buildHistory(messages)（不传 options）→ 走 else 分支，
  // undefined 原样透传，trimParts 用默认 60000、从不减 instructions；foldSystem 又在 trimParts
  // 之后才把 system 拼进第一条 user。实测 system=19000 时总字符 78992（超 60000 预算 32%，
  // 撞上游 ERR_INPUT_LIMIT），且折叠后的那条被 clipText 按 head 55%/tail 45% 挖空中段 →
  // system 40000 字符时中段规则消失、3×7000（宿主把 AGENTS.md+技能+记忆拼成多条的常见形态）时
  // 尾段规则与首条 user 一起消失。
  const totalBudget = Number.isFinite(options.budget) ? Math.max(0, options.budget) : CONTEXT_BUDGET_CHARS
  const budget = Math.max(0, totalBudget - (instructions ? instructions.length + 2 : 0))
  const trimmed = trimParts(mergeAdjacent(rest), { ...options, budget })
  // system 单独成一条，不再折进第一条 user（折叠正是中段被挖空的原因）。
  const parts = instructions ? [{ role: "user", text: instructions }, ...trimmed] : trimmed
  const history = toUpstream(parts)
  const characters = history.reduce(
    (sum, message) => sum + message.content.reduce((inner, part) => inner + part.text.length, 0),
    0,
  )
  return { history, characters }
}
