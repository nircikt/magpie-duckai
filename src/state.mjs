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
import {
  closeSync,
  copyFileSync,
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
// 早先是 400 次（~2s 上限）：实测同步阻塞宿主 2323/2360ms（见文件头 ⑤）。锁只是 best-effort，
// 等不到就无锁走「写前重读 merge + 写后复核 + 重试」，不值得为它停摆整个网关。
const LOCK_ATTEMPTS = 20 // 最多等 ~100ms
const LOCK_STALE_MS = 5_000 // 锁龄超过这个值视为崩溃残留，原子抢过来
// 锁的所有权凭证：releaseLock 只删自己的锁，避免抢占竞态下删掉别人刚建的锁。
const LOCK_TOKEN = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`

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

function load() {
  let raw
  try {
    if (!existsSync(FILE)) return {}
    raw = readFileSync(FILE, "utf8")
  } catch {
    // 读失败（EBUSY/EPERM/共享冲突）≠ 账本不存在：返回 null 让调用方不进入写分支。
    // 早先 catch 返回 {}，claimToday 会以「单键账本」覆盖落盘——整本账号记录被一个
    // 瞬时 IO 错误静默抹掉，且此时原文件并未损坏，quarantineCorrupt 不会留副本（第九轮修复）。
    return null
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

// 陈旧锁抢占必须原子：早先是「statSync 判龄 → rmSync → openSync('wx')」四步非原子，
// 两个进程会同时判 stale、同时 rmSync、同时 wx 成功 → 实测 30/30 轮双双持锁（重叠 300–600ms），
// 而互斥失效又正好把 ④ 的写后复核暴露给 EPERM。renameSync 覆盖是原子的：抢输的一方拿 ENOENT，
// 只有一个进程能进入「清掉陈旧锁 → 重新 wx 建锁」。
function stealStaleLock() {
  const stale = `${LOCK_FILE}.stale-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    renameSync(LOCK_FILE, stale)
  } catch {
    return false // 别人已经抢走，或锁刚被释放
  }
  try {
    rmSync(stale, { force: true })
  } catch {
    /* 残骸清不掉也不影响：它已经不是锁文件了 */
  }
  return true
}

// best-effort 互斥：O_EXCL 建锁文件。拿不到（超时/权限问题）就返回 false，调用方无锁继续
// （仍然重读 merge + 写后复核），绝不死等。
function acquireLock() {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      const fd = openSync(LOCK_FILE, "wx")
      try {
        writeSync(fd, LOCK_TOKEN)
      } catch {
        /* token 只用于 releaseLock 认所有权 */
      }
      closeSync(fd)
      return true
    } catch (error) {
      if (error?.code !== "EEXIST") return false
      try {
        if (Date.now() - statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) {
          // 崩溃残留的陈旧锁：抢到才重试建锁，抢输说明别人已持锁，按新鲜锁退避。
          if (stealStaleLock()) continue
          sleepSync(LOCK_WAIT_MS)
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
    // 只删自己的锁：早先无条件 rmSync，抢占竞态下会把别的进程刚建的锁删掉，
    // 于是第三个进程随即可进入临界区。
    if (readFileSync(LOCK_FILE, "utf8") !== LOCK_TOKEN) return
  } catch {
    return // 锁已不在（被别人抢走或已释放）
  }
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

// 自有属性才算记录：早先 `data[key] ?? null` 会让 readRecord("__proto__") 返回 {}
// （Object.prototype 本身）、readRecord("constructor") 返回一个函数，都被当成「已存在的签到记录」。
function ownRecord(data, id) {
  return data && typeof data === "object" && Object.hasOwn(data, id) ? data[id] : null
}

export function readRecord(key) {
  return ownRecord(load(), String(key))
}

// 返回 { claimed, persisted, streak, record }。
// persisted:false = 本机账本没写进去（写失败或写后复核不通过）：调用方绝不能据此报
// 「已确认 / 连续 N 天」，那是虚报（陷阱 #96：签到只认流水实证）。
export function claimToday(key, { now = new Date() } = {}) {
  const id = String(key)
  const day = utcDay(now)
  const yesterday = utcDay(new Date(now.getTime() - 86_400_000))

  // 快路径：今天已经签过就不必抢锁。
  const peeked = ownRecord(load(), id) ?? {}
  if (peeked.day === day) {
    return { claimed: false, persisted: true, streak: Number(peeked.streak) || 0, record: peeked }
  }

  ensureDir()
  const locked = acquireLock()
  try {
    let streak = 0
    // 写失败/复核不通过就重来一轮（重读 → merge → 写 → 复核），最多 8 次。
    for (let attempt = 0; attempt < 8; attempt++) {
      // ② 落盘前重读磁盘并 merge：别的进程在这期间写入的记录不会被内存快照覆盖掉。
      const fresh = load()
      // 读失败这轮绝不写：fresh 为 null 意味着磁盘现状未知，拿 {} 兜底会写单键账本覆盖整本。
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
      const expected = { ...fresh, [id]: record }
      if (!save(expected)) continue
      // ④ 写后复核：以磁盘读回的内容为准，不 save() 的返回值为准
      //    （Windows rename 在并发读者下会 EPERM，降级路径也可能只写进一半）。
      const back = ownRecord(load(), id)
      if (back && back.day === day && Number(back.streak) === Number(streak)) {
        // ⑤ 并集补写：自我复核只能证明「我们的键在」，证明不了「别人的键没被我们盖掉」。
        //    实测（1.1.6）：两个进程各 claim 150 个不同 key，300 个里偶尔只剩 299 ——
        //    A 在 load() 之后、rename 之前，B 写进了自己的键；A 的快照里没有 B 的键，
        //    A 覆盖之后 B 的键永久消失，而 A、B 各自的自我复核都已经通过了。
        //    1.1.7 修法：把补写从「单次 save」改成「循环到收敛」——补写本身也是一轮
        //    「重读 → merge → 写」，同样可能被对端紧接着的写入盖掉（实测带 I/O 压力
        //    连跑 15 轮，单次补写仍偶发 299/300）。每轮都以磁盘现状为准做并集
        //    （{ ...expected, ...snapshot }：expected 里有而磁盘缺的键补回，磁盘上更新的
        //    值一律保留），操作幂等且只增不减，A、B 双方都在补写时会收敛。
        const expectedKeys = Object.keys(expected)
        for (let repair = 0; repair < 10; repair++) {
          const snapshot = load()
          if (snapshot === null) {
            sleepSync(2)
            continue
          }
          const missing = expectedKeys.filter((k) => !Object.hasOwn(snapshot, k))
          if (!missing.length) break // 已收敛：磁盘上有我们该负责的全部键
          if (!save({ ...expected, ...snapshot })) {
            sleepSync(2)
            continue
          }
          const verify = load()
          // 收敛判据不止「键都在」：我们自己的键还得仍是我们写的 day/streak
          //（并发写者重写同键时以磁盘为准，但那在收敛意义上不算完成）。
          const own = verify && typeof verify === "object" ? ownRecord(verify, id) : null
          if (verify && expectedKeys.every((k) => Object.hasOwn(verify, k)) && own && own.day === day) break
          sleepSync(2) // 补写又被盖掉了：让别的进程放手再来一轮
        }
        // 循环耗尽仍未收敛：不静默。键丢失对调用方与运维必须可观测（陷阱 #96 的流水不能悄悄缺页）。
        const finalState = load()
        if (finalState && typeof finalState === "object") {
          const stillMissing = expectedKeys.filter((k) => !Object.hasOwn(finalState, k))
          if (stillMissing.length) {
            console.error(
              `[duckai] 签到账本并集补写 10 轮未收敛，仍有 ${stillMissing.length} 个键未落盘（并发写者覆盖）：${stillMissing
                .slice(0, 8)
                .join(", ")}${stillMissing.length > 8 ? " 等" : ""}`,
            )
          }
        }
        return { claimed: true, persisted: true, streak, record }
      }
      // 复核不通过（并发写者刚覆盖 / 降级写半截）：让别的进程放手再来一轮，避免空转重试。
      sleepSync(2)
    }
    return { claimed: false, persisted: false, streak, record: null }
  } finally {
    if (locked) releaseLock()
  }
}

export function checkinFile() {
  return FILE
}

// 离线回归测试注入用（load 的三种结果：{} 不存在 / null 读失败 / 解析失败隔离后 {}）。
export const __testables = { load }
