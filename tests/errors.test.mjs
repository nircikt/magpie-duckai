import assert from "node:assert/strict"
import test from "node:test"

import { ApiError, asApiError, classifyUpstream, errorFrame, errorTypeOf, parseUpstreamBody } from "../src/errors.mjs"

test("418 挑战失败与出口风控分开归类", () => {
  const challenge = classifyUpstream(418, JSON.stringify({ type: "ERR_CHALLENGE" }), { model: "gpt-6-luna" })
  assert.equal(challenge.code, "challenge_failed")
  assert.match(challenge.message, /挑战/)
  assert.match(challenge.message, /gpt-6-luna/)

  const blocked = classifyUpstream(418, JSON.stringify({ type: "ERR_BN_LIMIT", overrideCode: "ee53" }))
  assert.equal(blocked.code, "upstream_client_rejected")
  assert.match(blocked.message, /ee53/)
})

test("额度用完映射成 429", () => {
  const mapped = classifyUpstream(200, JSON.stringify({ action: "error", type: "ERR_USER_LIMIT" }))
  assert.equal(mapped.status, 429)
  assert.equal(mapped.code, "rate_limited")
})

test("地区限制映射成 403", () => {
  const mapped = classifyUpstream(451, JSON.stringify({ type: "ERR_COUNTRY_NOT_SUPPORTED" }))
  assert.equal(mapped.status, 403)
  assert.equal(mapped.code, "upstream_country_not_supported")
})

test("未知 500 当成上游不可用", () => {
  const mapped = classifyUpstream(500, "oops")
  assert.equal(mapped.status, 503)
  assert.equal(mapped.code, "upstream_unavailable")
})

test("parseUpstreamBody 读 overrideCode 与 message", () => {
  const body = parseUpstreamBody(JSON.stringify({ type: "ERR_BN_LIMIT", overrideCode: "9fb9", message: "no" }))
  assert.equal(body.overrideCode, "9fb9")
  assert.equal(body.message, "no")
})

test("parseUpstreamBody 容忍 BOM 与数组信封", () => {
  const bom = parseUpstreamBody("\uFEFF" + JSON.stringify({ type: "ERR_USER_LIMIT", message: "no" }))
  assert.equal(bom.type, "ERR_USER_LIMIT")
  const arr = parseUpstreamBody(JSON.stringify([{ type: "ERR_CHALLENGE", message: "challenge" }]))
  assert.equal(arr.type, "ERR_CHALLENGE")
  assert.equal(arr.message, "challenge")
})

test("asApiError 保留状态与超时语义", () => {
  const timeout = asApiError(Object.assign(new Error("aborted"), { name: "TimeoutError" }))
  assert.equal(timeout.status, 504)
  const custom = asApiError(new ApiError("x", { status: 429, code: "rate_limited" }))
  assert.equal(custom.status, 429)
  assert.equal(custom.code, "rate_limited")
})

// ── 第四轮回归 ────────────────────────────────────────────────

test("parseUpstreamBody：嵌套信封不丢 type/message（回归：只读顶层 → 误判 502）", () => {
  const nested = parseUpstreamBody(JSON.stringify({ error: { type: "ERR_USER_LIMIT", message: "额度用尽", code: "limit" } }))
  assert.equal(nested.type, "ERR_USER_LIMIT")
  assert.equal(nested.message, "额度用尽")
  assert.equal(nested.code, "limit")
  assert.equal(classifyUpstream(200, JSON.stringify({ error: { type: "ERR_USER_LIMIT" } })).status, 429)
})

test("parseUpstreamBody：数组套数组与数组内 JSON 字符串（含 BOM）", () => {
  const deep = parseUpstreamBody(JSON.stringify([[{ type: "ERR_RATE_LIMIT", message: "slow down" }]]))
  assert.equal(deep.type, "ERR_RATE_LIMIT")
  assert.equal(deep.message, "slow down")

  const textItem = parseUpstreamBody(JSON.stringify(["﻿" + JSON.stringify({ type: "ERR_CONVERSATION_LIMIT" })]))
  assert.equal(textItem.type, "ERR_CONVERSATION_LIMIT")
})

test("errorFrame：type 与 errorResponse 同源（回归：硬编码 upstream_error 掩盖 429/401）", () => {
  const frame = JSON.parse(errorFrame(new ApiError("额度用尽", { status: 429, code: "rate_limited" })).replace(/^data: /, "").trim())
  assert.equal(frame.error.status, 429)
  assert.equal(frame.error.code, "rate_limited")
  assert.equal(frame.error.type, errorTypeOf(429, "rate_limited"))
  assert.notEqual(frame.error.type, "upstream_error")

  const unauthorized = JSON.parse(errorFrame(new ApiError("登录失效", { status: 401, code: "sign_in_required" })).replace(/^data: /, "").trim())
  assert.equal(unauthorized.error.type, errorTypeOf(401, "sign_in_required"))
})
