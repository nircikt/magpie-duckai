// 本地签到账：每个账号一条（北京日之外按 UTC 记，Duck.ai 的额度在 UTC 0 点重置）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const FILE = path.join(
  String(process.env.DUCKAI_STATE_DIR ?? "").trim() || path.join(homedir(), ".config", "magpie"),
  "duckai-checkin.json",
)

function load() {
  try {
    if (!existsSync(FILE)) return {}
    const parsed = JSON.parse(readFileSync(FILE, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function save(data) {
  try {
    mkdirSync(path.dirname(FILE), { recursive: true })
    writeFileSync(FILE, JSON.stringify(data, null, 2), "utf8")
  } catch {
    /* 账本写不进去不影响签到本身 */
  }
}

export function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

export function nextUtcMidnight(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0))
  return next
}

export function readRecord(key) {
  const data = load()
  return data[String(key)] ?? null
}

// 返回 { claimed, streak, record }
export function claimToday(key, { now = new Date() } = {}) {
  const day = utcDay(now)
  const data = load()
  const current = data[String(key)] ?? {}
  if (current.day === day) {
    return { claimed: false, streak: Number(current.streak) || 0, record: current }
  }
  const yesterday = utcDay(new Date(now.getTime() - 86_400_000))
  const streak = current.day === yesterday ? (Number(current.streak) || 0) + 1 : 1
  const record = { day, streak, at: now.toISOString() }
  data[String(key)] = record
  save(data)
  return { claimed: true, streak, record }
}

export function checkinFile() {
  return FILE
}
