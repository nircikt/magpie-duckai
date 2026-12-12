// 第二十四轮自检（1.1.31）：刷新响应的过期时刻不再被 `expires_in` 污染。
//   旧写法 `Number(json?.expires_in) || 14_400`：
//   · 负数 → expires 落在过去 → 每次请求都判「需要刷新」→ 刷新风暴 + 上游风控；
//   · 超大值（1e12 / "99999999999"）→ 过期推到几十年后 → 永不刷新，最后硬 401；
//   · 字符串 "abc" / null → 静默吃默认值（可接受，但需要边界一致）。
// 现在优先信 JWT 自带的 exp，其次 expires_in，并钳在 [60s, 7d]。
import test from "node:test"
import assert from "node:assert/strict"

import { expiresAtForRefresh } from "../src/upstream.mjs"

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwtWithExp = (expSeconds) => `${b64u({ alg: "HS256" })}.${b64u({ exp: expSeconds })}.synthetic-sig`

const MIN_MS = 60_000
const MAX_MS = 7 * 24 * 3600_000

test("R24-1 负 expires_in 不会把过期时刻放到过去", () => {
  const now = Date.now()
  const expires = expiresAtForRefresh({ expires_in: -3600 }, "not-a-jwt")
  assert.ok(expires >= now + MIN_MS, `已过期时刻会让每次请求都触发刷新，实收 ${expires - now}ms`)
  assert.ok(expires <= now + MAX_MS + 1000)
})

test("R24-2 超大 expires_in 被钳到 7 天，避免永不刷新", () => {
  const now = Date.now()
  for (const raw of [1e12, "99999999999", Number.MAX_SAFE_INTEGER]) {
    const expires = expiresAtForRefresh({ expires_in: raw }, "not-a-jwt")
    assert.ok(expires <= now + MAX_MS + 1000, `expires_in=${raw} 必须被钳住，实收 ${(expires - now) / 86_400_000} 天`)
    assert.ok(expires > now)
  }
})

test("R24-3 JWT 的 exp 优先于 expires_in", () => {
  const exp = Math.floor(Date.now() / 1000) + 1800
  const expires = expiresAtForRefresh({ expires_in: 999_999 }, jwtWithExp(exp))
  assert.equal(expires, exp * 1000)
})

test("R24-4 已经过期的 JWT exp 不会让凭据当场过期（回落到 expires_in/默认值）", () => {
  const now = Date.now()
  const dead = Math.floor(now / 1000) - 60
  const withHint = expiresAtForRefresh({ expires_in: 7200 }, jwtWithExp(dead))
  assert.ok(withHint >= now + MIN_MS, "回落路径同样要钳下限")
  assert.ok(withHint <= now + 7200_000 + 1000)

  const noHint = expiresAtForRefresh({}, jwtWithExp(dead))
  assert.ok(noHint >= now + MIN_MS)
  assert.ok(noHint <= now + MAX_MS + 1000)
})

test("R24-5 畸形 expires_in 一致回落到正整数默认值", () => {
  const now = Date.now()
  for (const raw of ["abc", "", "  ", null, undefined, {}, []]) {
    const expires = expiresAtForRefresh({ expires_in: raw }, "not-a-jwt")
    assert.ok(expires > now + MIN_MS, `raw=${JSON.stringify(raw)} 应回落默认值`)
    assert.ok(expires <= now + MAX_MS + 1000)
  }
})

test("R24-6 合法 expires_in 原样采用（不被钳掉）", () => {
  const now = Date.now()
  const expires = expiresAtForRefresh({ expires_in: 14_400 }, "not-a-jwt")
  assert.ok(Math.abs(expires - (now + 14_400_000)) < 2000, "4 小时不该被改写")
})
