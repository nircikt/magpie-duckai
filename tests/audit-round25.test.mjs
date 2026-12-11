// 第二十五轮回归：B7 看门狗加固 —— 强制回收 lease 后，迟到 commit 必须 no-op，
// 不许把已丢弃旧链的滚动挑战写进 _pending 污染新持有者。正常 commit（release 前）不受影响。
import assert from "node:assert/strict"
import test from "node:test"
import { ChallengeManager } from "../src/challenge.mjs"

const rolling = (v) => new Headers({ "x-vqd-hash-1": v })

test("正常 commit（release 前）照常存储滚动挑战（回归）", async () => {
  const mgr = new ChallengeManager({ leaseWatchdogMs: 5_000 })
  mgr._ensureSolvedLocked = async () => "h"
  const lease = await mgr.acquire()
  lease.commit(rolling("chain-A"))
  assert.equal(mgr._pending, "chain-A")
  lease.release()
})

test("看门狗强制回收后，迟到 commit 是 no-op（不污染新持有者的挑战链）", async () => {
  const mgr = new ChallengeManager({ leaseWatchdogMs: 40 })
  mgr._ensureSolvedLocked = async () => "h"
  const lease1 = await mgr.acquire() // 刻意不 release（模拟调用方 bug）
  const lease2 = await mgr.acquire() // 看门狗放行后拿到新 lease
  assert.equal(mgr._stats.leaseWatchdogFires, 1)
  assert.equal(mgr._pending, null, "看门狗已丢弃缓冲挑战")
  const before = mgr._stats.rollingChallenges
  lease1.commit(rolling("stale-from-dead-request")) // 迟到 commit
  assert.equal(mgr._pending, null, "迟到 commit 不得写入 _pending")
  assert.equal(mgr._stats.rollingChallenges, before, "迟到 commit 不得计数")
  // 新持有者的正常 commit 仍然有效
  lease2.commit(rolling("chain-fresh"))
  assert.equal(mgr._pending, "chain-fresh")
  lease2.release()
  lease1.release() // 幂等 no-op
})
