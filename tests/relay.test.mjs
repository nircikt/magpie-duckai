import assert from "node:assert/strict"
import test from "node:test"

import { collectFrames, collectImages, frames, readFrame, readImageFrame, stripMarkers, streamToOpenAI, withIdleWatchdog } from "../src/relay.mjs"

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
  await assert.rejects(() => collectFrames(source([raw])), /额度已耗尽/)
})

test("硬耗尽 429 含 brokeWords 让网关 fail-fast", async () => {
  const raw = sse({ action: "error", status: 429, type: "ERR_CONVERSATION_LIMIT", message: "daily cap" })
  await assert.rejects(() => collectFrames(source([raw])), /余额不足|credits exhausted/)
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

test("逐帧保留空格与换行（不把 token 粘成一块）", async () => {
  const raw = sse({ role: "assistant", message: "Hello" }) + sse({ role: "assistant", message: " world" }) + sse({ role: "assistant", message: "\n\nline" })
  const result = await collectFrames(source([raw]))
  assert.equal(result.content, "Hello world\n\nline")
})

test("正文里的字面 [DONE] 不会提前终止或泄漏原始 JSON", async () => {
  const raw = sse({ role: "assistant", message: "SSE 的结束标记写作 [DONE]，后面还有" }) + sse({ role: "assistant", message: "第二句" })
  const result = await collectFrames(source([raw]))
  assert.match(result.content, /第二句/)
  assert.doesNotMatch(result.content, /"role":/)
})

test("多行 data 拼成的 JSON 仍能解析", async () => {
  const raw = 'data: {"role":"assistant","me\n' + 'data: ssage":"多行"}\n\n'
  const result = await collectFrames(source([raw]))
  assert.equal(result.content, "多行")
})

test("只有 partial-image 不算成功结果", async () => {
  const raw = sse({ role: "partial-image", id: "i1", result: "PP", format: "png" }) + "data: [DONE]\n\n"
  const result = await collectImages(source([raw]))
  assert.equal(result.images.length, 0)
})

test("已取消的流推 499 错误帧", async () => {
  const controller = new AbortController()
  controller.abort()
  const stream = streamToOpenAI({ source: source([]), model: "gpt-6-luna", signal: controller.signal })
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  assert.match(text, /"status":499|"status": 499/)
})

test("流式空回答推错误帧而非 200 占位正文", async () => {
  const stream = streamToOpenAI({ source: source(["data: [DONE]\n\n"]), model: "gpt-6-luna" })
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  assert.match(text, /"status":502/)
  assert.doesNotMatch(text, /"content":"（Duck\.ai/)
})

test("空闲看门狗：只有 keepalive 无真实帧会超时", async () => {
  async function* keepaliveOnly() {
    yield "data: [PING]\n\n"
    await new Promise((resolve) => setTimeout(resolve, 80))
    yield "data: [PING]\n\n"
  }
  await assert.rejects(
    async () => {
      for await (const _frame of withIdleWatchdog(keepaliveOnly(), { idleMs: 30 })) {
        /* drain */
      }
    },
    /空闲超时/,
  )
})

test("空闲看门狗：真实帧续期不超时", async () => {
  async function* realFrames() {
    yield 'data: {"role":"assistant","message":"a"}\n\n'
    await new Promise((resolve) => setTimeout(resolve, 20))
    yield 'data: {"role":"assistant","message":"b"}\n\n'
  }
  const out = []
  for await (const frame of withIdleWatchdog(realFrames(), { idleMs: 60 })) out.push(frame)
  assert.equal(out.length, 2)
})

test("空闲看门狗：持续 PING 无真实帧也会超时（keepalive 不续期）", async () => {
  async function* pingForever() {
    for (let i = 0; i < 12; i++) {
      yield "data: [PING]\n\n"
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  await assert.rejects(
    async () => {
      for await (const _frame of withIdleWatchdog(pingForever(), { idleMs: 40 })) {
        /* drain */
      }
    },
    /空闲超时/,
  )
})
