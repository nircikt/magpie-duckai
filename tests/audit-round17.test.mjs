// 第十七轮回归：
// A. 生图 prompt 与对话同一套输入预算（修前 >~20000 字符必 400 ERR_INPUT_LIMIT，对话 60000 却 200）
// B. 挑战端点网络失败保留真因（修前代理断开只报「上游暂时不可用（HTTP 502）」，curl 真因整段丢失）
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { MAX_MESSAGE_CHARS } from "../src/context.mjs"
import { imageHistoryOf, readImageRequest } from "../src/images.mjs"
import * as upstream from "../src/upstream.mjs"

const { challengeLeaseError } = upstream.__testables

test("imageHistoryOf：超长 prompt 夹到 MAX_MESSAGE_CHARS，保头保尾（修前原样透传 → 上游 ERR_INPUT_LIMIT）", () => {
  const head = "头部指令：画一只猫。"
  const tail = "尾部风格：扁平矢量图标，极简。"
  const prompt = head + "填".repeat(30_000) + tail
  const history = imageHistoryOf(prompt)
  const text = history[0].content[0].text
  assert.ok(text.length <= MAX_MESSAGE_CHARS, `夹后长度 ${text.length} 应 ≤ ${MAX_MESSAGE_CHARS}`)
  assert.ok(text.startsWith(head), "头部指令必须保留")
  assert.ok(text.endsWith(tail), "尾部风格指令必须保留（只留头会丢关键风格）")
  assert.ok(text.includes("…(中间省略)…"), "截断必须带显式省略标记，不静默吞内容")
})

test("imageHistoryOf：正常长度 prompt 原样保留（不引入多余标记）", () => {
  const prompt = "a red dot on white background"
  const history = imageHistoryOf(prompt)
  assert.equal(history[0].content[0].text, prompt)
  assert.equal(history[0].role, "user")
})

test("imageHistoryOf：60000 字符中文 prompt 夹后 ≤19000（修前实测 400，修后实测 200）", () => {
  const prompt = "生成一张简洁的蓝色圆形图标。".repeat(4300).slice(0, 60_000)
  const text = imageHistoryOf(prompt)[0].content[0].text
  assert.ok(text.length <= MAX_MESSAGE_CHARS)
  assert.ok(text.length > 18_000, "夹取应充分利用预算，不是粗暴砍到极短")
})

test("challengeLeaseError：network_error → 503 且保留 curl 真因（修前修前退化成通用 HTTP 502 文案）", () => {
  const detail =
    "curl_cffi 传输失败：Failed to perform, curl: (7) Failed to connect to duck.ai:443 over proxy 127.0.0.1 after 0 ms: Could not connect to server."
  const mapped = challengeLeaseError(
    { type: "network_error", status: 502, message: `request to https://duck.ai/duckchat/v1/status failed: ${detail}` },
    undefined,
  )
  assert.equal(mapped.status, 503)
  assert.equal(mapped.signIn, "kept", "网络失败不得标记账号登录失效")
  assert.ok(mapped.message.includes("Could not connect to server"), `真因必须保留，实际文案：${mapped.message}`)
  assert.ok(mapped.message.includes("网络或代理不可用"), "文案要点明排查方向（代理/网络），不是让用户去怪上游")
  assert.ok(!mapped.message.includes("HTTP 502"), "根本没有 HTTP 响应，不得伪装成上游答了 502")
})

test("challengeLeaseError：真实 HTTP 502 响应仍走通用上游分类（不被 network_error 分支误伤）", () => {
  const mapped = challengeLeaseError({ status: 502, body: "", message: "status 502" }, undefined)
  assert.equal(mapped.status, 503)
  assert.ok(mapped.message.includes("HTTP 502"))
})

test("readImageRequest：短 prompt 校验行为不变（回归锚）", () => {
  const req = readImageRequest({ prompt: "a red dot" })
  assert.equal(req.prompt, "a red dot")
  assert.equal(req.model, "gpt-image-2-5")
})

test("源码契约：imageHistoryOf 必须走 clipText（防复发：改回 String(prompt) 透传即 FAIL）", async () => {
  const src = await readFile(new URL("../src/images.mjs", import.meta.url), "utf8")
  const fn = src.slice(src.indexOf("export function imageHistoryOf"))
  const body = fn.slice(0, fn.indexOf("\n}"))
  assert.ok(/clipText\(String\(prompt\),\s*MAX_MESSAGE_CHARS\)/.test(body), "生图 prompt 必须与对话同源夹取")
})
