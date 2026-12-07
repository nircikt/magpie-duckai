import assert from "node:assert/strict"
import test from "node:test"

import { collectFrames, collectImages, frames, readFrame, readImageFrame, stripMarkers } from "../src/relay.mjs"

async function* source(chunks) {
  for (const chunk of chunks) yield chunk
}

const sse = (...lines) => lines.map((line) => `data: ${JSON.stringify(line)}\n\n`).join("")

test("解析 data 行与裸帧行", async () => {
  const raw = `data: {"message":"a"}\n\n{"message":"b"}\n\n`
  const out = []
  for await (const frame of frames(source([raw]))) out.push(frame)
  assert.deepEqual(out, ['{"message":"a"}', '{"message":"b"}'])
})

test("控制标记被剥掉", () => {
  assert.equal(stripMarkers("你好[PING][DONE]"), "你好")
})

test("文本帧累积成完整回答（含 reasoning）", async () => {
  const raw =
    sse({ role: "assistant", message: "第一段" }) +
    sse({ role: "assistant", message: "第二段", reasoning: "想一想" }) +
    "data: [DONE]\n\n"
  const result = await collectFrames(source([raw]))
  assert.equal(result.content, "第一段第二段")
  assert.equal(result.reasoning, "想一想")
})

test("错误帧抛出上游错误", async () => {
  const raw = sse({ action: "error", status: 429, type: "ERR_USER_LIMIT", message: "limit" })
  await assert.rejects(() => collectFrames(source([raw])), /额度已经用完/)
})

test("图像帧识别 success 的 b64Image", () => {
  const frame = {
    role: "ui-component",
    name: "generate-image",
    id: "x1",
    data: { status: "success", b64Image: "AAAA", format: "jpeg", width: 1024, height: 1024 },
  }
  const image = readImageFrame(JSON.stringify(frame))
  assert.equal(image.kind, "final")
  assert.equal(image.base64, "AAAA")
  assert.equal(image.format, "jpeg")
})

test("图像帧优先取最终结果", async () => {
  const partial = { role: "partial-image", id: "i1", result: "PP", format: "png" }
  const final = { role: "generated-image", id: "i1", result: "FF", format: "png" }
  const raw = sse(partial) + sse(final) + "data: [DONE]\n\n"
  const result = await collectImages(source([raw]))
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].base64, "FF")
})

test("没有文本时标记为空回答", async () => {
  const result = await collectFrames(source(["data: [DONE]\n\n"]))
  assert.equal(result.content, "")
  assert.equal(result.empty, true)
})

test("readFrame 区分角色", () => {
  assert.equal(readFrame(JSON.stringify({ role: "user", message: "x" })).kind, "ignored")
  assert.equal(readFrame(JSON.stringify({ role: "assistant", message: "x" })).kind, "text")
  assert.equal(readFrame(JSON.stringify({ role: "assistant", reasoning: "r" })).kind, "reasoning")
})
