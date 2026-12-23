// 第二十九轮回归：会话预算提到上游实测硬顶 80,000 字符 / 20,000 token。
// 直连实测：60,019→[WARN_CONVERSATION_LIMIT:75]、70,019→[:87]、80,019→[:100] 均 200，
// 90,019→ERR_CONVERSATION_LIMIT；生产网关 72,019 字符→200 prompt_tokens=18005。
import assert from "node:assert/strict"
import test from "node:test"
import {
  CHARS_PER_TOKEN,
  CONTEXT_BUDGET_CHARS,
  CONTEXT_TOKENS,
  MAX_MESSAGE_CHARS,
} from "../src/context.mjs"
import { buildHistory } from "../src/history.mjs"

const upstreamTotal = (history) =>
  history.reduce((s, m) => s + m.content.reduce((a, p) => a + p.text.length, 0), 0)

test("1.1.33 预算常量对齐上游 80,000 字符硬顶（= 20,000 token）", () => {
  assert.equal(CHARS_PER_TOKEN, 4)
  assert.equal(CONTEXT_BUDGET_CHARS, 80_000)
  assert.equal(CONTEXT_TOKENS, 20_000)
  assert.equal(MAX_MESSAGE_CHARS, 19_000)
})

test("70K+ 历史不被裁回旧 60K：12×10,000 字符裁后仍 >60,000 且 ≤80,000", () => {
  const msgs = Array.from({ length: 12 }, (_, i) => ({
    role: "user",
    content: `${"x".repeat(9_990)} #${String(i).padStart(2, "0")}`,
  }))
  const { history, characters } = buildHistory(msgs)
  assert.ok(history.length > 0, "不得返回空历史")
  assert.ok(characters > 60_000, `旧 60K 预算会裁得过狠，实际 ${characters}`)
  assert.ok(characters <= CONTEXT_BUDGET_CHARS, `超 80K 硬顶：${characters}`)
  assert.equal(characters, upstreamTotal(history), "characters 必须与上游总字符一致")
})
