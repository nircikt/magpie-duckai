import assert from "node:assert/strict"
import test from "node:test"

import { buildHistory, clipText, toUpstream, foldSystem, mergeAdjacent, textOfContent } from "../src/history.mjs"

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

test("相邻同角色合并", () => {
  const parts = mergeAdjacent([
    { role: "user", text: "a" },
    { role: "user", text: "b" },
    { role: "assistant", text: "c" },
  ])
  assert.equal(parts.length, 2)
  assert.equal(parts[0].text, "a\n\nb")
})

test("tool 结果加上前缀并与前一条 user 合并", () => {
  const { history } = buildHistory([
    { role: "user", content: "查天气" },
    { role: "tool", content: "晴" },
  ])
  assert.equal(history.length, 1)
  assert.match(history[0].content[0].text, /查天气/)
  assert.match(history[0].content[0].text, /\[工具结果\]/)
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
  assert.ok(JSON.stringify(history).includes("SYSTEM-KEEP"))
  assert.ok(history.length >= 1)
})

test("超预算时丢最早的轮次", () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: "x".repeat(500) }))
  const { history } = buildHistory(messages, { budget: 2_000, maxMessage: 1_000 })
  assert.ok(history.length < messages.length)
  assert.match(history[0].content[0].text, /已省略/)
})
