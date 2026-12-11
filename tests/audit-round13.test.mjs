// 第十三轮自检回归（1.1.13）：解释器探测的「负结果」以前完全不缓存。
// candidates() 在 Windows 上最多二十来个位置，每个都要 spawn 一次 python -c "import curl_cffi"；
// 命中的结果永久记住，没命中的只存成 { argv: null } 而短路条件看的是 resolved?.argv，
// 于是每一次请求都重头把所有候选再试一遍（实测每个 ENOENT ~1ms、装错版本 import 失败 ~150ms）。
import assert from "node:assert/strict"
import test from "node:test"

import { __testables, cffiFetch } from "../src/cffi-transport.mjs"

const probe = __testables.pythonProbe
const { resolvePython } = __testables

function withProbe(impl, ttl, body) {
  return async () => {
    probe.reset()
    probe.setImpl(impl)
    if (ttl !== undefined) probe.setMissTtl(ttl)
    try {
      await body()
    } finally {
      probe.reset()
    }
  }
}

test("探不到解释器时：第一次全量探测，负缓存窗口内不再 spawn 任何候选", withProbe(async () => false, undefined, async () => {
  assert.equal(await resolvePython(), null)
  const first = probe.state().calls
  assert.ok(first > 1, `候选应被逐个试过（实际 ${first} 次）`)
  assert.ok(probe.state().missUntil > Date.now() - 1_000, "失败必须落负缓存截止时间")

  for (let i = 0; i < 5; i++) assert.equal(await resolvePython(), null)
  assert.equal(probe.state().calls, first, "负缓存窗口内不许再探测解释器")
}))

test("负缓存到期后重新探测（用户中途装好 python 能自愈）", async () => {
  probe.reset()
  let armed = false
  probe.setImpl(async () => armed)
  probe.setMissTtl(30)
  try {
    assert.equal(await resolvePython(), null)
    const first = probe.state().calls
    armed = true // 模拟「用户刚装好 python + curl_cffi」
    await new Promise((r) => setTimeout(r, 60))
    const argv = await resolvePython()
    assert.ok(argv, "负缓存过期后应重新探测并命中")
    assert.ok(probe.state().calls > first, "过期后必须再探")
    assert.equal(probe.state().missUntil, 0, "命中后清掉负缓存")

    const settled = probe.state().calls
    for (let i = 0; i < 3; i++) assert.deepEqual(await resolvePython(), argv)
    assert.equal(probe.state().calls, settled, "命中结果永久缓存，不再探测")
  } finally {
    probe.reset()
  }
})

test("并发调用只探测一轮（resolving 去重不被负缓存破坏）", withProbe(async () => false, undefined, async () => {
  const results = await Promise.all([resolvePython(), resolvePython(), resolvePython()])
  assert.deepEqual(results, [null, null, null])
  const calls = probe.state().calls
  const again = await Promise.all([resolvePython(), resolvePython()])
  assert.deepEqual(again, [null, null])
  assert.equal(probe.state().calls, calls)
}))

test("生产失效入口清零负缓存：ENOENT 之后下一个请求立刻可以重探", async () => {
  probe.reset()
  probe.setImpl(async () => true)
  const saved = process.env.DUCKAI_PYTHON
  process.env.DUCKAI_PYTHON = "C:/definitely/not/python.exe"
  try {
    // 先正常探测命中（避开负缓存），再让真实 spawn 撞 ENOENT
    assert.ok(await resolvePython())
    await assert.rejects(() => cffiFetch({ url: "https://duck.ai/duckchat/v1/chat" }))
    assert.equal(probe.state().resolved, null, "ENOENT 后必须丢掉已缓存的解释器")
    assert.equal(probe.state().missUntil, 0, "ENOENT 后不许被负缓存挡住")
  } finally {
    if (saved === undefined) delete process.env.DUCKAI_PYTHON
    else process.env.DUCKAI_PYTHON = saved
    probe.reset()
  }
})
