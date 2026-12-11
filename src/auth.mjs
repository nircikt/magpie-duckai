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

export function statusOfAuth(auth, { now = Date.now() } = {}) {
  if (!auth) return { anonymous: true, plan: "", entitlements: [], paidIds: [], label: "" }
  if (isAnonymous(auth)) return { anonymous: true, plan: "", entitlements: [], paidIds: [], label: String(auth.accountId ?? "") }
  const meta = subscriptionMeta(accessOf(auth))
  // JWT exp 闸：本文件早就有 subscriptionValid()（meta.expires < now 即失效），statusOfAuth 却从不调用它
  // → 过期订阅照旧报成已登录、照旧给出全部 paidIds，宿主把付费模型列出来，用户一点就是上游 401，
  //   而且那个 401 会被记成「上游错误」而不是「登录已失效」，账号永远不会被送去刷新/重登。
  // 过期就如实报：不给付费模型、标 expired + signIn，让宿主走 refresh 流程。
  const valid = subscriptionValid(meta, now)
  const expired = Boolean(meta?.expires) && meta.expires < now
  return {
    anonymous: false,
    plan: valid ? (meta?.plan ?? "") : "",
    entitlements: valid ? (meta?.entitlements ?? []) : [],
    paidIds: valid ? paidIdsOf(meta) : [],
    label: meta?.email ?? String(auth.accountId ?? ""),
    expires: meta?.expires ?? 0,
    expired,
    ...(expired ? { signIn: "expired" } : {}),
  }
}
