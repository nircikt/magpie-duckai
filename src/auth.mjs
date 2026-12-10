// 订阅登录：JWT 解码、权益识别、token 过期判断。
import { paidIdsFor } from "./models.mjs"

export function decodeJwtPayload(token) {
  const parts = String(token ?? "").trim().split(".")
  if (parts.length < 2) return null
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const json = Buffer.from(base64, "base64").toString("utf8")
    const payload = JSON.parse(json)
    return payload && typeof payload === "object" ? payload : null
  } catch {
    return null
  }
}

const TIER_ORDER = { plus: 1, pro: 2 }

export function subscriptionMeta(token) {
  const payload = decodeJwtPayload(token)
  if (!payload) return null
  const entitlements = Array.isArray(payload.entitlements)
    ? payload.entitlements
        .filter((entry) => entry && String(entry.product ?? "").toLowerCase() === "duck.ai")
        .map((entry) => String(entry.name ?? "").toLowerCase())
        .filter((name) => name === "plus" || name === "pro")
    : []
  const email = typeof payload.email === "string" ? payload.email : ""
  const exp = Number(payload.exp) || 0
  const best = entitlements.sort((a, b) => (TIER_ORDER[b] ?? 0) - (TIER_ORDER[a] ?? 0))[0] ?? ""
  return {
    email,
    exp,
    expires: exp ? exp * 1000 : 0,
    entitlements,
    plan: best,
    accountId: email || "duck-subscription",
  }
}

export function subscriptionValid(meta, now = Date.now()) {
  if (!meta) return false
  if (meta.expires && meta.expires < now) return false
  return meta.entitlements.length > 0
}

export function paidIdsOf(meta) {
  return paidIdsFor(meta?.entitlements ?? [])
}

// 凭据读取：新账号落库为顶层 key（BUG#3 铁律），旧账号可能仍是 access；key 优先。
// 粘贴入口五花八门：有人连 "Bearer " 一起复制，有人从终端复制带回折行换行/空格。
// 不归一化会让两种粘贴方式产出两种 Authorization 头（其中一种上游必不认），
// 含换行的 token 还会直接写坏 HTTP 头。
export function normalizeToken(value) {
  return String(value ?? "")
    .replace(/^\s*bearer\s+/i, "")
    .replace(/\s+/g, "")
}

export function accessOf(auth) {
  return normalizeToken(auth?.key || auth?.access || "")
}

export function accountLabelOf(auth) {
  if (!auth) return ""
  const id = String(auth.accountId ?? "").trim()
  if (id) return id
  const meta = subscriptionMeta(accessOf(auth))
  return meta?.email || "Duck.ai 订阅"
}

export function isAnonymous(auth) {
  const access = accessOf(auth)
  return !access || access === "anonymous"
}

export function statusOfAuth(auth) {
  if (!auth) return { anonymous: true, plan: "", entitlements: [], paidIds: [], label: "" }
  if (isAnonymous(auth)) return { anonymous: true, plan: "", entitlements: [], paidIds: [], label: String(auth.accountId ?? "") }
  const meta = subscriptionMeta(accessOf(auth))
  return {
    anonymous: false,
    plan: meta?.plan ?? "",
    entitlements: meta?.entitlements ?? [],
    paidIds: paidIdsOf(meta),
    label: meta?.email ?? String(auth.accountId ?? ""),
    expires: meta?.expires ?? 0,
  }
}
