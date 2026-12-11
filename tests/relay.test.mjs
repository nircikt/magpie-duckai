import assert from "node:assert/strict"
import test from "node:test"

import { collectFrames, collectImages, frames, readFrame, readImageFrame, streamToOpenAI, withIdleWatchdog } from "../src/relay.mjs"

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
  // 走生产路径：stripMarkers 是死代码（无锚全剥），已删；剥标记一律由 readFrame/splitTailMarkers 负责。
  assert.equal(readFrame("你好[PING][DONE]").text, "你好")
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

// ── 第四轮回归 ────────────────────────────────────────────────

test("frames：上游最后一个事件缺结尾空行时不泄漏 data: 前缀", async () => {
  const result = await collectFrames(source(['data: {"role":"assistant","message":"hi"}']))
  assert.equal(result.content, "hi")
})

test("frames：多行 data 末行无换行仍按行解析", async () => {
  const out = []
  for await (const frame of frames(source(['data: {"role":"assistant","me\n', 'data: ssage":"多行"}']))) out.push(frame)
  assert.deepEqual(out, ['{"role":"assistant","me\nssage":"多行"}'])
})

test("frames：单换行结尾不给正文追加多余换行", async () => {
  const out = []
  for await (const frame of frames(source(["data: hello\n"]))) out.push(frame)
  assert.deepEqual(out, ["hello"])
})

test("frames：末尾残留的 SSE 元信息行被忽略", async () => {
  const out = []
  for await (const frame of frames(source(["event: message"]))) out.push(frame)
  assert.deepEqual(out, [])
})

test("readFrame：JSON 正文里的字面控制标记不被误剥", async () => {
  const raw = sse({ role: "assistant", message: "duck.ai 用 [PING] 做心跳，[CHAT_TITLE:x] 更新标题" })
  const result = await collectFrames(source([raw]))
  assert.equal(result.content, "duck.ai 用 [PING] 做心跳，[CHAT_TITLE:x] 更新标题")
})

test("readFrame：JSON 正文中部的 [DONE] 不终止流", async () => {
  const raw = sse({ role: "assistant", message: "结束标记写作 [DONE] 但正文继续" }) + sse({ role: "assistant", message: "第二句" })
  const result = await collectFrames(source([raw]))
  assert.match(result.content, /第二句/)
  assert.match(result.content, /\[DONE\]/)
})

test("readFrame：裸文本中部的 [DONE] 不误判终止", async () => {
  const raw = "前文 [DONE] 后文\n\n" + sse({ role: "assistant", message: "第二句" })
  const result = await collectFrames(source([raw]))
  assert.match(result.content, /前文/)
  assert.match(result.content, /第二句/)
})

test("readFrame：帧尾标记仍按既有契约剥离并终止", () => {
  const tail = readFrame("你好[PING][DONE]")
  assert.equal(tail.kind, "text")
  assert.equal(tail.text, "你好")
  assert.equal(tail.terminal, true)
  assert.equal(readFrame("[PING]").kind, "ignored")
  assert.equal(readFrame("[DONE]").kind, "terminal")
})

test("collectFrames：只有 reasoning 无正文不算空回答（与非流式 502 / 流式 200 对齐）", async () => {
  const result = await collectFrames(source([sse({ role: "assistant", reasoning: "只想了一下" })]))
  assert.equal(result.empty, false)
  assert.equal(result.content, "")
  assert.equal(result.reasoning, "只想了一下")
})

test("空闲看门狗：消费方背压停顿不误判 504", async () => {
  // 源里必须有真实 await：早先这个夹具两帧都是同步 yield，next() 在微任务里就落定、
  // 永远赢过 setTimeout(0)，于是「基准被夹成 now-idleMs、delay 恒 0」的真 bug 测不出来
  // （同一份代码：同步源全绿，源每帧 await 8ms 就收完第 1 帧抛 504）。这条现在是真回归锁。
  async function* twoFrames() {
    await new Promise((resolve) => setTimeout(resolve, 8))
    yield 'data: {"role":"assistant","message":"a"}\n\n'
    await new Promise((resolve) => setTimeout(resolve, 8))
    yield 'data: {"role":"assistant","message":"b"}\n\n'
  }
  const out = []
  for await (const frame of withIdleWatchdog(twoFrames(), { idleMs: 40 })) {
    out.push(frame)
    await new Promise((resolve) => setTimeout(resolve, 120)) // 消费方停顿远超 idleMs
  }
  assert.equal(out.length, 2)
})

test("空闲看门狗：超时调用 onCancel 取消底层，且不被挂死源拖住", async () => {
  let cancelled = false
  async function* hanging() {
    yield 'data: {"role":"assistant","message":"a"}\n\n'
    await new Promise(() => {})
  }
  const started = Date.now()
  await assert.rejects(async () => {
    for await (const _frame of withIdleWatchdog(hanging(), { idleMs: 30, onCancel: () => (cancelled = true) })) {
      /* drain */
    }
  }, /空闲超时/)
  assert.equal(cancelled, true)
  assert.ok(Date.now() - started < 3_000, `清理耗时 ${Date.now() - started}ms，不该被挂死源拖住`)
})

test("collectFrames：看门狗超时时透传 onCancel（回归：非流式路径无兜底取消）", async () => {
  let cancelled = false
  async function* hanging() {
    yield 'data: {"role":"assistant","message":"a"}\n\n'
    await new Promise(() => {})
  }
  await assert.rejects(
    () => collectFrames(hanging(), { idleMs: 30, onCancel: () => (cancelled = true) }),
    /空闲超时/,
  )
  assert.equal(cancelled, true)
})
