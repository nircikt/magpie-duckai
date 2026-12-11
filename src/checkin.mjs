// 每日签到：确认当日额度已刷新（Duck.ai 的额度在 UTC 0 点重置），并记连续天数。
import { createHash } from "node:crypto"

import { accessOf, decodeJwtPayload, isAnonymous } from "./auth.mjs"
import { claimToday, nextUtcMidnight, readRecord, utcDay } from "./state.mjs"
import { percentUsedOf } from "./usage.mjs"

// 签到键优先级：uid → accountId → JWT payload 里的稳定标识（email/sub 等）→ access 全串的短哈希。
// 绝不能取 access 前 24 字符：RS256 JWT 的 header 段是固定的，前 24 字符全是
// "eyJhbGciOiJSUzI1NiIsInR5"，两个不同邮箱的账号会拿到同一个键（实测 B 读到 A 的签到记录）。
const JWT_IDENTITY_FIELDS = ["email", "sub", "uid", "accountId", "account_id", "name"]

function jwtIdentity(access) {
  const payload = decodeJwtPayload(access)
  if (!payload) return ""
  for (const field of JWT_IDENTITY_FIELDS) {
    const value = String(payload[field] ?? "").trim()
    if (value) return value
  }
  return ""
}

// 没有 JWT 可解时的兜底：全串 sha256 取前 16 hex（稳定、且不同凭据必然不同键）。
function shortHash(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 16)
}

export function checkinKey(auth) {
  const uid = String(auth?.uid ?? "").trim()
  if (uid) return uid
  const accountId = String(auth?.accountId ?? "").trim()
  if (accountId) return accountId
  const access = accessOf(auth)
  // 兜底共享键（有意）：无凭据账号共用 "duckai"、匿名通道共用 shortHash("anonymous")——
  // 匿名签到是展示性质，usage.test.mjs 把这条语义钉死。真实账号（有 uid/accountId/JWT）必然各得各键。
  if (!access) return "duckai"
  return jwtIdentity(access) || shortHash(access)
}

export function describeStatus(status) {
  if (!status?.ok) return status?.message || "上游状态不可读"
  const windows = status.body?.fixedCostWindowUsage?.windows
  if (Array.isArray(windows) && windows.length > 0) {
    const day = windows.find((w) => String(w?.id ?? "") === "day")
    if (day) {
      const percent = percentUsedOf(day.percentUsed)
      // 厂商没上报比例时不能说「已用 0%」：百分比缺失会被读成「额度全新」或「已用尽」，两个结论都错。
      if (percent === null) return "今日额度：上游未上报已用比例"
      return `今日额度已用 ${Math.round(percent)}%`
    }
  }
  return "额度通道正常"
}

export async function checkinOf({ auth, status, now = new Date() }) {
  const key = checkinKey(auth)
  const day = utcDay(now)

  if (!status?.ok) {
    const message = status?.message || "读取上游状态失败"
    if (status?.status === 429) {
      // 429 / 登录失效当天**故意不落账**（只认实证，陷阱 #96）：连续天数 = 「连续确认日」，
      // 上游额度耗尽断签一天次日 streak 归 1 是自洽口径，不是 bug——虚报延续才是。
      return { outcome: "failed", message, until: nextUtcMidnight(now).toISOString() }
    }
    // 与 usage 层同一判据：只有「上游明确说需要重新登录」+ 非匿名通道才算登录失效。
    // 匿名账号（access 为空或 "anonymous"）根本没有登录态，它的 401 来自 WAF/挑战失败，
    // 报「登录已失效」会引导用户去重登一个不存在登录态的通道；没有 code 的 401 同理不判失效。
    if (status?.status === 401 && status?.code === "sign_in_required" && !isAnonymous(auth)) {
      return { outcome: "failed", message: `登录已失效：${message}`, until: nextUtcMidnight(now).toISOString() }
    }
    return { outcome: "failed", message, until: new Date(now.getTime() + 30 * 60_000).toISOString() }
  }

  const previous = readRecord(key)
  const { claimed, streak, persisted } = claimToday(key, { now })
  // 写后复核失败（账本被占用 / 降级只写进半截）：绝不虚报「已确认 / 连续 N 天」（陷阱 #96），
  // 报 failed 让宿主 30 分钟后重试；claimed 此时为 false、record 为 null，不能落进下面的 done 分支。
  if (persisted === false) {
    return {
      outcome: "failed",
      message: "签到记录写入失败（本机账本被占用），稍后自动重试",
      until: new Date(now.getTime() + 30 * 60_000).toISOString(),
    }
  }
  if (!claimed && previous?.day === day) {
    return {
      outcome: "done",
      streak: Number(previous.streak) || streak,
      message: `今天已签到（连续 ${Number(previous.streak) || streak} 天）`,
      until: nextUtcMidnight(now).toISOString(),
    }
  }

  return {
    outcome: "done",
    streak,
    message: `今日额度窗口已确认：连续 ${streak} 天 · ${describeStatus(status)} · Duck.ai 在 00:00 UTC 自动重置，无需签到`,
    until: nextUtcMidnight(now).toISOString(),
  }
}
