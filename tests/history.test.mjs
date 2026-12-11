import assert from "node:assert/strict"
import test from "node:test"

import { buildHistory, clipText, toUpstream, foldSystem, mergeAdjacent, textOfContent } from "../src/history.mjs"
import { MAX_MESSAGE_CHARS } from "../src/context.mjs"

// 孤立代理检测：末尾高位代理没有配对，或低位代理前面没有高位代理。
// 这类字符串 JSON.stringify 后会留下 \ud8xx 转义，Python 端 encode("utf-8") 直接 UnicodeEncodeError。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const ESCAPED_LONE = /\\ud[89ab][0-9a-f]{2}/i

function assertNoLoneSurrogate(text, label) {
  assert.ok(!LONE_SURROGATE.test(text), `${label} 含孤立代理`)
  assert.ok(!ESCAPED_LONE.test(JSON.stringify(text)), `${label} 序列化后出现 \\ud8xx 转义`)
}

test("system 折进第一条 user", () => {
  const parts = foldSystem([
    { role: "system", text: "规则 A" },
    { role: "user", text: "问题" },
    { role: "assistant", text: "回答" },
  ])
  assert.equal(parts.length, 2)
  assert.equal(parts[0].role, "user")
  assert.match(parts[0].text, /规则 A\n\n问题/)
})

test("只有 system 时补成一条 user", () => {
  const parts = foldSystem([{ role: "system", text: "规则" }])
  assert.deepEqual(parts, [{ role: "user", text: "规则" }])
})

test("相邻同角色各自保留为独立条目（P0-2：不再合并成单条后被裁掉）", () => {
  const parts = mergeAdjacent([
    { role: "user", text: "a" },
    { role: "user", text: "b" },
    { role: "assistant", text: "c" },
  ])
  assert.equal(parts.length, 3)
  assert.deepEqual(parts.map((p) => p.text), ["a", "b", "c"])
  assert.deepEqual(parts.map((p) => p.role), ["user", "user", "assistant"])
})

test("mergeAdjacent 丢掉空白文本，不产生空消息", () => {
  const parts = mergeAdjacent([
    { role: "user", text: "有内容" },
    { role: "user", text: "   " },
    { role: "assistant", text: "" },
    { role: "user", text: null },
  ])
  assert.equal(parts.length, 1)
  assert.equal(parts[0].text, "有内容")
})

test("tool 结果加上前缀并保留为独立一条（P0-2）", () => {
  const { history } = buildHistory([
    { role: "user", content: "查天气" },
    { role: "tool", content: "晴" },
  ])
  assert.equal(history.length, 2)
  assert.match(history[0].content[0].text, /查天气/)
  assert.match(history[1].content[0].text, /\[工具结果\]/)
  assert.match(history[1].content[0].text, /晴/)
})

test("附件与图片折成说明文字", () => {
  const { history } = buildHistory([
    {
      role: "user",
      content: [
        { type: "text", text: "看这张图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,xx" } },
        { type: "file", file: { name: "a.pdf" } },
      ],
    },
  ])
  const text = history[0].content[0].text
  assert.match(text, /看这张图/)
  assert.match(text, /图片已省略/)
  assert.match(text, /附件已省略/)
})

test("textOfContent 处理各种形状", () => {
  assert.equal(textOfContent("abc"), "abc")
  assert.equal(textOfContent(12), "12")
  assert.equal(textOfContent([{ type: "text", text: "a" }, { type: "text", text: "b" }]), "a\nb")
  assert.equal(textOfContent({ content: "c" }), "c")
  assert.equal(textOfContent(null), "")
})

test("clipText 保留头尾", () => {
  const long = "a".repeat(100) + "b".repeat(100)
  const clipped = clipText(long, 60)
  assert.ok(clipped.length <= 60)
  assert.match(clipped, /中间省略/)
})

test("多轮历史保留多条 user，assistant 转前缀（不压平）", () => {
  const { history } = buildHistory([
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好，请说" },
    { role: "user", content: "只回复OK" },
  ])
  assert.equal(history.length, 3)
  assert.ok(history.every((m) => m.role === "user"))
  assert.equal(history[0].content[0].text, "你好")
  assert.match(history[1].content[0].text, /助手：你好，请说/)
  assert.equal(history[2].content[0].text, "只回复OK")
})

test("单条 user 保持原样，不加标记", () => {
  const { history } = buildHistory([{ role: "user", content: "你好" }])
  assert.equal(history[0].content[0].text, "你好")
})

test("只有 assistant 的历史转成带前缀的 user", () => {
  const { history } = buildHistory([
    { role: "assistant", content: "先前的回答" },
  ])
  assert.equal(history.length, 1)
  assert.equal(history[0].role, "user")
  assert.match(history[0].content[0].text, /助手：先前的回答/)
})

test("toUpstream 处理空输入", () => {
  assert.deepEqual(toUpstream([]), [])
})

test("长对话每条消息都不超过单条上限（多条而非压平）", () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    content: "字".repeat(2500),
  }))
  const { history, characters } = buildHistory(messages)
  assert.ok(history.length > 1, "应保留多条消息")
  for (const message of history) {
    const len = message.content.reduce((sum, part) => sum + part.text.length, 0)
    assert.ok(len <= 19_000, `单条 ${len} 超过上游 19000 上限`)
  }
  assert.ok(characters > 19_000, "总上下文应能超过单条上限")
})

test("assistant 前缀追加后仍不超过单条上限", () => {
  const { history } = buildHistory([{ role: "assistant", content: "字".repeat(19_000) }])
  const len = history[0].content[0].text.length
  assert.ok(len <= 19_000, `前缀追加后 len=${len} 超过 19000`)
})

test("超预算时丢最早的轮次，但 system 必须保留", () => {
  const messages = [
    { role: "system", content: "必须保留的规则-SYSTEM-KEEP" },
    ...Array.from({ length: 30 }, (_, i) => ({ role: "user", content: `第${i}轮 ` + "x".repeat(2000) })),
  ]
  const { history } = buildHistory(messages, { budget: 6000 })
  const dump = JSON.stringify(history)
  assert.ok(dump.includes("SYSTEM-KEEP"), "system 必须保留")
  // 修前这里只有 assert.ok(history.length >= 1) —— 恒真，等于没测：哪怕一条轮次都没丢、
  // 60000+ 字符整份塞进去也照样绿。下面三条才是这条用例真正要钉的行为。
  assert.ok(history.length < messages.length, `应丢掉最早的轮次，实际 ${history.length} 条几乎全留`)
  assert.ok(dump.includes("第29轮"), "最新一轮必须在")
  assert.ok(!dump.includes("第0轮"), "最早一轮应被丢掉")
  const chars = history.reduce((sum, m) => sum + m.content.reduce((s, p) => s + (p.text?.length ?? 0), 0), 0)
  assert.ok(chars <= 6000 + 128, `计入每帧开销后应贴着预算，实际 ${chars}`)
})

test("超预算时丢最早的轮次", () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: "x".repeat(500) }))
  const { history } = buildHistory(messages, { budget: 2_000, maxMessage: 1_000 })
  assert.ok(history.length < messages.length)
  assert.match(history[0].content[0].text, /已省略/)
})

// ===== P0-1：clipText 把 UTF-16 代理对切成孤立 surrogate =====
// 用码点构造而不是字面量，避免测试文件本身的编码影响用例。
const EMOJI = String.fromCodePoint(0x1f600) // 😀，UTF-16 里是 2 个码元
const PARTY = String.fromCodePoint(0x1f389) // 🎉

test("P0-1 clipText 各档 max 都不产生孤立代理，且长度不超过 max", () => {
  const emoji = EMOJI.repeat(10000) // 20000 个 UTF-16 码元
  assert.equal(emoji.length, 20000)
  for (const max of [1, 2, 3, 8, 17, 18, 19, 20, 100, 1000, 18999, 19000]) {
    const out = clipText(emoji, max)
    assert.ok(out.length <= max, `max=${max} 结果长度 ${out.length} 超过上限`)
    assertNoLoneSurrogate(out, `clipText(emoji, ${max})`)
  }
})

test("P0-1 clipText 切点错位（前缀垫一个 ASCII）也不产生孤立代理", () => {
  const shifted = "x" + EMOJI.repeat(10000)
  for (const max of [17, 100, 4001, 18999]) {
    const out = clipText(shifted, max)
    assert.ok(out.length <= max)
    assertNoLoneSurrogate(out, `clipText(shifted, ${max})`)
  }
})

test("P0-1 clipText 小 max 分支（max <= marker+8）同样修边", () => {
  const out = clipText(EMOJI.repeat(100), 1)
  assert.ok(out.length <= 1)
  assertNoLoneSurrogate(out, "clipText(emoji, 1)")
  assert.equal(out, "")
})

test("P0-1 buildHistory 对 emoji 长文本不产生孤立代理（含 assistant「助手：」前缀错位）", () => {
  const { history } = buildHistory([
    { role: "user", content: EMOJI.repeat(12000) },
    { role: "assistant", content: PARTY.repeat(12000) }, // toUpstream 会加「助手：」前缀，把切点推错位
    { role: "user", content: EMOJI.repeat(9500) + "结尾" },
  ])
  assert.equal(history.length, 3)
  for (const message of history) {
    for (const part of message.content) {
      assert.ok(part.text.length <= MAX_MESSAGE_CHARS, `单条 ${part.text.length} 超过 ${MAX_MESSAGE_CHARS}`)
      assertNoLoneSurrogate(part.text, "buildHistory 单条消息")
    }
  }
  // 端到端：整段历史序列化后不能出现 \ud8xx 转义（Python 端 encode utf-8 会炸）
  assert.ok(!ESCAPED_LONE.test(JSON.stringify(history)), "整段历史序列化后出现孤立代理转义")
})

// ===== P0-2：mergeAdjacent 先合并再裁剪，白丢预算内内容 =====

test("P0-2 40 条连续 user×1500 保留多条，总字符逼近 60000 预算", () => {
  const messages = Array.from({ length: 40 }, () => ({ role: "user", content: "x".repeat(1500) }))
  const { history, characters } = buildHistory(messages)
  assert.ok(history.length > 1, `应保留多条独立 user，实际 ${history.length} 条`)
  assert.ok(characters >= 55000, `预算 60000 内应逼近预算，实际 characters=${characters}（修前只有 19000）`)
  for (const message of history) {
    const len = message.content.reduce((sum, part) => sum + part.text.length, 0)
    assert.ok(len > 0, "不产生空消息")
    assert.ok(len <= MAX_MESSAGE_CHARS, `单条 ${len} 超过上游 ${MAX_MESSAGE_CHARS} 上限`)
  }
})

test("P0-2 并行 3×8000 tool 结果：中间那条正文不被整段丢失", () => {
  const messages = [
    { role: "user", content: "同时查三个" },
    { role: "tool", content: "TOOL-A-HEAD " + "a".repeat(8000) + " TOOL-A-TAIL" },
    { role: "tool", content: "TOOL-B-HEAD " + "b".repeat(8000) + " TOOL-B-TAIL" },
    { role: "tool", content: "TOOL-C-HEAD " + "c".repeat(8000) + " TOOL-C-TAIL" },
  ]
  const { history } = buildHistory(messages)
  // 丢弃规则：只有总量超过 CONTEXT_BUDGET_CHARS(60000) 才丢，且按「整条丢最早轮次」；
  // 这里三条工具结果共约 24k，远低于预算，必须全部完整保留（修前被合并成 1 条再裁成头+尾，
  // 中间那条的 8000 字正文被砍断）。
  assert.equal(history.length, 4, "1 条 user + 3 条工具结果各自独立")
  const texts = history.map((m) => m.content[0].text)
  const letters = ["a", "b", "c"]
  letters.forEach((letter, offset) => {
    const text = texts[offset + 1]
    const upper = letter.toUpperCase()
    assert.match(text, new RegExp(`TOOL-${upper}-HEAD`), `第 ${offset + 1} 条丢了 HEAD 暗号`)
    assert.match(text, new RegExp(`TOOL-${upper}-TAIL`), `第 ${offset + 1} 条丢了 TAIL 暗号`)
    assert.ok(text.includes(letter.repeat(8000)), `第 ${offset + 1} 条工具结果的 8000 字正文被裁断`)
    assert.ok(text.length <= MAX_MESSAGE_CHARS)
  })
})

test("P0-2 超预算时按整条丢最早轮次，保留下来的最新一条仍完整", () => {
  const messages = Array.from({ length: 6 }, (_, i) => ({
    role: "tool",
    content: `RUN-${i}-HEAD ` + String(i).repeat(3000) + ` RUN-${i}-TAIL`,
  }))
  const { history } = buildHistory(messages, { budget: 9000 })
  assert.match(history[0].content[0].text, /已省略/, "应留下省略说明")
  const newest = history[history.length - 1].content[0].text
  assert.match(newest, /RUN-5-HEAD/)
  assert.match(newest, /RUN-5-TAIL/)
  assert.ok(newest.includes("5".repeat(3000)), "最新一条的正文必须完整（不是头+尾拼接）")
})
