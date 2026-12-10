// 本地签到账：每个账号一条（按 UTC 日记，Duck.ai 的额度在 UTC 0 点重置）。
//
// 写入契约（第四轮修复，三条都是实测事故）：
// ① 原子写：先写同目录唯一 tmp 文件（<name>.<pid>.<rand>.tmp），再 renameSync 覆盖。
//    磁盘上任何时刻都是完整 JSON；rename 失败就把 tmp 删掉，不留垃圾。
// ② 读-改-写：save 之前重新 load 并 merge，落盘的是「磁盘现状 + 本次变更」，不是内存快照。
//    再加一把 best-effort 文件锁把窗口压到最小（拿不到锁也照写，绝不死等）。
//    修前实测：两个进程各 claimToday 150 个不同 key → 只剩 33/300（内存快照互相覆盖）。
// ③ 坏文件不静默丢弃：解析失败时改名保留为 <name>.corrupt-<ts>-<pid> 再返回 {}。
//    修前实测：半截 JSON + 已有 streak 7 → load 静默返回 {} → claimToday 把 streak 写成 1，
//    历史无声消失且没有任何可抢救的副本。
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const FILE = path.join(
  String(process.env.DUCKAI_STATE_DIR ?? "").trim() || path.join(homedir(), ".config", "magpie"),
  "duckai-checkin.json",
)
const LOCK_FILE = `${FILE}.lock`
const LOCK_WAIT_MS = 5 // 锁被占用时的轮询间隔
const LOCK_ATTEMPTS = 400 // 最多等 ~2s，等不到就无锁写（仍然重读 merge）
const LOCK_STALE_MS = 5_000 // 锁龄超过这个值视为崩溃残留，抢过来

function sleepSync(ms) {
  const until = Date.now() + ms
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    while (Date.now() < until) {
      /* 忙等兜底（Atomics.wait 不可用时） */
    }
  }
}

function ensureDir() {
  try {
    mkdirSync(path.dirname(FILE), { recursive: true })
  } catch {
    /* 目录建不出来后面自然会失败并被吞掉 */
  }
}

// 坏文件改名保留，返回备份路径（保留失败也不抛：签到本身不能被账本拖死）。
function quarantineCorrupt(raw) {
  const backup = `${FILE}.corrupt-${Date.now()}-${process.pid}`
  try {
    renameSync(FILE, backup)
    return backup
  } catch {
    try {
      writeFileSync(backup, String(raw ?? ""), "utf8")
    } catch {
      /* 连副本都写不出来就算了 */
    }
    return backup
  }
}

function load() {
  let raw
  try {
    if (!existsSync(FILE)) return {}
    raw = readFileSync(FILE, "utf8")
  } catch {
    return {}
  }
  if (!String(raw).trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    // ③ 撕裂/损坏：留副本再当成空账本，绝不静默丢历史
    quarantineCorrupt(raw)
    return {}
  }
}

// ① 原子写：tmp + rename。返回是否写成功。
function save(data) {
  const dir = path.dirname(FILE)
  const tmp = path.join(dir, `${path.basename(FILE)}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`)
  try {
    ensureDir()
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8")
    renameSync(tmp, FILE)
    return true
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp 清不掉也不影响主流程 */
    }
    return false
  }
}

// best-effort 互斥：O_EXCL 建锁文件。拿不到（超时/权限问题）就返回 false，调用方无锁继续。
function acquireLock() {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      const fd = openSync(LOCK_FILE, "wx")
      try {
        writeSync(fd, String(process.pid))
      } catch {
        /* pid 只用于排查 */
      }
      closeSync(fd)
      return true
    } catch (error) {
      if (error?.code !== "EEXIST") return false
      try {
        if (Date.now() - statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) {
          rmSync(LOCK_FILE, { force: true }) // 崩溃残留的陈旧锁
          continue
        }
      } catch {
        continue // 锁刚被释放，立刻重试
      }
      sleepSync(LOCK_WAIT_MS)
    }
  }
  return false
}

function releaseLock() {
  try {
    rmSync(LOCK_FILE, { force: true })
  } catch {
    /* 忽略 */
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
  const id = String(key)
  const day = utcDay(now)
  const yesterday = utcDay(new Date(now.getTime() - 86_400_000))

  // 快路径：今天已经签过就不必抢锁。
  const peeked = load()[id] ?? {}
  if (peeked.day === day) {
    return { claimed: false, streak: Number(peeked.streak) || 0, record: peeked }
  }

  ensureDir()
  const locked = acquireLock()
  try {
    // ② 落盘前重读磁盘并 merge：别的进程在这期间写入的记录不会被内存快照覆盖掉。
    const fresh = load()
    const current = fresh[id] ?? {}
    if (current.day === day) {
      return { claimed: false, streak: Number(current.streak) || 0, record: current }
    }
    const streak = current.day === yesterday ? (Number(current.streak) || 0) + 1 : 1
    const record = { day, streak, at: now.toISOString() }
    save({ ...fresh, [id]: record })
    return { claimed: true, streak, record }
  } finally {
    if (locked) releaseLock()
  }
}

export function checkinFile() {
  return FILE
}
