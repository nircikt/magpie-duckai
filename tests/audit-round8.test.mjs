// 第八轮自检回归（1.1.8）：错误信封 parity、双前缀、状态重复、取消不缓存、目录世代竞态。
import assert from "node:assert/strict"
import test from "node:test"

const errors = await import("../src/errors.mjs")
const { errorResponse, errorFrame, errorResponseOf, asApiError, classifyUpstream, ApiError, CODES } = errors
const images = await import("../src/images.mjs")
const models = await import("../src/models.mjs")
const { DuckAiPlugin } = await import("../index.mjs")

const anon = { type: "oauth", access: "anonymous", refresh: "", expires: 0, accountId: "匿名 测试", uid: "anon-r8" }

test("信封 parity：非流式与流式错误对象都带 param:null", async () => {
  const response = errorResponse(502, CODES.upstreamError, "boom")
  const body = JSON.parse(await response.text())
  assert.equal(body.error.param, null, "非流式信封应带 param")
  assert.equal(body.error.status, 502)
  const frame = errorFrame(new ApiError("boom2", { status: 502, code: CODES.upstreamError }))
  const parsed = JSON.parse(frame.replace(/^data: /, "").trim())
  assert.equal(parsed.error.param, null, "流式错误帧应带 param")
})

test("插件文案不再自带 Duck.ai 前缀（宿主会再拼一层，双前缀实测事故）", () => {
  const sources = [
    ["ERR_MODEL_INVALID", classifyUpstream(418, JSON.stringify({ type: "ERR_MODEL_INVALID" })).message],
    [null, classifyUpstream(404, JSON.stringify({ type: "ERR_MODEL_INVALID" })).message],
    [null, classifyUpstream(403, JSON.stringify({ type: "ERR_COUNTRY_NOT_SUPPORTED" })).message],
    [null, classifyUpstream(503, JSON.stringify({ type: "ERR_UPSTREAM", message: "down" })).message],
    [null, classifyUpstream(502, "not json at all").message],
    [null, classifyUpstream(418, JSON.stringify({ type: "ERR_CHALLENGE", message: "captcha" })).message],
  ]
  for (const [label, message] of sources) {
    assert.ok(!message.startsWith("Duck.ai"), `${label ?? ""} 文案不该以 Duck.ai 开头：${message}`)
  }
  // 生图端点的 size 400 与 chat 未知模型 404 同理
  assert.throws(
    () => images.readImageRequest({ prompt: "p", size: "1024x1024" }),
    (error) => !error.message.startsWith("Duck.ai"),
  )
})

test("404 空体不再自重复：「上游返回 HTTP 404」而不是「HTTP 404：HTTP 404」", () => {
  const bare = classifyUpstream(404, "")
  assert.equal(bare.message, "上游返回 HTTP 404", `实收：${bare.message}`)
  assert.ok(!bare.message.includes("HTTP 404：HTTP 404"))
  const withBody = classifyUpstream(404, JSON.stringify({ type: "ERR_NOPE", message: "missing" }))
  assert.ok(withBody.message.includes("missing"), "有 body 时保留详情")
  // 400/413 与 5xx/502 同型修复
  assert.equal(classifyUpstream(400, "").message, "上游返回 HTTP 400")
  assert.equal(classifyUpstream(503, "").message, "上游暂时不可用（HTTP 503）")
  // 落到兜底 502 的入口是「未分类的 4xx」（5xx 会先被上一支接走）
  assert.equal(classifyUpstream(405, "").message, "上游返回无法归类的结果（HTTP 405）")
})

test("429 带 Retry-After 头、signIn 透传 x-magpie-sign-in 头", () => {
  const rateLimited = errorResponseOf(
    new ApiError("限流", { status: 429, code: CODES.rateLimited, retryHint: "rate-limited" }),
  )
  assert.equal(rateLimited.status, 429)
  assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1, "429 必须带 Retry-After")

  const expired = errorResponseOf({ status: 403, code: CODES.signInRequired, signIn: "expired", message: "过期" })
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(expired.status, 403)

  // asApiError 对「普通对象 + signIn」也要保住 signIn（早先只带 status/code/retryHint）
  const mapped = asApiError({ status: 403, code: CODES.signInRequired, signIn: "expired", message: "obj" })
  assert.equal(mapped.signIn, "expired")
  assert.ok(mapped instanceof ApiError)
})

test("adoptCatalogue 世代守卫：世代不匹配的落地整份丢弃", () => {
  const { adoptCatalogue, resetCatalogue, catalogueStale, catalogueGenerationNow } = models
  resetCatalogue()
  const generation = catalogueGenerationNow()
  const payload = { models: [{ id: "gen-test", name: "Gen", accessTier: ["free"] }] }
  assert.equal(adoptCatalogue(payload, { generation }), true, "世代一致时正常落地")
  assert.equal(catalogueStale(Date.now()), false, "目录已写入")
  resetCatalogue() // dispose：世代 +1
  assert.equal(catalogueGenerationNow(), generation + 1)
  assert.equal(
    adoptCatalogue(payload, { generation }),
    false,
    "老实例在 dispose 后落地的目录必须整份丢弃",
  )
  assert.equal(catalogueStale(Date.now()), true, "不能把旧目录+新时间戳写回去")
  resetCatalogue() // 清理，避免污染其它测试
})

test("cardActions 门禁：=== true 才给 3 个动作，缺省不给", async () => {
  const usageOf = async (magpie) => {
    const plugin = await DuckAiPlugin({ magpie }, { fetch: async () => new Response("{}", { status: 200 }) })
    const loader = await plugin.auth.loader(async () => anon)
    // usage() 的动作挂在 auth.usage() 回包上；这里直接调 auth.usage 的契约入口
    const usage = await plugin.auth.usage(async () => undefined, undefined, {})
    return usage
  }
  const withActions = await usageOf({ cardActions: true })
  const ids = (withActions?.actions ?? []).map((a) => a?.id)
  assert.deepEqual(ids, ["open-duckai", "open-plans", "refresh-models"], `实收：${JSON.stringify(ids)}`)
  const without = await usageOf({})
  assert.equal(without?.actions, undefined, "缺省 cardActions 不给动作")
})

