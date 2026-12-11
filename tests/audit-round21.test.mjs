// round21 audit tests — challenge pending timestamp regression (#255) + route/usage parity guards
import test from "node:test"
import assert from "node:assert/strict"
import { ChallengeManager } from "../src/challenge.mjs"
import { completionOf } from "../src/relay.mjs"
import { readFileSync } from "node:fs"

test("#255 求解失败回填 _pending 时保留原始 _pendingAt，不让 staleness 倒计时重置", async () => {
  const fetchImpl = async () => { throw new Error("network mocked") }
  const mgr = new ChallengeManager({ pendingTtlMs: 60000, challengeTtlMs: 90000, fetchImpl })
  mgr._solveLocked = async () => { throw new Error("solve failed (injected)") }
  const original = Date.now() - 5000
  mgr._pending = Buffer.from("(function(){return {client_hashes:[]}})()").toString("base64")
  mgr._pendingAt = original
  mgr._version = { value: "test-version", at: Date.now(), tag: "test", sha: "test" }
  mgr._refreshVersionIfStaleLocked = async () => {}
  // 直接测 _ensureSolvedLocked 的失败回填语义（绕过 acquire 的消费/状态清理）。
  await assert.rejects(() => mgr._ensureSolvedLocked("test"), /solve failed/)
  assert.equal(mgr._pending.startsWith("KGZ1bmN0aW9uKCl7cmV0"), true)
  assert.equal(mgr._pendingAt, original, "失败后必须保留原始接收时刻")
})

test("#255 过期的 pending 在求解失败后仍能触发 stalePendingDropped（下次重取 /status）", async () => {
  const fetchImpl = async () => { throw new Error("network mocked") }
  const mgr = new ChallengeManager({ pendingTtlMs: 60000, challengeTtlMs: 90000, fetchImpl })
  mgr._solveLocked = async () => { throw new Error("solve failed (injected)") }
  // 直接调用 _ensureSolvedLocked，避免 acquire 消费 solved 后的状态影响第二轮。
  mgr._version = { value: "test-version", at: Date.now(), tag: "test", sha: "test" }
  mgr._refreshVersionIfStaleLocked = async () => {}
  mgr._pending = Buffer.from("(function(){return {client_hashes:[]}})()").toString("base64")
  mgr._pendingAt = Date.now() - 70000
  await assert.rejects(() => mgr._ensureSolvedLocked("test"), /network mocked/) // 过期被丢 → 重取 /status（mock 抛错）
  assert.equal(mgr._stats.stalePendingDropped, 1)
  mgr._pending = Buffer.from("(function(){return {client_hashes:[]}})()").toString("base64")
  mgr._pendingAt = Date.now() - 70000
  await assert.rejects(() => mgr._ensureSolvedLocked("test"), /network mocked/)
  assert.equal(mgr._stats.stalePendingDropped, 2)
})

test("models.retrieve 前缀归一化（源码契约：duckai|duck.ai|duckduckgo）", () => {
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(src, /replace\(\/\^\(\?:duckai\|duck\\\.ai\|duckduckgo\)\\\/\//i)
})

test("usage 估算：4 字符/token 两路同源（completionOf 真值）", () => {
  const c = completionOf({ id: "x", model: "m", created: 0, content: "你好世界", promptChars: 100 })
  assert.equal(c.usage.completion_tokens, 1)
  assert.equal(c.usage.prompt_tokens, 25)
})
