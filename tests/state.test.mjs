import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

// state.mjs 在 import 时就把 DUCKAI_STATE_DIR 固定成账本路径，所以先建临时目录再动态 import。
// 全程只用 os.tmpdir() 下的临时目录，绝不碰 ~/.config/magpie（那是宿主的真实配置）。
const dir = mkdtempSync(path.join(tmpdir(), "duckai-state-test-"))
process.env.DUCKAI_STATE_DIR = dir

const state = await import("../src/state.mjs")
const { claimToday, readRecord, checkinFile, journalFile, utcDay, __testables } = state

// 子进程要用绝对 URL 才能 import 到真实源码（不重抄任何实现）
const STATE_SRC = new URL("../src/state.mjs", import.meta.url).href
const FILE = checkinFile()
const JOURNAL = journalFile()

const leftoverTmp = () => readdirSync(dir).filter((f) => f.endsWith(".tmp"))
const corruptFiles = () => readdirSync(dir).filter((f) => f.includes(".corrupt-"))
const journalLines = () =>
  existsSync(JOURNAL)
    ? readFileSync(JOURNAL, "utf8")
        .split("\n")
        .filter((l) => l.trim()).length
    : 0
// 两处都要清：投影（FILE）与追加日志（JOURNAL）是同一本账的两个部分。
const resetLedger = () => {
  rmSync(FILE, { force: true })
  rmSync(JOURNAL, { force: true })
  for (const corrupt of corruptFiles()) rmSync(path.join(dir, corrupt), { force: true })
}
const mergedKeys = () => Object.keys(__testables.load() ?? {}).sort()

test.after(() => rmSync(dir, { recursive: true, force: true }))

test("P0-4 账本路径落在临时目录里（不写宿主配置目录）", () => {
  assert.equal(FILE, path.join(dir, "duckai-checkin.json"))
  assert.equal(path.dirname(FILE), dir)
  assert.equal(JOURNAL, `${FILE}.journal`, "追加日志就在账本旁边")
})

test("P0-4 原子写：投影是完整 JSON，不残留 tmp；每次签到追加一行日志", () => {
  resetLedger()
  writeFileSync(FILE, "{}", "utf8")
  const now = new Date("2026-12-11T02:00:00Z")
  const first = claimToday("atomic-1", { now })
  assert.equal(first.claimed, true)
  assert.equal(first.streak, 1)
  assert.equal(first.record.day, utcDay(now))

  const parsed = JSON.parse(readFileSync(FILE, "utf8")) // 修前非原子写会留下半截 JSON
  assert.deepEqual(parsed["atomic-1"], first.record)
  assert.deepEqual(leftoverTmp(), [], "写完后不能残留 .tmp")
  assert.equal(journalLines(), 1, "一次签到 = 一行追加")

  const again = claimToday("atomic-1", { now: new Date("2026-12-11T09:00:00Z") })
  assert.equal(again.claimed, false, "同一天不重复签")
  assert.equal(again.streak, 1)
  assert.equal(journalLines(), 1, "重复签到不再追加")

  const next = claimToday("atomic-1", { now: new Date("2026-12-12T01:00:00Z") })
  assert.equal(next.claimed, true)
  assert.equal(next.streak, 2, "连续两天 streak 累加")
  assert.equal(journalLines(), 2)
})

test("P0-4 撕裂 JSON 不被静默当成空账本：坏文件改名保留为 .corrupt-*", () => {
  resetLedger()
  writeFileSync(FILE, JSON.stringify({ "keep-1": { day: "2026-12-10", streak: 7, at: "2026-12-10T01:00:00.000Z" } }, null, 2), "utf8")
  const torn = readFileSync(FILE, "utf8").slice(0, 60) // 半截 JSON
  assert.throws(() => JSON.parse(torn), "前提：这段确实是坏 JSON")
  writeFileSync(FILE, torn, "utf8")

  const result = claimToday("keep-1", { now: new Date("2026-12-11T02:00:00Z") })
  assert.equal(result.claimed, true)

  const corrupt = corruptFiles()
  assert.equal(corrupt.length, 1, "坏文件必须被改名保留，不能无声丢掉（修前直接静默当空账本）")
  assert.equal(readFileSync(path.join(dir, corrupt[0]), "utf8"), torn, "保留的副本就是那半截原文，可人工抢救")

  const after = readRecord("keep-1")
  assert.equal(after.day, "2026-12-11")
  // 半截 JSON 本身无法恢复旧 streak（原文已不完整），但副本留下了，且新账本从此是完整可解析的
  assert.equal(after.streak, 1)
  assert.deepEqual(leftoverTmp(), [])
})

test("P0-4 空文件不算损坏：不产生 .corrupt-* 副本", () => {
  resetLedger()
  writeFileSync(FILE, "", "utf8")
  const result = claimToday("empty-file", { now: new Date("2026-12-11T02:00:00Z") })
  assert.equal(result.claimed, true)
  assert.deepEqual(corruptFiles(), [], "空账本是合法状态，不该被当成坏文件")
  assert.equal(readRecord("empty-file").streak, 1)
})

test("P0-4 消费语义：投影里别人写的记录不能被覆盖（save 前重读 merge）", () => {
  // 这条锁定 merge 语义：外部进程写进来的记录不能被本次写入覆盖掉。
  const now = new Date("2026-12-11T02:00:00Z")
  resetLedger()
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

test("P0-4 投影被别人整份覆盖/删除，日志里的键依然读得到（第十四轮丢键回归）", () => {
  resetLedger()
  const now = new Date("2026-12-11T02:00:00Z")
  claimToday("j-1", { now })
  claimToday("j-2", { now })
  // 模拟并发写者用陈旧快照覆盖投影，甚至把投影删掉
  writeFileSync(FILE, JSON.stringify({ "j-1": { day: "2026-12-11", streak: 1, at: "2026-12-11T00:00:00.000Z" } }), "utf8")
  assert.deepEqual(mergedKeys(), ["j-1", "j-2"], "投影缺的键由日志补齐")
  rmSync(FILE, { force: true })
  assert.deepEqual(mergedKeys(), ["j-1", "j-2"], "投影没了也不丢键")
  assert.equal(readRecord("j-2").day, "2026-12-11")
})

test("P0-4 日志坏行只丢那一行：半行/垃圾行不影响其它键", () => {
  resetLedger()
  const now = new Date("2026-12-11T02:00:00Z")
  claimToday("b-1", { now })
  writeFileSync(JOURNAL, `${readFileSync(JOURNAL, "utf8")}{"id":"b-2","rec`, "utf8") // 进程写到一半被杀
  claimToday("b-3", { now })
  assert.deepEqual(mergedKeys(), ["b-1", "b-3"], "坏行被跳过，后面的行照旧生效")
})

test("P0-4 别的进程已签今天 → claimed:false，且不改写它的 streak", () => {
  resetLedger()
  const now = new Date("2026-12-11T05:00:00Z")
  writeFileSync(FILE, JSON.stringify({ "race-1": { day: utcDay(now), streak: 9, at: "2026-12-11T00:10:00.000Z" } }, null, 2), "utf8")
  const result = claimToday("race-1", { now })
  assert.equal(result.claimed, false)
  assert.equal(result.streak, 9)
  assert.equal(readRecord("race-1").streak, 9, "不能把别人的 streak 改小")
})

test("P0-4 readRecord：缺文件返回 null，写过的记录能读回", () => {
  resetLedger()
  assert.equal(readRecord("nobody"), null)
  const now = new Date("2026-12-11T06:00:00Z")
  const result = claimToday("read-1", { now })
  assert.deepEqual(readRecord("read-1"), result.record)
  assert.equal(readRecord("read-2"), null)
})

test("P0-4 崩溃残留的 .lock 不再能卡住签到（锁机制已删除，append-only 不需要互斥）", () => {
  resetLedger()
  writeFileSync(`${FILE}.lock`, "999999", "utf8")
  const result = claimToday("stale-lock", { now: new Date("2026-12-11T07:00:00Z") })
  assert.equal(result.claimed, true, "残留锁文件不该影响签到")
  assert.equal(result.streak, 1)
  assert.equal(readRecord("stale-lock").day, "2026-12-11")
  rmSync(`${FILE}.lock`, { force: true })
})

// 跨进程并发：12 个进程 × 8 个不同 key = 96 键/轮，连跑 3 轮。
// 修前（读-改-写整份 JSON + best-effort 锁）实测 188/192、282/288、375/384、466/480 ——
// 键会永久消失，收敛补写也补不回来。append-only 日志下每次签到只是追加一行，不可能被覆盖。
test("P0-4 12 进程 × 8 键 × 3 轮并发 → 一个都不丢", { timeout: 180_000 }, async () => {
  resetLedger()
  const now = new Date("2026-12-11T03:00:00Z")

  const runChild = (tag) =>
    new Promise((resolve, reject) => {
      const code = [
        `const { claimToday } = await import(${JSON.stringify(STATE_SRC)})`,
        `const now = new Date(${now.getTime()})`,
        `const bad = []`,
        `for (let i = 0; i < 8; i++) {`,
        `  const r = claimToday(${JSON.stringify(tag)} + "-" + i, { now })`,
        `  if (!r.claimed || !r.persisted) bad.push(i + ":" + JSON.stringify(r))`,
        `}`,
        `if (bad.length) { console.error(bad.join(" | ")); process.exit(3) }`,
      ].join("\n")
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        env: { ...process.env, DUCKAI_STATE_DIR: dir },
        stdio: ["ignore", "ignore", "pipe"],
      })
      let err = ""
      child.stderr?.on("data", (b) => (err += b))
      child.on("error", reject)
      child.on("exit", (status) => (status === 0 ? resolve(status) : reject(new Error(`子进程退出码 ${status}: ${err.slice(0, 300)}`))))
    })

  for (let round = 1; round <= 3; round++) {
    await Promise.all(Array.from({ length: 12 }, (_, i) => runChild(`r${round}p${i}`)))
    const merged = __testables.load() ?? {}
    assert.equal(Object.keys(merged).length, round * 96, `第 ${round} 轮后应有 ${round * 96} 个键`)
    for (let p = 0; p < 12; p++) {
      for (let i = 0; i < 8; i++) {
        const key = `r${round}p${p}-${i}`
        assert.ok(merged[key], `第 ${round} 轮丢了键 ${key}`)
      }
    }
  }
  assert.deepEqual(leftoverTmp(), [], "并发写完不能残留 .tmp")
})
