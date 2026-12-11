import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

const dir = mkdtempSync(path.join(tmpdir(), "duckai-checkin-"))
process.env.DUCKAI_STATE_DIR = dir

const { checkinOf, checkinKey, describeStatus } = await import("../src/checkin.mjs")
const { windowsOf, grantOf, usageOf, freeTierWindow, percentUsedOf } = await import("../src/usage.mjs")
const { readRecord } = await import("../src/state.mjs")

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
  // 自成一体：早先这条依赖上一条测试先给 uid:"u1" 写下 12-07 的记录，单独跑本文件/本条时
  // 前一条没跑 → streak 从 1 起算，assert.equal(second.streak, 2) 必挂（实测单跑 actual: 1,
  // expected: 2）。node --test 的执行顺序不是契约，测试之间不许共享状态。
  const auth = { uid: "u-streak" }
  const first = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-07T04:00:00Z") })
  assert.equal(first.streak, 1)
  const second = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-08T01:00:00Z") })
  assert.equal(second.streak, 2)
  const third = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-09T01:00:00Z") })
  assert.equal(third.streak, 3, "连续第三天应继续累加")
  const broken = await checkinOf({ auth, status: OK_STATUS, now: new Date("2026-12-20T01:00:00Z") })
  assert.equal(broken.streak, 1, "断档后 streak 应归零重算")
  // 另一个账号的记录互不影响
  const other = await checkinOf({ auth: { uid: "u2" }, status: OK_STATUS, now: new Date("2026-12-07T01:00:00Z") })
  assert.equal(other.streak, 1)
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

test("签到键优先用 uid/accountId，非 JWT 凭据走稳定短哈希（P1-10）", () => {
  assert.equal(checkinKey({ uid: "a", accountId: "b" }), "a")
  assert.equal(checkinKey({ accountId: "b" }), "b")
  assert.notEqual(checkinKey({ key: "aaa" }), checkinKey({ key: "bbb" }))
  const legacy = checkinKey({ access: "legacy-token" })
  assert.match(legacy, /^[0-9a-f]{16}$/, "非 JWT 凭据应落到 sha256 前 16 hex")
  assert.notEqual(legacy, "legacy-token".slice(0, 24), "不能再取前 24 字符")
  assert.equal(checkinKey({ access: "legacy-token" }), legacy, "同一凭据的键必须稳定")
  assert.equal(checkinKey({}), "duckai")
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

// ===== P0-3：厂商没报 used 就必须省略 used 键（0 = 已用尽，宿主会把账号排到耗尽队列首位）=====
const NOT_REPORTED = [
  { label: "null", value: null },
  { label: "空串", value: "" },
  { label: "空白串", value: "   " },
  { label: "false", value: false },
  { label: "缺字段", value: undefined },
  { label: "非数字串", value: "abc" },
  { label: "对象", value: {} },
  { label: "数组", value: [] },
  { label: "NaN", value: Number.NaN },
]

test("P0-3 percentUsed 未上报的各种形状都不给 used 键", () => {
  for (const item of NOT_REPORTED) {
    const entry = item.value === undefined ? { id: "day" } : { id: "day", percentUsed: item.value }
    const [win] = windowsOf({ fixedCostWindowUsage: { windows: [entry] } })
    assert.equal("used" in win, false, `percentUsed=${item.label} 不应出现 used 键`)
    assert.equal(win.used, undefined, `percentUsed=${item.label}`)
    assert.match(win.display, /未上报/, `percentUsed=${item.label} 应给 display 文案`)
    assert.equal(percentUsedOf(item.value), null, `percentUsedOf(${item.label})`)
  }
})

test("P0-3 厂商真报了 0% 时 used:0 必须保留；42 → used:42；数字串按数值", () => {
  const zero = windowsOf({ fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: 0 }] } })[0]
  assert.equal("used" in zero, true, "真报了 0% 不能退化成 display")
  assert.equal(zero.used, 0)
  assert.equal(zero.display, undefined)
  assert.equal(percentUsedOf(0), 0)

  const fortyTwo = windowsOf({ fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: 42 }] } })[0]
  assert.equal(fortyTwo.used, 42)
  assert.equal(percentUsedOf(42), 42)

  const text = windowsOf({ fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: "12.5" }] } })[0]
  assert.equal(text.used, 12.5)
})

test("P0-3 usageOf 汇总时未上报的窗口不带 used，报了的那条照常带", () => {
  const usage = usageOf({
    auth: { label: "a@b.c" },
    status: {
      ok: true,
      status: 200,
      body: { fixedCostWindowUsage: { windows: [{ id: "day", percentUsed: null }, { id: "iso_week", percentUsed: 7 }] } },
    },
    plan: "plus",
    paidModelCount: 2,
    freeModelCount: 6,
  })
  const day = usage.windows.find((w) => w.name === "今日额度")
  assert.equal("used" in day, false, "未上报的今日额度不能带 used")
  const week = usage.windows.find((w) => w.name === "本周额度")
  assert.equal(week.used, 7)
})

test("P0-3 describeStatus 未上报比例时给中性文案，不说已用 0%", () => {
  const dayWindow = (percentUsed) => ({ ok: true, body: { fixedCostWindowUsage: { windows: [{ id: "day", percentUsed }] } } })
  for (const value of [null, "", false, "abc", undefined]) {
    const text = describeStatus(dayWindow(value))
    assert.ok(!/已用\s*0%/.test(text), `percentUsed=${String(value)} 时报了 0%：${text}`)
    assert.match(text, /未上报/, `percentUsed=${String(value)} 应给中性文案：${text}`)
  }
  assert.equal(describeStatus(dayWindow(42)), "今日额度已用 42%")
  assert.equal(describeStatus(dayWindow(0)), "今日额度已用 0%")
  assert.equal(describeStatus(dayWindow(7.4)), "今日额度已用 7%")
  assert.equal(describeStatus({ ok: true, body: {} }), "额度通道正常")
  assert.equal(describeStatus({ ok: true, body: { fixedCostWindowUsage: { windows: [{ id: "month", percentUsed: 9 }] } } }), "额度通道正常")
})

// ===== P1-9：匿名账号的 401 不是「登录已失效」，且必须带 sign_in_required 才判失效 =====
const SIGN_IN_REQUIRED = { ok: false, status: 401, code: "sign_in_required", message: "需要登录" }
const AT = new Date("2026-12-11T04:00:00Z")

test("P1-9 匿名账号 401+sign_in_required 不报登录已失效", async () => {
  for (const auth of [{ key: "anonymous" }, { access: "anonymous" }, { key: "" }, {}, null]) {
    const result = await checkinOf({ auth, status: SIGN_IN_REQUIRED, now: AT })
    assert.equal(result.outcome, "failed")
    assert.ok(!result.message.includes("登录已失效"), `匿名 401 误报失效：${result.message}`)
    assert.equal(result.until, "2026-12-11T04:30:00.000Z", "匿名走 30 分钟重试，不是次日 UTC 0 点")
  }
})

test("P1-9 订阅账号 401+sign_in_required 才报登录已失效", async () => {
  const result = await checkinOf({ auth: { key: "real.jwt.token" }, status: SIGN_IN_REQUIRED, now: AT })
  assert.equal(result.outcome, "failed")
  assert.match(result.message, /登录已失效/)
  assert.equal(result.until, "2026-12-12T00:00:00.000Z")
})

test("P1-9 401 缺 sign_in_required（WAF/挑战失败）或状态码不是 401 都不判失效", async () => {
  const shapes = [
    { ok: false, status: 401, message: "WAF 挡了" },
    { ok: false, status: 401, code: "unauthorized", message: "别的码" },
    { ok: false, status: 403, code: "sign_in_required", message: "403" },
    { ok: false, status: 503, code: "sign_in_required", message: "503" },
  ]
  for (const status of shapes) {
    const result = await checkinOf({ auth: { key: "real.jwt.token" }, status, now: AT })
    assert.equal(result.outcome, "failed")
    assert.ok(!result.message.includes("登录已失效"), `${status.status}/${status.code ?? "无 code"} 误判失效：${result.message}`)
    assert.equal(result.until, "2026-12-11T04:30:00.000Z")
  }
})

// ===== P1-10：checkinKey 不能取 JWT 前 24 字符（RS256 header 固定，不同账号会互串）=====
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const makeJwt = (payload, signature = "sig") => `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.${signature}`

test("P1-10 header 相同、payload 不同的两个 JWT 签到键不同", () => {
  const a = makeJwt({ email: "alice@example.com", sub: "sub-alice" }, "sig-a")
  const b = makeJwt({ email: "bob@example.com", sub: "sub-bob" }, "sig-b")
  assert.equal(a.slice(0, 24), b.slice(0, 24), "前提：两个 JWT 前 24 字符确实相同（修前因此互串）")
  assert.notEqual(checkinKey({ access: a }), checkinKey({ access: b }))
  assert.equal(checkinKey({ access: a }), "alice@example.com")
  assert.equal(checkinKey({ access: b }), "bob@example.com")
  assert.equal(checkinKey({ key: a }), checkinKey({ access: a }), "key/access 两种存法是同一账号")
})

test("P1-10 同 payload 键稳定；无 email 退回 sub；不是 JWT 的随机串走短哈希", () => {
  const a1 = makeJwt({ email: "same@example.com", sub: "s1" }, "sig-1")
  const a2 = makeJwt({ email: "same@example.com", sub: "s1" }, "sig-2-另一个签名")
  assert.equal(checkinKey({ access: a1 }), checkinKey({ access: a2 }), "签名不同不影响键")

  const subOnly = makeJwt({ sub: "only-sub" })
  assert.equal(checkinKey({ access: subOnly }), "only-sub")

  const randomA = "not-a-jwt-random-string-1"
  const randomB = "not-a-jwt-random-string-2"
  assert.match(checkinKey({ key: randomA }), /^[0-9a-f]{16}$/, "非 JWT 凭据落到 sha256 前 16 hex")
  assert.equal(checkinKey({ key: randomA }), checkinKey({ key: randomA }), "同一凭据键稳定")
  assert.notEqual(checkinKey({ key: randomA }), checkinKey({ key: randomB }), "不同账号键不同")
})

test("P1-10 两个同 header 不同邮箱的账号各自记签到，不互串记录", async () => {
  const a = makeJwt({ email: "carol@example.com", sub: "c" }, "sig-a")
  const b = makeJwt({ email: "dave@example.com", sub: "d" }, "sig-b")
  const now = new Date("2026-12-11T05:00:00Z")
  const first = await checkinOf({ auth: { access: a }, status: OK_STATUS, now })
  const second = await checkinOf({ auth: { access: b }, status: OK_STATUS, now })
  assert.match(first.message, /今日额度窗口已确认/)
  // 修前 B 会命中 A 的记录 → 变成「今天已签到」
  assert.match(second.message, /今日额度窗口已确认/, `B 读到了 A 的签到记录：${second.message}`)
  assert.ok(!second.message.includes("今天已签到"))
  assert.notEqual(checkinKey({ access: a }), checkinKey({ access: b }))
  assert.ok(readRecord(checkinKey({ access: a })), "A 的记录落盘")
  assert.ok(readRecord(checkinKey({ access: b })), "B 的记录落盘")
})
