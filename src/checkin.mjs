// 每日签到：确认当日额度已刷新（Duck.ai 的额度在 UTC 0 点重置），并记连续天数。
import { claimToday, nextUtcMidnight, readRecord, utcDay } from "./state.mjs"

export function checkinKey(auth) {
  return (
    String(auth?.uid ?? "").trim() ||
    String(auth?.accountId ?? "").trim() ||
    String(auth?.access ?? "").slice(0, 24) ||
    "duckai"
  )
}

export function describeStatus(status) {
  if (!status?.ok) return status?.message || "上游状态不可读"
  const windows = status.body?.fixedCostWindowUsage?.windows
  if (Array.isArray(windows) && windows.length > 0) {
    const day = windows.find((w) => String(w?.id ?? "") === "day")
    if (day && Number.isFinite(Number(day.percentUsed))) return `今日额度已用 ${Math.round(Number(day.percentUsed))}%`
  }
  return "额度通道正常"
}

export async function checkinOf({ auth, status, now = new Date() }) {
  const key = checkinKey(auth)
  const day = utcDay(now)

  if (!status?.ok) {
    const message = status?.message || "读取上游状态失败"
    if (status?.status === 429) {
      return { outcome: "failed", message, until: nextUtcMidnight(now).toISOString() }
    }
    if (status?.status === 401 || status?.status === 403) {
      return { outcome: "failed", message: `登录已失效：${message}`, until: nextUtcMidnight(now).toISOString() }
    }
    return { outcome: "failed", message, until: new Date(now.getTime() + 30 * 60_000).toISOString() }
  }

  const previous = readRecord(key)
  const { claimed, streak } = claimToday(key, { now })
  if (!claimed && previous?.day === day) {
    return {
      outcome: "done",
      streak: Number(previous.streak) || streak,
      message: `今天已签到（连续 ${Number(previous.streak) || streak} 天）`,
      until: nextUtcMidnight(now).toISOString(),
    }
  }

  return {
    outcome: "claimed",
    streak,
    message: `签到成功：连续 ${streak} 天 · ${describeStatus(status)} · 额度每日 00:00 UTC 重置`,
    until: nextUtcMidnight(now).toISOString(),
  }
}
