import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

const dir = mkdtempSync(path.join(tmpdir(), "duckai-checkin-"))
process.env.DUCKAI_STATE_DIR = dir

const { checkinOf, checkinKey } = await import("../src/checkin.mjs")
const { windowsOf, grantOf, usageOf, freeTierWindow } = await import("../src/usage.mjs")

test.after(() => rmSync(dir, { recursive: true, force: true }))

const OK_STATUS = { ok: true, status: 200, body: { status: "0" } }

test("额度窗口确认：第一次 done，第二次 done（不虚报签到）", async () => {
  const auth = { uid: "u1", accountId: "账号 1" }
  const first = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-07T04:00:00Z") })
  assert.equal(first.outcome, "done")
  assert.match(first.message, /无需签到/)
  assert.equal(first.streak, 1)
  assert.equal(first.until, "2026-12-08T00:00:00.000Z")

  const again = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-07T09:00:00Z") })
  assert.equal(again.outcome, "done")
  assert.equal(again.streak, 1)
})

test("连续两天累加 streak，断一天归零", async () => {
  const second = await checkinOf({ auth: { uid: "u1" }, status: OK_STATUS, now: new Date("2026-12-08T01:00:00Z") })
  assert.equal(second.streak, 2)
  const broken = await checkinOf({ auth: { uid: "u2" }, status: OK_STATUS, now: new Date("2026-12-07T01:00:00Z") })
  assert.equal(broken.streak, 1)
})

test("上游 429 时签到失败并给出重试时间", async () => {
  const result = await checkinOf({
    auth: { uid: "u3" },
    status: { ok: false, status: 429, message: "额度用完" },
    now: new Date("2026-12-07T04:00:00Z"),
  })
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /额度用完/)
  assert.equal(result.until, "2026-12-08T00:00:00.000Z")
})

test("签到键优先用 uid/key，不把不同 key 混成一个账号", () => {
  assert.equal(checkinKey({ uid: "a", accountId: "b" }), "a")
  assert.equal(checkinKey({ accountId: "b" }), "b")
  assert.notEqual(checkinKey({ key: "aaa" }), checkinKey({ key: "bbb" }))
  assert.equal(checkinKey({ access: "legacy-token" }), "legacy-token".slice(0, 24))
})

test("额度窗口映射", () => {
  const windows = windowsOf({
    fixedCostWindowUsage: {
      windows: [
        { id: "day", percentUsed: 12.5, resetAt: "2026-12-08T00:00:00Z" },
        { id: "iso_week", percentUsed: 40, isBypassable: true },
      ],
    },
  })
  assert.equal(windows[0].name, "今日额度")
  assert.equal(windows[0].used, 12.5)
  assert.equal(windows[0].span, 86400)
  assert.equal(windows[1].aside, true)
  assert.equal(windows[1].span, 7 * 86400)
})

test("活动赠送额度读 grant", () => {
  assert.deepEqual(grantOf({ grant: { amount: 50, unit: "credits" } }), { amount: 50, unit: "credits" })
  assert.equal(grantOf({ grant: null }), null)
})

test("usage 汇总匿名与订阅两种形态", () => {
  const anon = usageOf({ auth: { label: "匿名" }, status: OK_STATUS, plan: "", paidModelCount: 0, freeModelCount: 6 })
  assert.equal(anon.windows.length, 1)
  assert.match(anon.windows[0].display, /6 个匿名模型/)

  const plus = usageOf({
    auth: { label: "a@b.c", expires: 123 },
    status: { ok: true, status: 200, body: { fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: 3 }] } } },
    plan: "plus",
    paidModelCount: 2,
    freeModelCount: 6,
  })
  assert.equal(plus.plan, "PLUS")
  assert.equal(plus.until, 123)
  assert.equal(plus.windows.length, 3)
})

test("只有 401 才标记登录过期，匿名 403 保持 kept", () => {
  const base = { plan: "", paidModelCount: 0, freeModelCount: 6 }
  const anon403 = usageOf({ auth: { label: "匿名", anonymous: true }, status: { ok: false, status: 403, code: "sign_in_required" }, ...base })
  assert.equal(anon403.signIn, "kept")
  const sub401 = usageOf({ auth: { label: "a@b.c" }, status: { ok: false, status: 401, code: "sign_in_required" }, ...base })
  assert.equal(sub401.signIn, "expired")
})

test("免费额度窗口是纯文本行", () => {
  const window = freeTierWindow(6)
  assert.equal(window.used, undefined)
  assert.ok(window.display.includes("6"))
})
