// 四轮自检回归：signal+超时叠加、refresh 403 WAF 不误杀账号、classifyUpstream 403 分层。
import test from "node:test"
import assert from "node:assert/strict"

import { challengeFetchFor, withTimeout, refreshSubscriptionToken } from "../src/upstream.mjs"
import { classifyUpstream } from "../src/errors.mjs"

const abortOf = (signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(signal.reason)
    signal.addEventListener("abort", () => resolve(signal.reason), { once: true })
  })

test("withTimeout：无调用方 signal 时本地超时生效", async () => {
  const reason = await abortOf(withTimeout(undefined, 30))
  assert.equal(reason?.name, "TimeoutError")
})

test("withTimeout：调用方 signal 存在时本地超时不被丢掉（回归：signal ?? timeout 丢超时）", async () => {
  const caller = new AbortController()
  const reason = await abortOf(withTimeout(caller.signal, 30))
  assert.equal(reason?.name, "TimeoutError")
})

test("withTimeout：调用方先取消时以调用方 reason 中止", async () => {
  const caller = new AbortController()
  const combined = withTimeout(caller.signal, 5_000)
  caller.abort(new Error("user cancel"))
  const reason = await abortOf(combined)
  assert.match(String(reason?.message ?? reason), /user cancel/)
})

const fakeFetch = (response) => async () => response

test("refresh：401 标 expired", async () => {
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(new Response("", { status: 401 })) }),
    (error) => error.signIn === "expired" && error.status === 401,
  )
})

test("refresh：403 HTML/WAF 保留登录（kept），不误杀账号", async () => {
  const html = new Response("<html><title>Blocked</title>site owner has blocked access</html>", {
    status: 403,
    headers: { "content-type": "text/html" },
  })
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(html) }),
    (error) => error.signIn === "kept" && error.status === 503,
  )
})

test("refresh：403 但 JSON 明确鉴权错误才标 expired", async () => {
  const json = new Response(JSON.stringify({ type: "ERR_AUTH_REFRESH_INVALID", message: "refresh token invalid" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })
  await assert.rejects(
    () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(json) }),
    (error) => error.signIn === "expired",
  )
})

test("refresh：成功返回 access 与 expires", async () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ email: "a@b.c", exp: 9999999999 })).toString("base64url")}.sig-abc`
  const ok = new Response(JSON.stringify({ access_token: jwt, expires_in: 100 }), { status: 200 })
  const before = Date.now()
  const result = await refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(ok) })
  assert.equal(result.access, jwt)
  assert.ok(result.expires >= before + 100_000 && result.expires <= Date.now() + 100_000)
})

test("refresh：带 Bearer 前缀与折行空白的 access_token 被归一化", async () => {
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ email: "a@b.c" })).toString("base64url")}.sig-abc`
  const ok = new Response(JSON.stringify({ access_token: `Bearer ${jwt.slice(0, 20)}\n${jwt.slice(20)}`, expires_in: 100 }), { status: 200 })
  const result = await refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(ok) })
  assert.equal(result.access, jwt)
})

test("refresh：空白/数字 access_token 被拒绝落库（回归：曾把 \"   \" 当合法订阅 token）", async () => {
  for (const bad of ["   ", "", 12345, null]) {
    const response = new Response(JSON.stringify({ access_token: bad, expires_in: 100 }), { status: 200 })
    await assert.rejects(
      () => refreshSubscriptionToken("cookie", { fetchImpl: fakeFetch(response) }),
      /access_token/,
    )
  }
})

test("classifyUpstream：403 WAF（HTML 无 type）→ 503 kept，不标 expired", () => {
  const mapped = classifyUpstream(403, "<html>blocked</html>")
  assert.equal(mapped.status, 503)
  assert.equal(mapped.signIn, "kept")
})

test("classifyUpstream：403 鉴权类 JSON → expired", () => {
  const mapped = classifyUpstream(403, JSON.stringify({ type: "ERR_AUTH_TOKEN_EXPIRED" }))
  assert.equal(mapped.signIn, "expired")
})

test("classifyUpstream：401 仍标 expired", () => {
  const mapped = classifyUpstream(401, "")
  assert.equal(mapped.signIn, "expired")
})

const PROXY_VARS = ["DUCKAI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]

test("challengeFetchFor：只设 HTTPS_PROXY 时挑战 GET 也走同一出口（回归：418 循环）", async () => {
  const saved = PROXY_VARS.map((name) => [name, process.env[name]])
  try {
    for (const name of PROXY_VARS) delete process.env[name]
    const stub = async () => new Response("x")
    process.env.HTTPS_PROXY = "http://127.0.0.1:7897"
    const wrapped = await challengeFetchFor(stub)
    assert.notEqual(wrapped, stub, "有代理出口时必须包装成 cffi 传输，否则挑战被另一个 IP 消费")

    delete process.env.HTTPS_PROXY
    const plain = await challengeFetchFor(stub)
    assert.equal(plain, stub, "无代理出口时保持宿主 fetch")

    process.env.DUCKAI_PROXY = "http://127.0.0.1:7897"
    assert.notEqual(await challengeFetchFor(stub), stub)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})