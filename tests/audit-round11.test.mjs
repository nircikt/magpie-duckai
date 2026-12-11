// 第十一轮自检回归（1.1.11）：目录重复条目合并、间隔打点时机、解释器缺失报错、
// n 严格校验、目录 TTL 常量。
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import test from "node:test"

import { CATALOGUE_STALE_MS, CATALOGUE_FAILURE_TTL_MS, MINIMUM_GAP_MS } from "../src/context.mjs"
import { readImageRequest } from "../src/images.mjs"
import * as models from "../src/models.mjs"
import * as upstream from "../src/upstream.mjs"
import * as transport from "../src/cffi-transport.mjs"

const { takeChatGap, markChatSent, gapSnapshot } = upstream.__testables

test("目录重复 id：free 标记与能力字段取并集（修前整条覆盖 → 匿名看不到 / variants 与联网标签消失）", () => {
  models.resetCatalogue()
  const generation = models.catalogueGenerationNow()
  const ok = models.adoptCatalogue(
    {
      models: [
        // 上游按 accessTier 分组返回同一模型是常见形态：先 free 条（带能力），后 plus 条（无能力字段）
        { id: "dup-a", accessTier: ["free"], supportedReasoningEffort: ["low"], supportedTools: ["WebSearch"], name: "Dup A" },
        { id: "dup-a", accessTier: ["plus"], tier: "plus" },
      ],
    },
    { generation },
  )
  assert.equal(ok, true)
  const table = models.modelTable({ paidIds: [] })
  const model = table["dup-a"]
  assert.ok(model, "匿名用户必须仍能看到这条免费模型")
  assert.equal(model.free, true, "free 标记不能被后写的 plus 条目抹掉")
  assert.deepEqual(Object.keys(model.variants ?? {}), ["low"], "efforts 不能被后写条目清空")
  assert.match(model.tag, /联网/, "webSearch 能力必须保留")
  assert.equal(model.name, "Dup A", "名字不能被后写条目覆盖成 id")
  // free 与 plus 同时出现 = 该模型对匿名开放：tier 取 free，不再进付费可见集合（付费用户也能用）
  assert.equal(models.paidIdsFor(["plus"]).includes("dup-a"), false)
})

test("目录重复 id：显式空 efforts 仍然尊重（不能复活静态兜底）", () => {
  models.resetCatalogue()
  const generation = models.catalogueGenerationNow()
  models.adoptCatalogue(
    { models: [{ id: "gpt-6-luna", accessTier: ["free"], supportedReasoningEffort: [] }] },
    { generation },
  )
  const table = models.modelTable({ paidIds: [] })
  assert.equal(table["gpt-6-luna"]?.reasoning, false, "上游显式给空数组 = 没有思考档")
  assert.equal(table["gpt-6-luna"]?.variants, undefined)
})

test("目录 TTL 用常量：600000 边界与失败退避 30s", () => {
  models.resetCatalogue()
  const generation = models.catalogueGenerationNow()
  models.adoptCatalogue({ models: [{ id: "x", accessTier: ["free"] }] }, { now: 0, generation })
  assert.equal(models.catalogueStale(CATALOGUE_STALE_MS - 1), false)
  assert.equal(models.catalogueStale(CATALOGUE_STALE_MS), true)
  assert.equal(models.catalogueFallback(CATALOGUE_STALE_MS - 1), false)
  models.markCatalogueFailure(CATALOGUE_STALE_MS)
  assert.equal(models.catalogueStale(CATALOGUE_STALE_MS + 1), false, "失败后要吃退避")
  assert.equal(models.catalogueStale(CATALOGUE_STALE_MS + CATALOGUE_FAILURE_TTL_MS), true)
})

test("间隔打点：takeChatGap 不再打点，只有 markChatSent 记账（修前 acquire 耗时吞掉最小间隔）", async () => {
  markChatSent()
  const stamped = gapSnapshot()
  await takeChatGap(undefined) // 等满间隔
  assert.equal(gapSnapshot(), stamped, "等待结束 ≠ 已发出：takeChatGap 绝不能更新打点")
  // 打点之后必须重新等满一个间隔（这才是「上一次真实 POST 到下一次」的口径）
  markChatSent()
  const stamp2 = gapSnapshot()
  const t = Date.now()
  await takeChatGap(undefined)
  const waited = Date.now() - t
  assert.ok(waited >= MINIMUM_GAP_MS - 50, `打点后应等满 ${MINIMUM_GAP_MS}ms，实测 ${waited}ms`)
  assert.equal(gapSnapshot(), stamp2, "打点值只能来自 markChatSent，等待期间不得被改写")
})

test("readImageRequest：n 只收整数 number（修前 true/[1]/'1' 都被当 1）", () => {
  for (const bad of [true, [1], "1", 1.5, {}, 0, -1]) {
    assert.throws(
      () => readImageRequest({ prompt: "cat", n: bad }),
      (error) => error.status === 400,
      `n=${JSON.stringify(bad)} 必须 400`,
    )
  }
  assert.equal(readImageRequest({ prompt: "cat", n: 1 }).prompt, "cat")
  assert.equal(readImageRequest({ prompt: "cat" }).prompt, "cat")
})

test("解释器不可执行时给清晰报错（修前是 write EPIPE，且探测缓存不失效）", async () => {
  const worker = new transport.__testables.Worker(["C:/definitely/not/python.exe"], "probe")
  try {
    await worker.request({ url: "https://example.com/", method: "GET", timeoutMs: 2_000 })
    assert.fail("不该成功")
  } catch (error) {
    const message = String(error?.message ?? error)
    assert.match(message, /无法启动 curl_cffi 传输进程|找不到可用的 python/, `实收：${message}`)
    assert.doesNotMatch(message, /EPIPE|Cannot read properties of null/, `实收：${message}`)
    // 第二十三轮（BUG #272）：503 → 502 client-rejected。503 会被宿主网关当上游临时故障
    // 指数退避重试（实测白烧 ~31s），而解释器缺失是确定性本地配置错误，必须 fail-fast。
    assert.equal(error?.status, 502)
    assert.equal(error?.retryHint, "client-rejected")
  } finally {
    try {
      worker.close()
    } catch {
      /* ignore */
    }
  }
})

test("真实 spawn 起不来时 ensureProc 同步抛错（不把 EPIPE 留给调用方）", () => {
  const worker = new transport.__testables.Worker(["C:/definitely/not/python.exe"], "probe2")
  assert.throws(
    () => worker.ensureProc(),
    (error) => error.status === 502 && error.retryHint === "client-rejected" && /无法启动 curl_cffi 传输进程/.test(error.message) && /pip install curl_cffi/.test(error.message),
  )
  // 注入的假进程没有 pid 字段，不能被误判成「起不来」（单元测试全靠它）
  const fakeSpawn = () => {
    const child = spawn(process.execPath, ["-e", "0"], { stdio: ["pipe", "pipe", "pipe"] })
    Object.defineProperty(child, "pid", { value: undefined })
    return child
  }
  const fake = new transport.__testables.Worker(["fake"], "fake", fakeSpawn)
  assert.doesNotThrow(() => fake.ensureProc())
  fake.close()
})
