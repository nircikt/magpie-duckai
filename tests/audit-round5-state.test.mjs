// 第五轮回归（1.1.4）：签到账本「写后复核 / persisted」契约（state.mjs ④ + checkin 消费）。
// 修前 claimToday 忽略 save() 返回值、checkin 不看 persisted，账本写失败仍虚报「已确认/连续 N 天」。
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

const dir = mkdtempSync(path.join(tmpdir(), "duckai-r5-state-"))
process.env.DUCKAI_STATE_DIR = dir
const { claimToday, checkinFile } = await import("../src/state.mjs")
const { checkinOf } = await import("../src/checkin.mjs")
const FILE = checkinFile()
test.after(() => rmSync(dir, { recursive: true, force: true }))

const now = new Date("2026-12-11T02:00:00Z")

test("④ 正常落盘：claimToday 返回 persisted:true、claimed:true", () => {
  writeFileSync(FILE, "{}", "utf8")
  const r = claimToday("ok-key", { now })
  assert.equal(r.claimed, true)
  assert.equal(r.persisted, true)
  assert.equal(r.streak, 1)
})

test("④ 账本不可写（被目录占位）：persisted:false、claimed:false、record:null，绝不虚报落盘", () => {
  rmSync(FILE, { force: true })
  mkdirSync(FILE) // 用同名目录占位，rename/copy 全部失败
  const r = claimToday("blocked-key", { now })
  assert.equal(r.persisted, false)
  assert.equal(r.claimed, false)
  assert.equal(r.record, null)
  rmSync(FILE, { recursive: true, force: true })
})

test("④ checkin 消费 persisted：写失败时 outcome=failed（不是 done/已确认）", async () => {
  rmSync(FILE, { force: true })
  mkdirSync(FILE)
  const out = await checkinOf({ auth: { uid: "u-blocked" }, status: { ok: true, body: {} }, now })
  assert.equal(out.outcome, "failed")
  assert.match(out.message, /写入失败/)
  rmSync(FILE, { recursive: true, force: true })
})

test("④ checkin 正常：outcome=done 且报连续天数", async () => {
  writeFileSync(FILE, "{}", "utf8")
  const out = await checkinOf({ auth: { uid: "u-ok" }, status: { ok: true, body: {} }, now })
  assert.equal(out.outcome, "done")
  assert.equal(out.streak, 1)
})