// 第二十七轮回归：历史预算全局不变式。全模块审计（context/history/models/auth/
// checkin/usage/state）未发现新功能 bug；把本轮实测确认的预算不变式钉成回归，防未来漂移：
// ① 任意多 assistant 轮（toUpstream 追加「助手：」前缀）+ 大 system，上游总字符 ≤ 预算；
// ② buildHistory 返回的 characters 与真实上游总字符一致（会计同源）；
// ③ 单条超预算消息保底截断保留，绝不返回空历史。
import assert from "node:assert/strict"
import test from "node:test"
import { buildHistory } from "../src/history.mjs"
import { CONTEXT_BUDGET_CHARS, MAX_MESSAGE_CHARS } from "../src/context.mjs"

const upstreamTotal = (history) =>
  history.reduce((s, m) => s + m.content.reduce((a, p) => a + p.text.length, 0), 0)

test("预算不变式：120 轮 user/assistant 交替（assistant 带前缀）总字符 ≤ 预算", () => {
  const msgs = []
  for (let i = 0; i < 120; i++) {
    msgs.push({ role: "user", content: "u".repeat(950) })
    msgs.push({ role: "assistant", content: "a".repeat(950) })
  }
  const { history, characters } = buildHistory(msgs)
  assert.ok(history.length > 0, "不得返回空历史")
  assert.ok(upstreamTotal(history) <= CONTEXT_BUDGET_CHARS, `总字符 ${upstreamTotal(history)} 超预算 ${CONTEXT_BUDGET_CHARS}`)
  assert.equal(characters, upstreamTotal(history), "characters 必须等于真实上游总字符")
})

test("预算不变式：大 system（18000）+ 多轮，总字符 ≤ 预算且 system 规则不被挖空", () => {
  const sys = "RULE-" + "s".repeat(18000 - 5)
  const msgs = [{ role: "system", content: sys }]
  for (let i = 0; i < 60; i++) {
    msgs.push({ role: "user", content: "u".repeat(950) })
    msgs.push({ role: "assistant", content: "a".repeat(950) })
  }
  const { history, characters } = buildHistory(msgs)
  assert.ok(upstreamTotal(history) <= CONTEXT_BUDGET_CHARS, `总字符 ${upstreamTotal(history)} 超预算`)
  assert.equal(characters, upstreamTotal(history))
  // system 独立成条且头部规则保留（折叠挖空中段是历史 bug，现已独立成条）
  const first = history[0].content[0].text
  assert.ok(first.startsWith("RULE-"), "system 头部规则必须保留")
})

test("保底：单条远超预算的消息截断保留，绝不返回空历史", () => {
  const { history } = buildHistory([{ role: "user", content: "x".repeat(MAX_MESSAGE_CHARS * 3) }])
  assert.ok(history.length >= 1, "单条超预算也必须保留至少一条")
  assert.ok(upstreamTotal(history) <= CONTEXT_BUDGET_CHARS)
})
