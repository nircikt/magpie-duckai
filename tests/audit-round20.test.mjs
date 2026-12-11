// 第二十轮回归：流式/非流式「只有 done 完整摘要、无有效增量」结论相反。
// 修前 streamToOpenAI 对 final 摘要一律跳过（防与增量重复），但当增量缺失或全空白时
// 整段思考只剩摘要 → sentReasoning 恒 false、sawText false → 误抛 502「空回答/换代理」；
// 而 collectFrames 用摘要回 200。同一份上游产出两路结论相反，且 502 文案误导用户换代理。
// 修后：final 摘要仅在「尚未发过任何 reasoning」时补发，既消分歧又不与增量重复。
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { collectFrames, streamToOpenAI } from "../src/relay.mjs"

async function* sse(events) {
  for (const e of events) yield `data: ${e}\n\n`
}
const delta = (t) => `{"role":"reasoning","state":"text-delta","text":${JSON.stringify(t)}}`
const DONE = '{"role":"reasoning","state":"done","text":"","summaryText":"完整推理摘要","encryptedText":"enc"}'
const ANSWER = '{"role":"assistant","message":"答案"}'

async function streamReasoning(events) {
  const text = await new Response(streamToOpenAI({ source: sse(events), model: "gpt-6-luna" })).text()
  let reasoning = ""
  let errored = false
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue
    let b; try { b = JSON.parse(line.slice(6)) } catch { continue }
    if (b.error) errored = true
    const rc = b.choices?.[0]?.delta?.reasoning_content
    if (typeof rc === "string") reasoning += rc
  }
  return { text, reasoning, errored }
}

test("仅 done 摘要、无增量无正文：流式补发摘要、不报 502（与非流式同源）", async () => {
  const ns = await collectFrames(sse([DONE, "[DONE]"]))
  assert.equal(ns.empty, false)
  assert.equal(ns.reasoning, "完整推理摘要")
  const s = await streamReasoning([DONE, "[DONE]"])
  assert.equal(s.errored, false, "修前此处误抛 502 空回答")
  assert.equal(s.reasoning, "完整推理摘要")
})

test("增量全空白 + done 摘要：流式用摘要补发、不报 502", async () => {
  const ns = await collectFrames(sse([delta("   "), DONE, "[DONE]"]))
  assert.equal(ns.reasoning, "完整推理摘要")
  const s = await streamReasoning([delta("   "), DONE, "[DONE]"])
  assert.equal(s.errored, false)
  assert.equal(s.reasoning, "完整推理摘要")
})

test("有效增量 + done 摘要：流式只发增量、摘要不重复（防重复回归）", async () => {
  const s = await streamReasoning([delta("A"), delta("B"), DONE, ANSWER, "[DONE]"])
  assert.equal(s.errored, false)
  assert.equal(s.reasoning, "AB", "增量已发，final 摘要须跳过")
  assert.ok(!s.text.includes("完整推理摘要"), "摘要不能重复下发")
})

test("仅 done 摘要 + assistant 正文：流式 reasoning 与 content 都在", async () => {
  const s = await streamReasoning([DONE, ANSWER, "[DONE]"])
  assert.equal(s.errored, false)
  assert.equal(s.reasoning, "完整推理摘要")
  assert.match(s.text, /"content":"答案"/)
})

test("纯空白思考轨（增量空白 + 摘要也空白）：两路都判空回答 502（一致）", async () => {
  const emptyDone = '{"role":"reasoning","state":"done","text":"","summaryText":"  ","encryptedText":"enc"}'
  const ns = await collectFrames(sse([delta("  "), emptyDone, "[DONE]"]))
  assert.equal(ns.empty, true)
  const s = await streamReasoning([delta("  "), emptyDone, "[DONE]"])
  assert.equal(s.errored, true, "全空白思考轨流式仍应 502，与非流式 empty 一致")
  assert.equal(s.reasoning, "")
})

test("源码契约：streamToOpenAI 有 final 摘要补发分支（!sentReasoning 守卫）", async () => {
  const relay = await readFile(new URL("../src/relay.mjs", import.meta.url), "utf8")
  assert.match(relay, /else if \(!sentReasoning\) sendReasoning\(read\.reasoning\)/)
})
