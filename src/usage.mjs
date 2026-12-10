// 账号卡片上的额度/权益：把 /status 的窗口映射成 magpie 的 usage 结构。
import { PROVIDER_NAME } from "./context.mjs"

const WINDOW_SPAN = {
  six_hours: 6 * 3600,
  day: 24 * 3600,
  iso_week: 7 * 24 * 3600,
  month: 30 * 24 * 3600,
}

const WINDOW_LABEL = {
  six_hours: "6 小时窗口",
  day: "今日额度",
  iso_week: "本周额度",
  month: "本月额度",
}

// 铁律：厂商报了 used 才给 used；没报必须省略 used（宿主会转成 null），绝不填 0——
// 0 会被读成「额度已用尽」，宿主据此把账号排到耗尽队列首位。
// 坑：Number(null) / Number("") / Number(false) 都是 0 且 Number.isFinite(0) 为 true，
// 所以只看 isFinite 会把「没上报」误判成「已用 0%」。这里先看原始值的形状。
export function percentUsedOf(value) {
  if (value === null || value === undefined) return null
  const type = typeof value
  if (type === "boolean" || type === "object" || type === "function" || type === "symbol") return null
  if (type === "string" && value.trim() === "") return null
  const percent = Number(value)
  return Number.isFinite(percent) ? percent : null
}

export function windowsOf(statusBody) {
  const raw = statusBody?.fixedCostWindowUsage?.windows
  if (!Array.isArray(raw) || raw.length === 0) return []
  return raw.map((entry) => {
    const id = String(entry?.id ?? entry?.label ?? "window")
    const percent = percentUsedOf(entry?.percentUsed)
    return {
      name: WINDOW_LABEL[id] ?? id,
      // percent === null（含 0 之外的所有「没报」形状）→ 只给 display，绝不写 used:0
      ...(percent === null ? { display: "已用额度未上报" } : { used: percent }),
      ...(entry?.resetAt ? { resetsAt: String(entry.resetAt) } : {}),
      ...(WINDOW_SPAN[id] ? { span: WINDOW_SPAN[id] } : {}),
      ...(entry?.isBypassable === true ? { aside: true } : {}),
    }
  })
}

export function grantOf(statusBody) {
  const grant = statusBody?.grant
  if (!grant || typeof grant !== "object") return null
  const amount = Number(grant.amount ?? grant.credits ?? grant.total ?? 0)
  if (!Number.isFinite(amount) || amount <= 0) return null
  return { amount, unit: String(grant.unit ?? grant.currency ?? "credits") }
}

// 免费/匿名通道没有官方窗口：给一条只读说明，卡片上直接显示文字。
export function freeTierWindow(modelCount) {
  return {
    name: "免费额度",
    display: `${modelCount} 个匿名模型 · 每日 00:00 UTC 重置`,
    aside: true,
  }
}

export function planWindow(plan, modelCount) {
  const name = plan ? plan.toUpperCase() : "订阅"
  return {
    name: `${name} 权益`,
    display: `${modelCount} 个付费模型 · ${plan === "pro" ? "更高推理档位与 2 倍额度" : "含 GPT-6.1 Terra / Claude Sonnet 5.5"}`,
    aside: true,
  }
}

export function usageOf({ auth, status, plan, paidModelCount, freeModelCount }) {
  const windows = []
  if (status?.ok) windows.push(...windowsOf(status.body))
  windows.push(freeTierWindow(freeModelCount))
  if (plan) windows.push(planWindow(plan, paidModelCount))
  const grant = status?.ok ? grantOf(status.body) : null
  if (grant) {
    windows.push({
      name: "活动赠送",
      balance: grant.amount,
      unit: grant.unit,
      display: `${grant.amount} ${grant.unit}`,
    })
  }
  return {
    plan: plan ? plan.toUpperCase() : PROVIDER_NAME,
    user: auth?.label || undefined,
    ...(auth?.expires ? { until: auth.expires } : {}),
    // 403/读不到额度一律 kept：只有上游 401/403 + 明确 signInRequired 才算过期；
    // 匿名账号的 WAF 403 不能写成 lapsed（宿主会误判整账号失效）。
    signIn:
      !status?.ok && status?.status === 401 && status?.code === "sign_in_required" && !auth?.anonymous
        ? "expired"
        : "kept",
    windows,
    ...(status?.ok ? {} : { error: status?.message || "读取上游状态失败" }),
  }
}
