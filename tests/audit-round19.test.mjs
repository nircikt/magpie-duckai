// 第十九轮回归：
// A. 思考轨被静默丢弃：上游 role:"reasoning" 的 text-delta 帧把推理放在 body.text，
//    末尾 done 帧带 summaryText 完整摘要。修前 readFrame 只认 role ""/assistant 的
//    reasoning/reasoning_content 字段，role:"reasoning" 整类落 ignored → reasoning_len=0。
//    修后：增量帧 kind:reasoning；done 完整摘要 final:true（非流式优先用、流式跳过防重复）。
// B. 生图 model 前缀归一化与对话不一致：修前只剥小写 duckai/，"DUCKAI/gpt-image-2-5" → 404。
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { readFrame, collectFrames, streamToOpenAI } from "../src/relay.mjs"
import { readImageRequest } from "../src/images.mjs"

async function* sse(events) {
  for (const e of events) yield `data: ${e}\n\n`
}
const delta = (t) => `{"action":"success","role":"reasoning","state":"text-delta","partIndex":0,"text":${JSON.stringify(t)}}`
const DONE_SUMMARY = '{"action":"success","role":"reasoning","state":"done","text":"","summaryText":"完整摘要","encryptedText":"enc"}'
const PART_START = '{"action":"success","role":"reasoning","state":"part-start","partIndex":0,"text":""}'
const ANSWER = '{"role":"assistant","message":"答案"}'

test("readFrame：reasoning text-delta 帧 → kind:reasoning 带增量文本（修前落 ignored）", () => {
  const r = readFrame(delta("思考片段"))
  assert.equal(r.kind, "reasoning")
  assert.equal(r.reasoning, "思考片段")
  assert.notEqual(r.final, true)
})

test("readFrame：reasoning done 帧的 summaryText → kind:reasoning final:true（完整摘要）", () => {
  const r = readFrame(DONE_SUMMARY)
  assert.equal(r.kind, "reasoning")
  assert.equal(r.final, true)
  assert.equal(r.reasoning, "完整摘要")
})

test("readFrame：reasoning 空帧（part-start，text/summary 均空）→ ignored", () => {
  assert.equal(readFrame(PART_START).kind, "ignored")
})

test("collectFrames：增量 + done 完整摘要 → 用完整摘要替换增量，不重复计数", async () => {
  const out = await collectFrames(sse([PART_START, delta("A"), delta("B"), DONE_SUMMARY, ANSWER, "[DONE]"]))
  assert.equal(out.reasoning, "完整摘要", "final 摘要替换增量累积，而非 A+B+完整摘要")
  assert.equal(out.content, "答案")
  assert.equal(out.empty, false)
})

test("collectFrames：仅增量、无 done 摘要 → 增量拼接（summaryText 有时为空的真实形态）", async () => {
  const out = await collectFrames(sse([delta("甲"), delta("乙"), ANSWER, "[DONE]"]))
  assert.equal(out.reasoning, "甲乙")
  assert.equal(out.content, "答案")
})

test("collectFrames：done 帧 summaryText 为空 → 回退增量累积，不丢思考轨", async () => {
  const emptyDone = '{"role":"reasoning","state":"done","text":"","summaryText":"","encryptedText":"enc"}'
  const out = await collectFrames(sse([delta("推理"), emptyDone, ANSWER, "[DONE]"]))
  assert.equal(out.reasoning, "推理")
})

test("collectFrames：只有思考轨无正文 → 不算空回答（思考模型纯推理形态）", async () => {
  const out = await collectFrames(sse([delta("纯推理"), DONE_SUMMARY, "[DONE]"]))
  assert.equal(out.empty, false)
  assert.equal(out.reasoning, "完整摘要")
  assert.equal(out.content, "")
})

test("streamToOpenAI：增量实时下发 reasoning_content，done 完整摘要不重复下发", async () => {
  const stream = streamToOpenAI({ source: sse([delta("A"), delta("B"), DONE_SUMMARY, ANSWER, "[DONE]"]), model: "gpt-6-luna" })
  const text = await new Response(stream).text()
  const reasoning = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue
    let b; try { b = JSON.parse(line.slice(6)) } catch { continue }
    const rc = b.choices?.[0]?.delta?.reasoning_content
    if (typeof rc === "string") reasoning.push(rc)
  }
  assert.equal(reasoning.join(""), "AB", "流式只发增量 A+B")
  assert.ok(!text.includes("完整摘要"), "done 完整摘要不能在流式里重复下发")
  assert.match(text, /"content":"答案"/)
})

test("readImageRequest：大写前缀 DUCKAI/ 被剥（修前残留 → relayImage 404）", () => {
  assert.equal(readImageRequest({ prompt: "x", model: "DUCKAI/gpt-image-2-5" }).model, "gpt-image-2-5")
})

test("readImageRequest：duck.ai/ 与 duckduckgo/ 前缀同样剥（与 definitionFor 同源）", () => {
  assert.equal(readImageRequest({ prompt: "x", model: "duck.ai/gpt-image-2-5" }).model, "gpt-image-2-5")
  assert.equal(readImageRequest({ prompt: "x", model: "duckduckgo/gpt-image-2-5" }).model, "gpt-image-2-5")
})

test("readImageRequest：小写 duckai/ 与无前缀回归不变", () => {
  assert.equal(readImageRequest({ prompt: "x", model: "duckai/gpt-image-2-5" }).model, "gpt-image-2-5")
  assert.equal(readImageRequest({ prompt: "x", model: "gpt-image-2-5" }).model, "gpt-image-2-5")
  assert.equal(readImageRequest({ prompt: "x" }).model, "gpt-image-2-5")
})

test("源码契约：relay.mjs 有 role:reasoning 分支与 final 处理；images.mjs 前缀大小写不敏感", async () => {
  const relay = await readFile(new URL("../src/relay.mjs", import.meta.url), "utf8")
  assert.match(relay, /role === "reasoning"/)
  assert.match(relay, /final:\s*true/)
  assert.match(relay, /if \(read\.final\) reasoning = read\.reasoning/)
  assert.match(relay, /if \(!read\.final\) sendReasoning/)
  assert.match(relay, /else if \(!sentReasoning\) sendReasoning/)
  const images = await readFile(new URL("../src/images.mjs", import.meta.url), "utf8")
  assert.ok(images.includes("(?:duckai|duck\\.ai|duckduckgo)"), "前缀归一化须含 duckai/duck.ai/duckduckgo 三选一")
  assert.match(images, /duckduckgo\)\\\/\/i/, "且带大小写不敏感 i 标志")
})
