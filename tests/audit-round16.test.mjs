// 第十六轮自检回归：
// ① 上游新增 [WARN_CONVERSATION_LIMIT:<百分比>] —— 未登记时连它前面的 [DONE] 一起漏进正文；
// ② 生图 data[].size 用上游帧的标称宽高（1024x1024），与字节里的真实像素（1254x1254）不符。
// 全部离线，不打上游。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { collectFrames, readFrame } from "../src/relay.mjs"
import { imageResponseBody, imageSizeOf } from "../src/images.mjs"

const root = new URL("../", import.meta.url)
const sourceOf = (rel) => readFileSync(new URL(rel, root), "utf8")

const sse = (...events) => `${events.map((e) => `data: ${e}\n\n`).join("")}`
const asSource = (text) =>
  (async function* () {
    yield text
  })()

// 最小 JPEG 夹具：SOI + APP0 + SOF0（够解尺寸即可）
function jpegFixture(width, height) {
  const buf = Buffer.alloc(40)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xe0
  buf.writeUInt16BE(16, 4)
  buf.write("JFIF\0", 6, "latin1")
  buf[20] = 0xff
  buf[21] = 0xc0
  buf.writeUInt16BE(17, 22)
  buf[24] = 8
  buf.writeUInt16BE(height, 25)
  buf.writeUInt16BE(width, 27)
  return buf.toString("base64")
}

function pngFixture(width, height) {
  const buf = Buffer.alloc(33)
  buf.write("\x89PNG\r\n\x1a\n", 0, "latin1")
  buf.writeUInt32BE(13, 8)
  buf.write("IHDR", 12, "latin1")
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf.toString("base64")
}

// ---- ① 新标记 ----

test("帧尾 [DONE][WARN_CONVERSATION_LIMIT:71]：两个标记全剥且仍给 terminal（修前整段进正文）", () => {
  // 第十六轮实测原始帧： data: [DONE][WARN_CONVERSATION_LIMIT:71]
  // 修前网关流式正文："绿松石-77[DONE][WARN_CONVERSATION_LIMIT:71]"，finish_reason=stop 但 terminal 丢失。
  const read = readFrame("[DONE][WARN_CONVERSATION_LIMIT:71]")
  assert.equal(read.kind, "terminal", "整帧标记应被识别为终止帧")
  assert.equal(read.limitReached, false, "告警不是截断，finish_reason 不该变 length")

  const withText = readFrame('{"role":"assistant","message":"绿松石-77[DONE][WARN_CONVERSATION_LIMIT:71]"}')
  assert.equal(withText.text, "绿松石-77", "标记不能留在正文里")
  assert.equal(withText.terminal, true, "JSON 帧带 [DONE] 也要给 terminal")

  const bare = readFrame("绿松石-77[WARN_CONVERSATION_LIMIT:71]")
  assert.equal(bare.text, "绿松石-77")
  assert.equal(bare.terminal, undefined, "只有告警、没有 [DONE] 时不该终止")
})

test("未登记过的带下划线全大写标记也被当控制标记（防下一个新标记再漏一次）", () => {
  assert.deepEqual(readFrame("[SOME_FUTURE_MARKER:1]"), { kind: "ignored" })
  assert.equal(readFrame("你好[SOME_FUTURE_MARKER:1]").text, "你好")
  // 无下划线的形态仍只按名单处理：模型讲解协议时不会被吃掉（第七/九轮的实测场景）
  assert.equal(readFrame("结束标记写作 [DONEX]").text, "结束标记写作 [DONEX]")
})

test("标记只在帧尾剥：正文中间的同形标记原样保留", () => {
  const text = "上游会发 [WARN_CONVERSATION_LIMIT:70] 这种告警，然后才收尾。"
  assert.equal(readFrame(text).text, text)
})

test("collectFrames 端到端：告警帧不进正文，finish_reason 仍是 stop", async () => {
  const collected = await collectFrames(
    asSource(sse(JSON.stringify({ role: "assistant", message: "绿松石-77" }), "[DONE][WARN_CONVERSATION_LIMIT:71]")),
    { idleMs: 5_000 },
  )
  assert.equal(collected.content, "绿松石-77")
  assert.equal(collected.finishReason, "stop")
  assert.equal(collected.content.includes("[WARN_CONVERSATION_LIMIT"), false)
})

test("两处标记正则同源：帧尾剥离与 keepalive 判定都认新名单和兜底分支", () => {
  const source = sourceOf("src/relay.mjs")
  for (const name of ["TAIL_MARKERS", "KEEPALIVE_FRAME"]) {
    const at = source.indexOf(`const ${name}`)
    assert.ok(at > 0, `${name} 应存在`)
    const chunk = source.slice(at, at + 400)
    assert.match(chunk, /WARN_CONVERSATION_LIMIT/, `${name} 必须登记新标记`)
    assert.match(chunk, /\[A-Z\]\[A-Z0-9\]\*\(\?:_\[A-Z0-9\]\+\)\+/, `${name} 必须带「带下划线的大写标记」兜底分支`)
  }
})

// ---- ② 生图尺寸 ----

test("生图回包 size 用字节实测像素：帧标称 1024x1024 不覆盖真实的 1254x1254", () => {
  // 第十六轮实测：7/7 样本帧写 1024x1024，JPEG 真实像素 1254x1254（PIL 复核一致）；
  // 修前回包 data[].size = "1024x1024"。
  const body = imageResponseBody({
    created: 1,
    images: [{ base64: jpegFixture(1254, 1254), width: 1024, height: 1024, format: "jpeg" }],
    prompt: "圆形图标",
  })
  assert.equal(body.data[0].size, "1254x1254")
  assert.equal(body.data[0].mime_type, "image/jpeg")
})

test("实测优先于帧声明的格式；实测失败才退回帧值", () => {
  const mismatch = imageResponseBody({ created: 1, images: [{ base64: jpegFixture(640, 480), format: "png" }], prompt: "" })
  assert.equal(mismatch.data[0].mime_type, "image/jpeg", "帧说 png、字节是 JPEG 时以字节为准")

  const undecodable = imageResponseBody({
    created: 1,
    images: [{ base64: "not-an-image", width: 999, height: 888, format: "png" }],
    prompt: "",
  })
  assert.equal(undecodable.data[0].size, "999x888", "解不出真实像素时退回帧值，字段不能缺席")
  assert.equal(undecodable.data[0].mime_type, "image/png")
})

test("imageSizeOf 仍是唯一实测入口，imageResponseBody 不得再短路", () => {
  assert.deepEqual(imageSizeOf(pngFixture(512, 768)), { width: 512, height: 768, format: "png" })
  const source = sourceOf("src/images.mjs")
  assert.match(source, /const measured = imageSizeOf\(image\.base64\)\s*\n/, "必须是无条件实测")
  assert.equal(
    /image\.width\s*&&\s*image\.height\s*\?/.test(source),
    false,
    "帧有宽高就跳过实测的短路已删除，别退回去",
  )
})
