import assert from "node:assert/strict"
import test from "node:test"

import { ApiError, asApiError, classifyUpstream, parseUpstreamBody } from "../src/errors.mjs"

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
