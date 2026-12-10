// 第五轮全面自检回归（1.1.4）：auth.refresh 钩子的瞬态失败必须保留旧 token，
// 只有终局鉴权拒绝才标 expired。修前 index.refresh 不 catch，网络/超时/5xx 裸抛
// TypeError/ApiError(502) 给宿主，一次代理抖动就把仍有效的订阅账号误判失效（A5/A6）。
import assert from "node:assert/strict"
import test from "node:test"

const { DuckAiPlugin } = await import("../index.mjs")

const cookie = "ddg_auth_refresh_token=abc"
const oldAuth = { refresh: cookie, key: "old.jwt.token", expires: Date.now() + 3_600_000 }

async function refreshWith(fetchImpl) {
  const plugin = await DuckAiPlugin({}, { fetch: fetchImpl })
  return plugin.auth.refresh(oldAuth)
}

const okToken = () =>
  new Response(JSON.stringify({ access_token: "new.jwt.token", expires_in: 14400 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })

test("refresh：网络/代理死（fetch 抛 TypeError）保留旧 token，返回 undefined 而非裸抛", async () => {
  const out = await refreshWith(async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
  })
  assert.equal(out, undefined)
})

test("refresh：超时（TimeoutError）保留旧 token，返回 undefined", async () => {
  const out = await refreshWith(async () => {
    throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })
  })
  assert.equal(out, undefined)
})

test("refresh：上游 5xx 保留旧 token，返回 undefined（不抛 502）", async () => {
  for (const status of [500, 502, 503]) {
    const out = await refreshWith(async () => new Response("oops", { status }))
    assert.equal(out, undefined, `HTTP ${status} 应保留旧 token`)
  }
})

test("refresh：403 WAF/HTML 保留旧 token，返回 undefined（不误杀账号）", async () => {
  const out = await refreshWith(async () => new Response("<html>blocked</html>", { status: 403 }))
  assert.equal(out, undefined)
})

test("refresh：终局 401 仍标 expired 抛出（让宿主 lapse）", async () => {
  await assert.rejects(
    () => refreshWith(async () => new Response("{}", { status: 401 })),
    (error) => error?.signIn === "expired",
  )
})

test("refresh：403 但 JSON 明确鉴权错误仍标 expired 抛出", async () => {
  const json = new Response(JSON.stringify({ type: "ERR_AUTH_REFRESH_INVALID", message: "refresh token invalid" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    () => refreshWith(async () => json),
    (error) => error?.signIn === "expired",
  )
})

test("refresh：成功合并回顶层 key 与 expires（BUG#3，不带 type:success）", async () => {
  const out = await refreshWith(async () => okToken())
  assert.equal(out.key, "new.jwt.token")
  assert.ok(out.expires > Date.now())
  assert.equal(out.type, undefined)
})

test("refresh：没有 refresh cookie 直接返回 undefined（不打上游）", async () => {
  let called = false
  const plugin = await DuckAiPlugin({}, { fetch: async () => { called = true; return okToken() } })
  const out = await plugin.auth.refresh({ key: "k", refresh: "" })
  assert.equal(out, undefined)
  assert.equal(called, false)
})

// ---- 同轮 upstream.mjs 修复的回归锁（取消分类 / 挑战租约 / 403 同源判据）----
const { cancelError, refreshSubscriptionToken } = await import("../src/upstream.mjs")
const fakeFetch = (response) => async () => response

test("cancelError：上游预算超时（TimeoutError）报 504，而非 499 取消", () => {
  const controller = new AbortController()
  controller.abort(Object.assign(new Error("budget"), { name: "TimeoutError" }))
  const error = cancelError(controller.signal)
  assert.equal(error.status, 504)
})

test("cancelError：调用方主动取消才报 499", () => {
  const controller = new AbortController()
  controller.abort(new Error("user cancel"))
  const error = cancelError(controller.signal)
  assert.equal(error.status, 499)
})

test("refresh 403：CF 拦截页含 <meta http-equiv=refresh> 不再被泛化正则误判 expired（保留登录）", async () => {
  const cf = new Response('<html><head><meta http-equiv="refresh" content="5"></head><body>please refresh the page</body></html>', {
    status: 403,
    headers: { "content-type": "text/html" },
  })
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(cf) }),
    (error) => error?.signIn === "kept" && error?.status === 503,
  )
})

test("refresh 403：ERR_RATE_LIMIT 限流体给 429+kept（让网关 fail-fast，不指数重试）", async () => {
  const limited = new Response(JSON.stringify({ type: "ERR_RATE_LIMIT", message: "refresh later" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(limited) }),
    (error) => error?.signIn === "kept" && error?.status === 429,
  )
})

test("refresh 403：ERR_COUNTRY_NOT_SUPPORTED 地区限制保留登录（不标 expired）", async () => {
  const country = new Response(JSON.stringify({ type: "ERR_COUNTRY_NOT_SUPPORTED", message: "not available, sign in elsewhere" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(country) }),
    (error) => error?.signIn === "kept",
  )
})