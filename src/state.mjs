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
// ④ 写后复核（第五轮）：以磁盘读回的内容为准，不以 save() 的返回值为准。Windows 上 rename
//    覆盖「正被另一进程读取」的目标会 EPERM；修前 save() 只删 tmp 返回 false，claimToday 不看
//    返回值照样报 claimed:true —— 实测并发读者 0ms 节流时 EPERM 率 44.7%、1ms 节流 0.7%，
//    双进程场景「自报 100/100、实际落盘 99/100」。现在写失败重试 8 次（第九轮起：注释与实现对齐，
//    早先注释写 3 实为 8），仍失败返回 persisted:false，checkin 层据此报 failed，绝不虚报
//    「已确认 / 连续 N 天」（陷阱 #96）。
// ⑥ 读失败 ≠ 不存在（第九轮）：load() 对「文件存在但读失败」（Windows AV/索引器独占句柄的
//    EBUSY/EPERM 是现实场景）返回 null，claimToday 的写分支据此跳过本轮。早先 catch 返回 {}，
//    瞬时读错误 → 单键账本覆盖落盘，整本账号记录无声消失且不留副本（原文件并没有损坏，
//    quarantineCorrupt 只覆盖「解析失败」）。
// ⑤ 锁不得阻塞宿主（第五轮）：claimToday 是同步函数、被 async 钩子直接调用，早先 400×5ms 的
//    Atomics.wait 实测同步阻塞宿主进程 2323/2360ms —— magpie 网关是单进程多插件，这段时间里
//    所有 provider 请求、在飞的 SSE 流、GUI 调用一起停摆（1ms 间隔 setInterval 增量 0 次）。
//    现在最多等 ~100ms；陈旧锁改用 renameSync 原子抢占（修前「statSync 判龄 → rmSync → wx」
//    四步非原子，实测两个进程 30/30 轮同时持锁，且 A 的 releaseLock 会删掉 B 刚建的锁）。
// ⑦ append-only 日志（第十四轮）：整份 JSON 的「读-改-写」在真并发下必然丢键——锁是 best-effort
//    （拿不到就无锁写），而每一次 save 都会把「自己快照里没有的键」一起抹掉，收敛补写本身也是
//    RMW，同样会被对端盖掉。实测 12 进程 × 8 键 × 5 轮：账本 188/192、282/288、375/384、
//    466/480，日志里打出「并集补写 10 轮未收敛」，键确实永久消失。
//    现在每次签到只往 <账本>.journal **追加一行**（O_APPEND，小行写入不会互相踩），
//    整份 JSON 文件降级成「投影」（供人读、供老版本兼容），丢了也无所谓：load() 以
//    「投影 + 日志逐行合并（后写胜）」为准，键不可能因为别人覆盖投影而消失。
//    约束：日志只追加、不截断（每条 ~80 字节，一天一账号一条 → 4MB 约 5 万条，够用几十年）。
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const FILE = path.join(
  String(process.env.DUCKAI_STATE_DIR ?? "").trim() || path.join(homedir(), ".config", "magpie"),
  "duckai-checkin.json",
)
const JOURNAL = `${FILE}.journal`

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Atomics.wait 不可用（部分运行时禁止主线程等待）时直接放弃等待。早先的兜底是
    // `while (Date.now() < until) {}` 满核忙等 —— 阻塞 2.3s 还烧满一个核，比阻塞本身更糟。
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

// 投影文件（人读/老版本兼容）。读失败返回 null（≠ 不存在），调用方据此不进入写分支。
// 重试 3 次：并发写者用「删+改名」降级路径刷新投影时，读者会撞上一个极短的 ENOENT/EBUSY
// 窗口——第十四轮 12 进程压力下这里有 2~3% 的读直接失败、签到被整轮放弃（实测 379/384）。
function readSnapshot() {
  let raw
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!existsSync(FILE)) return {}
      raw = readFileSync(FILE, "utf8")
      break
    } catch {
      // 读失败（EBUSY/EPERM/共享冲突/瞬时空窗）≠ 账本不存在：返回 null 让调用方不进入写分支。
      // 早先 catch 返回 {}，claimToday 会以「单键账本」覆盖落盘——整本账号记录被一个
      // 瞬时 IO 错误静默抹掉，且此时原文件并未损坏，quarantineCorrupt 不会留副本（第九轮修复）。
      if (attempt === 2) return null
      sleepSync(1)
    }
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

// 追加日志：每行 {"id":"<键>","record":{day,streak,at}}。坏行跳过（不因为一行烂掉丢整本）。
// 读失败返回 null（与「没有日志」区分开：读不到就不该认为某个键没签过）。
function readJournal() {
  let raw
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!existsSync(JOURNAL)) return []
      raw = readFileSync(JOURNAL, "utf8")
      break
    } catch {
      if (attempt === 2) return null
      sleepSync(1)
    }
  }
  const entries = []
  for (const line of String(raw).split("\n")) {
    const text = line.trim()
    if (!text) continue
    try {
      const parsed = JSON.parse(text)
      const id = parsed?.id
      const record = parsed?.record
      if (typeof id === "string" && record && typeof record === "object" && record.day) {
        entries.push([id, record])
      }
    } catch {
      /* 半行（进程在写一行中间被杀）或垃圾行：跳过，其余行仍然有效 */
    }
  }
  return entries
}

// 权威视图 = 投影 + 日志逐行合并（后写胜）。日志只追加，所以任何键都不会因为
// 别人覆盖投影而消失（第十四轮：修前 12 进程并发实测 188/192、282/288、375/384、466/480）。
function load() {
  const snapshot = readSnapshot()
  if (snapshot === null) return null
  const entries = readJournal()
  if (entries === null) return null
  if (!entries.length) return snapshot
  const merged = { ...snapshot }
  for (const [id, record] of entries) merged[id] = record
  return merged
}

// 一次签到 = 一行追加。O_APPEND 的小行写入不会互相踩，因此不需要锁，也不会丢别人的键。
function appendClaim(id, record) {
  try {
    ensureDir()
    appendFileSync(JOURNAL, `${JSON.stringify({ id, record })}\n`, "utf8")
    return true
  } catch {
    return false
  }
}

// 用 tmp 顶替账本文件。Windows 上 renameSync 覆盖「正被另一进程读取」的目标会 EPERM/EBUSY
// （实测并发读者 0ms 节流时失败率 44.7%、1ms 节流 0.7%、无读者 0%），所以先短重试，
// 再依次降级到「删+改名」与「直接覆写内容」。
function replaceWithTmp(tmp) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmp, FILE)
      return true
    } catch (error) {
      const busy = ["EPERM", "EBUSY", "EACCES", "EEXIST"].includes(error?.code)
      if (!busy) return false
      if (attempt < 5) sleepSync(2) // 读者通常几毫秒就放手，重试即可，不必立刻降级
    }
  }
  // 退路一：删掉目标再改名。有一个极短窗口文件不存在（读者会当成空账本），故只作最后手段。
  try {
    rmSync(FILE, { force: true })
    renameSync(tmp, FILE)
    return true
  } catch {
    /* 继续退路二 */
  }
  // 退路二：原地覆写内容（目标被共享读打开时通常仍可写）。
  try {
    copyFileSync(tmp, FILE)
    rmSync(tmp, { force: true })
    return true
  } catch {
    return false
  }
}

// ① 原子写：tmp + rename。返回是否写成功；失败时不留 tmp 垃圾。
function save(data) {
  const dir = path.dirname(FILE)
  const tmp = path.join(dir, `${path.basename(FILE)}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`)
  try {
    ensureDir()
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8")
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* tmp 清不掉也不影响主流程 */
    }
    return false
  }
  if (replaceWithTmp(tmp)) return true
  try {
    rmSync(tmp, { force: true })
  } catch {
    /* 同上 */
  }
  return false
}

export function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

export function nextUtcMidnight(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0))
  return next
}

// 自有属性才算记录：早先 `data[key] ?? null` 会让 readRecord("__proto__") 返回 {}
// （Object.prototype 本身）、readRecord("constructor") 返回一个函数，都被当成「已存在的签到记录」。
function ownRecord(data, id) {
  return data && typeof data === "object" && Object.hasOwn(data, id) ? data[id] : null
}

export function readRecord(key) {
  return ownRecord(load(), String(key))
}

// 返回 { claimed, persisted, streak, record }。
// persisted:false = 本机账本没写进去（日志追加失败或合并复核不通过）：调用方绝不能据此报
// 「已确认 / 连续 N 天」，那是虚报（陷阱 #96：签到只认流水实证）。
export function claimToday(key, { now = new Date() } = {}) {
  const id = String(key)
  const day = utcDay(now)
  const yesterday = utcDay(new Date(now.getTime() - 86_400_000))

  // 读不到磁盘现状就不 claim（第九轮契约）：此时不知道昨天签没签，也没有可信的写入基线。
  const peeked = load()
  if (peeked === null) return { claimed: false, persisted: false, streak: 0, record: null }

  // 快路径：今天已经签过（投影或日志里都算）。
  const already = ownRecord(peeked, id) ?? {}
  if (already.day === day) {
    return { claimed: false, persisted: true, streak: Number(already.streak) || 0, record: already }
  }

  let streak = 0
  for (let attempt = 0; attempt < 8; attempt++) {
    // 每轮都以「投影 + 日志」合并视图为准算连续天数，不用内存快照。
    const fresh = load()
    if (fresh === null) {
      sleepSync(2)
      continue
    }
    const current = ownRecord(fresh, id) ?? {}
    if (current.day === day) {
      return { claimed: false, persisted: true, streak: Number(current.streak) || 0, record: current }
    }
    streak = current.day === yesterday ? (Number(current.streak) || 0) + 1 : 1
    const record = { day, streak, at: now.toISOString() }

    // ① 权威写入：往日志追加一行。别人并发写投影动的只是别人的键，我们这行append之后
    //    不可能被覆盖掉（这正是第十四轮修掉的丢键路径）。
    if (!appendClaim(id, record)) {
      sleepSync(2)
      continue
    }
    // ② 投影刷新（best-effort）：写失败只是投影陈旧，事实已在日志里，下次 load 会自动补齐。
    save({ ...fresh, [id]: record })
    // ③ 复核以合并视图为准，不以任何写接口的返回值为准。
    const back = ownRecord(load(), id)
    if (back && back.day === day && Number(back.streak) === Number(streak)) {
      return { claimed: true, persisted: true, streak, record }
    }
    // 复核不通过（极端：日志读不到/被截断）：退让一下再试，避免空转。
    sleepSync(2)
  }
  console.error(`[duckai] 签到账本 8 轮追加后复核仍不通过（键 ${id}，日 ${day}）：本条不报「已确认」`)
  return { claimed: false, persisted: false, streak, record: null }
}

export function checkinFile() {
  return FILE
}

export function journalFile() {
  return JOURNAL
}

// 离线回归测试注入用（load 的三种结果：{} 不存在 / null 读失败 / 解析失败隔离后 {}）。
export const __testables = { load, readJournal }
