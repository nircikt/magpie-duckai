// 第七轮（批次 C）回归：图像尺寸自解、size 校验单条化、JWT exp 闸、付费模型 free:false。
// 全部离线，不打上游。
import assert from "node:assert/strict"
import test from "node:test"

import { imageSizeOf, imageResponseBody, readImageRequest } from "../src/images.mjs"
import { statusOfAuth, subscriptionMeta } from "../src/auth.mjs"
import { magpieModel } from "../src/models.mjs"
import { ApiError } from "../src/errors.mjs"

// ---- 最小图像夹具：只造头部，够解尺寸即可 ----
function pngFixture(width, height) {
  const buf = Buffer.alloc(33)
  buf.write("\x89PNG\r\n\x1a\n", 0, "latin1")
  buf.writeUInt32BE(13, 8) // IHDR 长度
  buf.write("IHDR", 12, "latin1")
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf.toString("base64")
}

function jpegFixture(width, height) {
  const buf = Buffer.alloc(40)
  buf[0] = 0xff; buf[1] = 0xd8 // SOI
  buf[2] = 0xff; buf[3] = 0xe0 // APP0
  buf.writeUInt16BE(16, 4) // APP0 段长（含长度自身）
  buf.write("JFIF\0", 6, "latin1")
  buf[20] = 0xff; buf[21] = 0xc0 // SOF0
  buf.writeUInt16BE(17, 22)
  buf[24] = 8 // 精度
  buf.writeUInt16BE(height, 25)
  buf.writeUInt16BE(width, 27)
  return buf.toString("base64")
}

function gifFixture(width, height) {
  const buf = Buffer.alloc(26)
  buf.write("GIF89a", 0, "latin1")
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  return buf.toString("base64")
}

function webpFixture(width, height) {
  const buf = Buffer.alloc(32)
  buf.write("RIFF", 0, "latin1")
  buf.writeUInt32LE(24, 4)
  buf.write("WEBP", 8, "latin1")
  buf.write("VP8X", 12, "latin1")
  buf.writeUInt32LE(10, 16)
  buf[20] = 0 // flags
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf.toString("base64")
}

const jwt = (payload) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`
}
const PRO = [{ product: "duck.ai", name: "pro" }]

// ---- 图像尺寸 ----
test("imageSizeOf 从 base64 头解出 PNG/JPEG/GIF/WebP 的真实尺寸", () => {
  assert.deepEqual(imageSizeOf(pngFixture(1024, 1536)), { width: 1024, height: 1536, format: "png" })
  assert.deepEqual(imageSizeOf(jpegFixture(1536, 1024)), { width: 1536, height: 1024, format: "jpg" })
  assert.deepEqual(imageSizeOf(gifFixture(320, 240)), { width: 320, height: 240, format: "gif" })
  assert.deepEqual(imageSizeOf(webpFixture(800, 600)), { width: 800, height: 600, format: "webp" })
})

test("imageSizeOf 解不出就返回 null，不抛异常", () => {
  assert.equal(imageSizeOf(""), null)
  assert.equal(imageSizeOf(Buffer.from("不是图像").toString("base64")), null)
  assert.equal(imageSizeOf(undefined), null)
})

test("imageResponseBody：上游没给宽高时自解尺寸与 mime，给了也以实测为准（第十六轮改）", () => {
  // 修前：上游图像帧不带 width/height 时 data[].size 直接缺席，客户端无从排版/校验。
  const bare = imageResponseBody({ created: 1, images: [{ base64: pngFixture(512, 768) }], prompt: "一只猫" })
  assert.equal(bare.data[0].size, "512x768")
  assert.equal(bare.data[0].mime_type, "image/png")
  assert.equal(bare.data[0].revised_prompt, "一只猫")

  const jpeg = imageResponseBody({ created: 1, images: [{ base64: jpegFixture(640, 480) }], prompt: "" })
  assert.equal(jpeg.data[0].mime_type, "image/jpeg", "jpg 要映射成 image/jpeg")
  assert.equal(jpeg.data[0].size, "640x480")

  const told = imageResponseBody({
    created: 1,
    images: [{ base64: pngFixture(512, 768), width: 999, height: 888, format: "png" }],
    prompt: "x",
  })
  // 第十六轮实测：上游帧的 width/height 是标称值（7/7 样本 1024x1024，真实像素 1254x1254），
  // 所以帧值不再覆盖实测值 —— 早先这里断言的是 "999x888"（以帧为准），会把标称值当事实发出去。
  assert.equal(told.data[0].size, "512x768", "尺寸以字节头实测为准，帧里的标称值不能覆盖")

  // usage 一律不编造：生图回包里没有 token 用量就不给这个键（修前审计担心的「填 0」不存在，这里钉死）
  assert.equal("usage" in bare, false)
})

test("readImageRequest：size 非 auto 只有一条 400，文案自洽；大小写与空格归一", () => {
  // 修前：4 元素 SIZES 白名单 + 两条各自可达的 400，"1024x1024" 先过白名单再撞第二条，
  // 两条文案互相矛盾（"只接受 auto" vs "请省略 size 或用 auto"）。
  for (const size of ["1024x1024", "512x512", "auto ", " AUTO"]) {
    const normalized = String(size).trim().toLowerCase()
    if (normalized === "auto") {
      assert.equal(readImageRequest({ prompt: "x", size }).size, "auto", `size=${size} 应归一成 auto`)
      continue
    }
    assert.throws(() => readImageRequest({ prompt: "x", size }), ApiError)
  }
  let caught = null
  try {
    readImageRequest({ prompt: "x", size: "1024x1024" })
  } catch (error) {
    caught = error
  }
  assert.equal(caught?.status, 400)
  assert.match(caught.message, /size=1024x1024/)
  assert.match(caught.message, /省略 size 或写 auto/)
  assert.ok(!/只接受 auto，收到/.test(caught.message), "旧的第一条矛盾文案不该再出现")
})

// ---- JWT exp 闸 ----
test("statusOfAuth：JWT 过期就不给付费模型并标 expired/signIn（修前照旧报已登录）", () => {
  const past = Math.floor(Date.now() / 1000) - 3600
  const future = Math.floor(Date.now() / 1000) + 3600
  const expiredAuth = { key: jwt({ email: "pro@example.com", exp: past, entitlements: PRO }) }
  const liveAuth = { key: jwt({ email: "pro@example.com", exp: future, entitlements: PRO }) }

  const expired = statusOfAuth(expiredAuth)
  assert.equal(expired.anonymous, false, "订阅账号不该被当成匿名")
  assert.equal(expired.expired, true)
  assert.equal(expired.signIn, "expired")
  assert.deepEqual(expired.paidIds, [], "过期就不该把付费模型列出来让用户点了吃 401")
  assert.deepEqual(expired.entitlements, [])
  assert.equal(expired.plan, "")
  assert.equal(expired.label, "pro@example.com", "标签仍要能认出是哪个账号")

  const live = statusOfAuth(liveAuth)
  assert.equal(live.expired, false)
  assert.equal(live.signIn, undefined)
  assert.equal(live.plan, "pro")
  assert.ok(live.paidIds.length > 0, "未过期的 pro 账号应拿到付费模型")
  assert.deepEqual(live.entitlements, ["pro"])

  // 可注入 now：过期判断必须能被测试钉住，不能只依赖真实时钟
  assert.equal(statusOfAuth(liveAuth, { now: (future + 10) * 1000 }).expired, true)
  assert.equal(subscriptionMeta(liveAuth.key).exp, future)
})

test("statusOfAuth：匿名与空账号路径不受 exp 闸影响", () => {
  const anon = statusOfAuth({ key: "anonymous" })
  assert.equal(anon.anonymous, true)
  assert.equal(anon.expired, undefined)
  assert.deepEqual(anon.paidIds, [])
  const none = statusOfAuth(null)
  assert.equal(none.anonymous, true)
})

// ---- 模型契约字段 ----
test("付费档显式 free:false（不带 rate/cost），免费档 free:true + rate:0", () => {
  const free = magpieModel({ id: "f1", name: "F1", tier: "free", vision: false, efforts: [], webSearch: false })
  assert.equal(free.free, true)
  assert.equal(free.rate, 0)

  for (const tier of ["plus", "pro"]) {
    const paid = magpieModel({ id: `p-${tier}`, name: "P", tier, vision: false, efforts: [], webSearch: false })
    // 修前付费档一个键都不带 → 宿主拿到 undefined 而不是 false，「是否免费」的分支全走默认路。
    assert.equal(paid.free, false, `${tier} 档必须显式 free:false`)
    assert.equal("rate" in paid, false, "订阅制没有可信的每 token 单价，rate/cost 宁可不给也不能编")
    assert.equal("cost" in paid, false)
    assert.equal(typeof paid.tag, "string", "tag 仍要给（宿主页签排序用）")
  }
})

// ---- 错误文案不结巴 ----
test("模型 404 文案不带 Duck.ai 前缀（宿主会再加一层）", async () => {
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("../index.mjs", import.meta.url), "utf8"))
  assert.ok(!source.includes("`Duck.ai 没有这个模型"), "插件文案里不该再带 Duck.ai 前缀")
  assert.ok(source.includes("`没有这个模型"), "应保留不带前缀的文案")
})
