// 第九轮自检回归（1.1.9）：idleMs 负值、JSON 帧尾 terminal、字符串 error 帧、
// state 读失败不写分支、checkin persisted:false 契约、challenge 滚动链保留。
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { readFrame, withIdleWatchdog } from "../src/relay.mjs"

test("idleMs 负值回落默认 120s（修前被夹成 1ms → 全部流瞬间 504）", async () => {
  async function* slowSource() {
    await new Promise((resolve) => setTimeout(resolve, 30))
    yield "data: 你好\n\n"
    yield "data: [DONE]\n\n"
  }
  const out = []
  for await (const frame of withIdleWatchdog(slowSource(), { idleMs: -5 })) out.push(frame)
  assert.deepEqual(out, ["data: 你好\n\n", "data: [DONE]\n\n"], "负 idleMs 不该让看门狗立刻杀流")
  // 0 / NaN 同样回落默认
  const out2 = []
  for await (const frame of withIdleWatchdog(slowSource(), { idleMs: 0 })) out2.push(frame)
  assert.equal(out2.length, 2)
})

test("JSON 帧正文非空且帧尾带 [DONE] → text + terminal（与裸文本路径同源）", () => {
  const bare = readFrame("你好[DONE]")
  assert.equal(bare.kind, "text")
  assert.equal(bare.terminal, true)
  const json = readFrame(JSON.stringify({ role: "assistant", message: "你好[DONE]" }))
  assert.equal(json.kind, "text")
  assert.equal(json.text, "你好")
  assert.equal(json.terminal, true, "JSON 路径早先丢 terminal，同一形态两条路径结论相反")
})

test("字符串 error 帧（{\"error\":\"boom\"}）不再被静默吞掉", () => {
  const frame = readFrame(JSON.stringify({ error: "boom" }))
  assert.equal(frame.kind, "error", `实收：${JSON.stringify(frame)}`)
  assert.equal(frame.payload.message, "boom", "message 要提到顶层才能被 errorFromFrame 分类")
})

// ---- state：读失败 ≠ 不存在 ----
const dir2 = mkdtempSync(path.join(tmpdir(), "duckai-state-r9-"))
const prevDir = process.env.DUCKAI_STATE_DIR
process.env.DUCKAI_STATE_DIR = dir2
// 动态 import 带 query 绕过缓存：state.mjs 在 import 时固化账本路径
const state2 = await import("../src/state.mjs?v=r9")
const stateTestables = await import("../src/state.mjs?v=r9-load")

test("load() 对「文件存在但读失败」返回 null（不再伪装成空账本）", () => {
  // 把账本文件变成目录：readFileSync 打目录抛 EISDIR —— 稳定制造「存在但读失败」
  mkdirSync(path.join(dir2, "duckai-checkin.json"), { recursive: true })
  assert.equal(stateTestables.__testables.load(), null, "读失败必须与「不存在」({})可区分")
})

test("读失败时 claimToday 不进入写分支（修前会以单键账本覆盖落盘）", () => {
  const result = state2.claimToday("wipe-test", { now: new Date("2026-12-11T09:00:00Z") })
  assert.equal(result.claimed, false)
  assert.equal(result.persisted, false, "磁盘现状未知时绝不虚报已落盘")
})

test("恢复后落盘不覆盖既有键（单键账本覆盖事故的回归）", () => {
  rmSync(path.join(dir2, "duckai-checkin.json"), { recursive: true, force: true })
  writeFileSync(
    path.join(dir2, "duckai-checkin.json"),
    JSON.stringify({ "keep-1": { day: "2026-12-11", streak: 3, at: "x" } }),
    "utf8",
  )
  const result = state2.claimToday("keep-2", { now: new Date("2026-12-11T09:00:00Z") })
  assert.equal(result.persisted, true)
  const after = JSON.parse(readFileSync(path.join(dir2, "duckai-checkin.json"), "utf8"))
  assert.ok(after["keep-1"], "既有键必须还在")
  assert.ok(after["keep-2"], "新键也在")
})

// ---- checkin：persisted:false → failed（陷阱 #96 契约）----
process.env.DUCKAI_STATE_DIR = path.join(dir2, "read-only-fail")
mkdirSync(process.env.DUCKAI_STATE_DIR, { recursive: true })
// 账本路径本身是个目录 → 写入必然失败（rename/copy 全部降级路径都打不进去）
mkdirSync(path.join(process.env.DUCKAI_STATE_DIR, "duckai-checkin.json"), { recursive: true })
const checkin2 = await import("../src/checkin.mjs?v=r9")

test("checkinOf 在账本写不进去时报 failed（persisted:false → 不虚报 claimed）", async () => {
  const status = { ok: true, body: { fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: 10 }] } } }
  const result = await checkin2.checkinOf({ auth: { uid: "r9-forced-fail" }, status, now: new Date("2026-12-11T09:00:00Z") })
  assert.equal(result.outcome, "failed", `实收：${JSON.stringify(result)}`)
  assert.match(result.message, /写入失败/)
  assert.ok(result.until > "2026-12-11T09:20", "重试时间 ≈ 30 分钟后")
})

test("checkinKey 兜底语义保持（无凭据共享 duckai、匿名共享哈希）", () => {
  assert.equal(checkin2.checkinKey({}), "duckai")
  const expected = createHash("sha256").update("anonymous").digest("hex").slice(0, 16)
  assert.equal(checkin2.checkinKey({ access: "anonymous" }), expected)
})

// ---- challenge：求解失败保留滚动链、非法 base64 走 decode_failed ----
const challengeMod = await import("../src/challenge.mjs?v=r9")
const manager = new challengeMod.ChallengeManager({
  baseUrl: "https://duck.ai",
  userAgent: "Mozilla/5.0 test",
  fetchImpl: async () => new Response("{}", { status: 200 }),
  logger: { debug: () => {}, warn: () => {} },
})

test("求解失败后 _pending 保留（修前被提前清空 → 下次强制重取 /status → 418 抖动）", async () => {
  manager._pending = "abc-pending-challenge"
  manager._pendingAt = Date.now()
  const originalSolve = manager._solveLocked.bind(manager)
  manager._solveLocked = async () => {
    throw new Error("simulated solve timeout")
  }
  await assert.rejects(() => manager._ensureSolvedLocked("test"), /simulated/)
  assert.equal(manager._pending, "abc-pending-challenge", "滚动链不能在求解失败时丢失")
  manager._solveLocked = originalSolve
})

test("非法 base64 走 challenge_decode_failed（修前 catch 是死代码）", async () => {
  await assert.rejects(
    () => manager._solveLocked("!!!not-base64!!!"),
    (error) => error?.meta?.type === "challenge_decode_failed" || error?.type === "challenge_decode_failed",
  )
})

test.after(() => {
  process.env.DUCKAI_STATE_DIR = prevDir
  rmSync(dir2, { recursive: true, force: true })
})
