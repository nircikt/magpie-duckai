import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

// state.mjs 在 import 时就把 DUCKAI_STATE_DIR 固定成账本路径，所以先建临时目录再动态 import。
// 全程只用 os.tmpdir() 下的临时目录，绝不碰 ~/.config/magpie（那是宿主的真实配置）。
const dir = mkdtempSync(path.join(tmpdir(), "duckai-state-test-"))
process.env.DUCKAI_STATE_DIR = dir

const { claimToday, readRecord, checkinFile, utcDay } = await import("../src/state.mjs")

// 子进程要用绝对 URL 才能 import 到真实源码（不重抄任何实现）
const STATE_SRC = new URL("../src/state.mjs", import.meta.url).href
const FILE = checkinFile()
const LOCK = `${FILE}.lock`

const leftoverTmp = () => readdirSync(dir).filter((f) => f.endsWith(".tmp"))
const corruptFiles = () => readdirSync(dir).filter((f) => f.includes(".corrupt-"))

test.after(() => rmSync(dir, { recursive: true, force: true }))

test("P0-4 账本路径落在临时目录里（不写宿主配置目录）", () => {
  assert.equal(FILE, path.join(dir, "duckai-checkin.json"))
  assert.equal(path.dirname(FILE), dir)
})

test("P0-4 原子写：落盘是完整 JSON，不残留 tmp，锁用完即释放", () => {
  writeFileSync(FILE, "{}", "utf8")
  const now = new Date("2026-12-11T02:00:00Z")
  const first = claimToday("atomic-1", { now })
  assert.equal(first.claimed, true)
  assert.equal(first.streak, 1)
  assert.equal(first.record.day, utcDay(now))

  const raw = readFileSync(FILE, "utf8")
  const parsed = JSON.parse(raw) // 修前非原子写会留下半截 JSON，这里必须能完整解析
  assert.deepEqual(parsed["atomic-1"], first.record)
  assert.deepEqual(leftoverTmp(), [], "写完后不能残留 .tmp")
  assert.equal(existsSync(LOCK), false, "锁必须释放")

  const again = claimToday("atomic-1", { now: new Date("2026-12-11T09:00:00Z") })
  assert.equal(again.claimed, false, "同一天不重复签")
  assert.equal(again.streak, 1)

  const next = claimToday("atomic-1", { now: new Date("2026-12-12T01:00:00Z") })
  assert.equal(next.claimed, true)
  assert.equal(next.streak, 2, "连续两天 streak 累加")
})

test("P0-4 撕裂 JSON 不被静默当成空账本：坏文件改名保留为 .corrupt-*", () => {
  writeFileSync(FILE, JSON.stringify({ "keep-1": { day: "2026-12-10", streak: 7, at: "2026-12-10T01:00:00.000Z" } }, null, 2), "utf8")
  const torn = readFileSync(FILE, "utf8").slice(0, 60) // 半截 JSON
  assert.throws(() => JSON.parse(torn), "前提：这段确实是坏 JSON")
  writeFileSync(FILE, torn, "utf8")

  const result = claimToday("keep-1", { now: new Date("2026-12-11T02:00:00Z") })
  assert.equal(result.claimed, true)

  const corrupt = corruptFiles()
  assert.equal(corrupt.length, 1, "坏文件必须被改名保留，不能无声丢掉（修前直接静默当空账本）")
  assert.equal(readFileSync(path.join(dir, corrupt[0]), "utf8"), torn, "保留的副本就是那半截原文，可人工抢救")

  const after = JSON.parse(readFileSync(FILE, "utf8"))
  assert.equal(after["keep-1"].day, "2026-12-11")
  // 半截 JSON 本身无法恢复旧 streak（原文已不完整），但副本留下了，且新账本从此是完整可解析的
  assert.equal(after["keep-1"].streak, 1)
  assert.deepEqual(leftoverTmp(), [])
})

test("P0-4 空文件不算损坏：不产生 .corrupt-* 副本", () => {
  for (const corrupt of corruptFiles()) rmSync(path.join(dir, corrupt), { force: true })
  writeFileSync(FILE, "", "utf8")
  const result = claimToday("empty-file", { now: new Date("2026-12-11T02:00:00Z") })
  assert.equal(result.claimed, true)
  assert.deepEqual(corruptFiles(), [], "空账本是合法状态，不该被当成坏文件")
  assert.equal(JSON.parse(readFileSync(FILE, "utf8"))["empty-file"].streak, 1)
})

test("P0-4 落盘的是「磁盘现状 + 本次变更」，不是内存快照（save 前重读 merge）", () => {
  // 这条锁定 merge 语义：外部进程写进来的记录不能被本次写入覆盖掉。
  // 窄窗口（load 与 save 之间）的真实竞争由下面「两个进程各 claim 150 个 key」那条覆盖
  // （修前实测只剩 61/300、探针另一次 33/300）。
  const now = new Date("2026-12-11T02:00:00Z")
  writeFileSync(FILE, JSON.stringify({ "m-1": { day: "2026-12-11", streak: 3, at: "2026-12-11T01:00:00.000Z" } }, null, 2), "utf8")
  const snapshot = JSON.parse(readFileSync(FILE, "utf8")) // 相当于本进程早先读到的内存快照
  // 另一个进程在本进程 save 之前写入了 m-2。修前：本进程用 snapshot 覆盖回去，m-2 直接消失。
  writeFileSync(FILE, JSON.stringify({ ...snapshot, "m-2": { day: "2026-12-11", streak: 1, at: "2026-12-11T01:30:00.000Z" } }, null, 2), "utf8")

  claimToday("m-3", { now })

  const after = JSON.parse(readFileSync(FILE, "utf8"))
  assert.deepEqual(Object.keys(after).sort(), ["m-1", "m-2", "m-3"], "别人写的记录不能被覆盖掉")
  assert.equal(after["m-1"].streak, 3)
  assert.equal(after["m-2"].streak, 1)
  assert.equal(after["m-3"].day, utcDay(now))
})

test("P0-4 别的进程已签今天 → claimed:false，且不改写它的 streak", () => {
  const now = new Date("2026-12-11T05:00:00Z")
  writeFileSync(FILE, JSON.stringify({ "race-1": { day: utcDay(now), streak: 9, at: "2026-12-11T00:10:00.000Z" } }, null, 2), "utf8")
  const result = claimToday("race-1", { now })
  assert.equal(result.claimed, false)
  assert.equal(result.streak, 9)
  assert.equal(JSON.parse(readFileSync(FILE, "utf8"))["race-1"].streak, 9, "不能把别人的 streak 改小")
})

test("P0-4 readRecord：缺文件返回 null，写过的记录能读回", () => {
  rmSync(FILE, { force: true })
  assert.equal(readRecord("nobody"), null)
  const now = new Date("2026-12-11T06:00:00Z")
  const result = claimToday("read-1", { now })
  assert.deepEqual(readRecord("read-1"), result.record)
  assert.equal(readRecord("read-2"), null)
})

test("P0-4 陈旧锁（进程崩溃残留）会被抢过来，签到不会被永久卡死", () => {
  writeFileSync(LOCK, "999999", "utf8")
  const past = new Date(Date.now() - 60_000) // 锁龄 60s，远超 LOCK_STALE_MS
  utimesSync(LOCK, past, past)
  const result = claimToday("stale-lock", { now: new Date("2026-12-11T07:00:00Z") })
  assert.equal(result.claimed, true)
  assert.equal(result.streak, 1)
  assert.equal(existsSync(LOCK), false, "用完要把锁清掉")
  assert.equal(JSON.parse(readFileSync(FILE, "utf8"))["stale-lock"].day, "2026-12-11")
})

// 跨进程并发：两个子进程各 claim 150 个不同 key。修前实测只剩 33/300（内存快照互相覆盖）。
// 这条依赖「save 前重读 merge」+ best-effort 文件锁；若某天 CI 上不稳定，
// 上面两条（重读 merge / 原子写）已经覆盖了同一根因的单机行为。
test("P0-4 两个进程各 claim 150 个不同 key → 300 个全部落盘", { timeout: 120_000 }, async () => {
  writeFileSync(FILE, "{}", "utf8")
  for (const corrupt of corruptFiles()) rmSync(path.join(dir, corrupt), { force: true })
  const now = new Date("2026-12-11T03:00:00Z")

  const runChild = (from, to) =>
    new Promise((resolve, reject) => {
      const code = [
        `const { claimToday } = await import(${JSON.stringify(STATE_SRC)})`,
        `const now = new Date(${now.getTime()})`,
        `for (let i = ${from}; i < ${to}; i++) claimToday("pkey-" + i, { now })`,
      ].join("\n")
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...process.env, DUCKAI_STATE_DIR: dir },
        stdio: ["ignore", "ignore", "ignore"],
      })
      child.on("error", reject)
      child.on("exit", (status) => (status === 0 ? resolve(status) : reject(new Error(`子进程退出码 ${status}`))))
    })

  await Promise.all([runChild(0, 150), runChild(150, 300)])

  const after = JSON.parse(readFileSync(FILE, "utf8"))
  const keys = Object.keys(after)
  assert.equal(keys.length, 300, `期望 300 个 key 全部落盘，实际 ${keys.length}（修前实测 33）`)
  const missing = []
  for (let i = 0; i < 300; i++) if (!after[`pkey-${i}`]) missing.push(i)
  assert.deepEqual(missing, [], "缺失的 key 序号")
  assert.deepEqual(leftoverTmp(), [], "并发写完不能残留 .tmp")
  assert.equal(existsSync(LOCK), false, "锁文件必须被清掉")
})
