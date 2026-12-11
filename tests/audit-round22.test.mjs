// 第 22 轮全面自检回归：取消/超时不得被降级成 503（BUG #257）
//
// 修前实测（同名探针，注入 fetchImpl 直抛 ApiError(499)）：
//   chatCalls=2
//   RESULT status=503 code=upstream_unavailable
//          msg="连不上挑战端点（网络或代理不可用）：请求已被取消"
//   EXPECTED status=499 → DOWNGRADED
// 线上对应形态（routing/2026-12-11.jsonl）：
//   {"id":"duckai","model":"gpt-6-luna","status":503,"ms":5601,
//    "error":"Duck.ai: 连不上上游：请求已被取消","again":1000}
//   {"id":"duckai","status":503,"ms":8599,"queued":4391,"again":1000,...}
//   {"id":"duckai","status":503,"ms":969,"again":2000,...}
// 三条 503 各带一轮网关重试：用户已点停止，插件回「上游不可用」，网关按 failRate 又发两轮，
// 白烧匿名额度、白占一条 maxConcurrency=1 的出口。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ChallengeManager } from "../src/challenge.mjs"
import { __testables } from "../src/upstream.mjs"
import { ApiError, CODES } from "../src/errors.mjs"

const { challengeLeaseError } = __testables

function challengeError(message, status, type) {
  return Object.assign(new Error(message), { name: "ChallengeError", status, type, message })
}

test("BUG #257 挑战端点取消 ChallengeError(499) → 499 kept，不再降级成 503", () => {
  const error = challengeLeaseError(challengeError("请求已被取消", 499, "canceled"), null)
  assert.equal(error.status, 499)
  assert.equal(error.code, CODES.invalidRequest)
  assert.equal(error.signIn, "kept")
})

test("BUG #257 挑战端点超时 ChallengeError(504) → 504 upstream_timeout", () => {
  const error = challengeLeaseError(challengeError("等待上游超时", 504, "timeout"), null)
  assert.equal(error.status, 504)
  assert.equal(error.code, CODES.upstreamTimeout)
})

test("BUG #257 传输层 ApiError(499) 也从 challengeLeaseError 原样透传", () => {
  const error = challengeLeaseError(new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest }), null)
  assert.equal(error.status, 499)
  assert.equal(error.signIn, "kept")
})

test("BUG #257 未分类的 network_error 仍兜底 503（不误伤原有分类）", () => {
  const error = challengeLeaseError(challengeError("connect ECONNRESET", 502, "network_error"), null)
  assert.equal(error.status, 503)
  assert.equal(error.code, CODES.upstreamUnavailable)
})

test("BUG #257 宿主 signal 已 abort 时优先返回 cancelError（499/504 按 reason 分）", () => {
  const ac = new AbortController()
  ac.abort(new Error("user cancel"))
  const error = challengeLeaseError(new Error("whatever"), ac.signal)
  assert.equal(error.status, 499)
  assert.equal(error.code, CODES.invalidRequest)
})

test("BUG #257 _fetchWithTimeout 保留 ChallengeError.status 与 type=canceled", async () => {
  const mgr = new ChallengeManager({
    userAgent: "UA-r22-test",
    fetchImpl: async () => {
      throw new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest })
    },
    baseUrl: "https://duck.ai",
  })
  let thrown
  try {
    await mgr._fetchWithTimeout("https://duck.ai/duckchat/v1/status", {}, 2000)
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown)
  assert.equal(thrown.name, "ChallengeError")
  assert.equal(thrown.status, 499)
  assert.equal(thrown.type, "canceled")
  assert.equal(thrown.retriable, false)
})

test("BUG #257 _fetchWithTimeout 不再覆盖 init.signal（宿主取消即时传播）", async () => {
  let seenSignal = null
  const mgr = new ChallengeManager({
    userAgent: "UA-r22-test-2",
    fetchImpl: async (_url, init) => {
      seenSignal = init?.signal ?? null
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    },
    baseUrl: "https://duck.ai",
  })
  const ac = new AbortController()
  await mgr._fetchWithTimeout("https://duck.ai/duckchat/v1/status", { signal: ac.signal }, 2000)
  assert.ok(seenSignal)
  assert.equal(seenSignal.aborted, false)
  ac.abort(new Error("user cancel"))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(seenSignal.aborted, true)
})

test("BUG #257 源码不变量：两个降级点显式透传，signal 合并，无 init.signal 覆盖", () => {
  const up = readFileSync(new URL("../src/upstream.mjs", import.meta.url), "utf8")
  const ch = readFileSync(new URL("../src/challenge.mjs", import.meta.url), "utf8")
  assert.match(up, /const passthrough = Number\(error\?\.status\)/, "challengeLeaseError 缺 passthrough")
  assert.match(up, /const transportStatus = Number\(error\?\.status\)/, "sendChat catch 缺 transportStatus")
  assert.match(ch, /carried === 499 \|\| carried === 504/, "_fetchWithTimeout 缺 499/504 保留")
  assert.match(ch, /AbortSignal\.any\(\[controller\.signal, callerSignal\]\)/, "两个 signal 未合并")
  assert.ok(!/signal: controller\.signal \}\)/.test(ch), "不得再覆盖 init.signal")
})
