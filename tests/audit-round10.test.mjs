// 第十轮自检回归（1.1.10）：目录 catch ReferenceError、takeChatGap 499/504、
// asApiError 取消分类、403 鉴权判据带 code、BMP CORE 头。
import assert from "node:assert/strict"
import test from "node:test"

import { asApiError, classifyUpstream, ApiError, CODES } from "../src/errors.mjs"
import { imageSizeOf } from "../src/images.mjs"
import * as upstream from "../src/upstream.mjs"
import { DuckAiPlugin } from "../index.mjs"

const { takeChatGap, challengeLeaseError, markChatSent } = upstream.__testables

test("refreshCatalogue 的 catch 不再 ReferenceError：目录拉取失败回退静态表（修前整个 provider.models() 抛错）", async () => {
  const plugin = await DuckAiPlugin({}, { fetch: async () => { throw new Error("network down") } })
  // 修前：listCatalogue 失败进 catch → catch 引用 try 块内的 generation → ReferenceError 冲出
  const table = await plugin.provider.models(undefined, {})
  assert.ok(Array.isArray(table) || typeof table === "object", "models() 必须正常返回")
  assert.ok(Object.getOwnPropertySymbols(table).length >= 1, "应带上 FELL_BACK 兜底标记")
})

test("takeChatGap：TimeoutError → 504（修前恒 499 用户取消）", async () => {
  // 打点由 markChatSent 负责（第十一轮改动）：没有基准就不会有等待窗，必须显式打点。
  markChatSent()
  const signal = AbortSignal.timeout(30)
  await assert.rejects(
    () => takeChatGap(signal),
    (error) => error instanceof ApiError && error.status === 504 && error.code === CODES.upstreamTimeout,
  )
})

test("takeChatGap：用户主动取消 → 499", async () => {
  markChatSent()
  const controller = new AbortController()
  const pending = takeChatGap(controller.signal)
  controller.abort()
  await assert.rejects(
    () => pending,
    (error) => error instanceof ApiError && error.status === 499,
  )
})

test("challengeLeaseError：本地求解失败 fail-fast 500（修前伪装成 503 上游不可用）", () => {
  const mapped = challengeLeaseError({ type: "challenge_solve_failed", message: "jsdom boom" }, undefined)
  assert.equal(mapped.status, 500)
  assert.equal(mapped.signIn, "kept")
  const upstream503 = challengeLeaseError({ message: "connect ECONNREFUSED" }, undefined)
  assert.equal(upstream503.status, 503, "网络类失败保持 503 upstream")
})

test("asApiError：裸 AbortError → 499，TimeoutError → 504（修前全部 504）", () => {
  const canceled = asApiError(Object.assign(new Error("user stop"), { name: "AbortError" }))
  assert.equal(canceled.status, 499)
  assert.equal(canceled.code, CODES.invalidRequest)
  const timeout = asApiError(Object.assign(new Error("aborted"), { name: "TimeoutError" }))
  assert.equal(timeout.status, 504)
})

test("classifyUpstream 403：鉴权 code（无 type）也判登录失效（修前 503+kept）", () => {
  const mapped = classifyUpstream(403, JSON.stringify({ error: { code: "auth_expired", message: "token invalid" } }))
  assert.equal(mapped.signIn, "expired")
  // 非 JSON 的 WAF 页仍保持 kept
  const waf = classifyUpstream(403, "<html>Access denied</html>")
  assert.equal(waf.signIn, "kept")
})

test("imageSizeOf：BMP BITMAPCOREHEADER(12) 不再解出垃圾值", () => {
  // CORE 头：BM + fileSize(4) + reserved(4) + dataOffset(4) + DIB size=12 + w2 + h2 + planes2 + bpp2
  const core = Buffer.alloc(30)
  core.write("BM", 0, "ascii")
  core.writeUInt32LE(12, 14)
  core.writeUInt16LE(321, 18)
  core.writeInt16LE(-123, 20)
  core.writeUInt16LE(1, 22)
  core.writeUInt16LE(24, 24)
  const dims = imageSizeOf(core.toString("base64"))
  assert.equal(dims.width, 321, `实收：${JSON.stringify(dims)}`)
  assert.equal(dims.height, 123)
  // INFO 头(40) 路径保持不变
  const info = Buffer.alloc(40)
  info.write("BM", 0, "ascii")
  info.writeUInt32LE(40, 14)
  info.writeInt32LE(640, 18)
  info.writeInt32LE(-480, 22)
  const dims2 = imageSizeOf(info.toString("base64"))
  assert.equal(dims2.width, 640)
  assert.equal(dims2.height, 480)
})
