// 第二十四轮回归：审计清单「全修」批次 A1–A5 + B6–B7。
// A1 MINIMUM_GAP_MS 1500→300（实测上游容忍 ≤1.25s，短请求每轮省最多 1200ms）
// A2 WORKER_IDLE_REAP_MS 5min→30min（冷启动罚时 300–400ms，常驻 ~30MB 可忽略）
// A3 chat 路径「只有图像帧、零正文」→ 422 指路 /images/generations（修前误报 502 风控/换代理）
// A4 双层 JSON 信封 message 剥壳（修前 422 文案带原始 {"message":"… 前缀）
// A5 openChatStream 连续失败兜底 throw 补 signIn 透传（跨路径口径一致）
// B6 transport 每出口 2-worker 池 + 宿主 maxConcurrency=2（修前「并发 2」实为排队）
// B7 挑战 lease 看门狗：漏 release 的持有者最多堵 leaseWatchdogMs，不再永久堵死 FIFO
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { MINIMUM_GAP_MS } from "../src/context.mjs"
import { readFrame, collectFrames, streamToOpenAI, imageOnlyError } from "../src/relay.mjs"
import { denestMessage, parseUpstreamBody } from "../src/errors.mjs"
import * as transport from "../src/cffi-transport.mjs"
import { closeTransport } from "../src/cffi-transport.mjs"
import { ChallengeManager } from "../src/challenge.mjs"

async function* sse(events) {
  for (const e of events) yield `data: ${e}\n\n`
}
const IMG_FRAME = '{"role":"generated-image","result":"QUJD","format":"png","id":"i1"}'
const IMG_COMPONENT = '{"role":"ui-component","name":"generate-image","data":{"b64Image":"QUJD"}}'

// ---------- A1 / A2：策略常量 ----------

test("A1：MINIMUM_GAP_MS=300（修前 1500；实测 gap≈1.25s 连发 3 次全 200）", () => {
  assert.equal(MINIMUM_GAP_MS, 300)
})

test("A2：worker 空闲回收 30min（修前 5min，间歇使用每 5 分钟重付 300–400ms 冷启动）", async () => {
  const src = await readFile(new URL("../src/cffi-transport.mjs", import.meta.url), "utf8")
  assert.match(src, /WORKER_IDLE_REAP_MS = 30 \* 60_000/)
  assert.doesNotMatch(src, /WORKER_IDLE_REAP_MS = 5 \* 60_000/)
})

// ---------- A3：只有图像帧 → 422 指路生图端点 ----------

test("A3：imageOnlyError 是 422 + kept + 指路 /images/generations（不误导风控/换代理）", () => {
  const err = imageOnlyError()
  assert.equal(err.status, 422)
  assert.equal(err.signIn, "kept")
  assert.match(err.message, /\/images\/generations/)
  assert.match(err.message, /gpt-image-2-5/)
  assert.doesNotMatch(err.message, /风控|换.*代理/)
})

test("A3：collectFrames 仅图像帧 + DONE → 抛 422（修前 empty → 502 空回答/风控文案）", async () => {
  await assert.rejects(
    () => collectFrames(sse([IMG_COMPONENT, IMG_FRAME, "[DONE]"])),
    (err) => {
      assert.equal(err.status, 422, `实收 ${err.status}`)
      assert.equal(err.signIn, "kept")
      assert.match(err.message, /\/images\/generations/)
      return true
    },
  )
})

test("A3：streamToOpenAI 仅图像帧 → 错误帧 422（与非流式同源）", async () => {
  const stream = streamToOpenAI({ source: sse([IMG_FRAME, "[DONE]"]), model: "gpt-6-luna" })
  const text = await new Response(stream).text()
  assert.match(text, /"status":422/)
  assert.match(text, /images\\\/generations|images\/generations/)
  assert.doesNotMatch(text, /换个代理线路/)
})

test("A3：图像帧 + 正文 → 正文照常交付（图像不压过真答案，回归）", async () => {
  const out = await collectFrames(sse([IMG_FRAME, '{"role":"assistant","message":"画好了。"}', "[DONE]"]))
  assert.equal(out.content, "画好了。")
  assert.equal(out.empty, false)
})

test("A3：真无正文且无图像/组件 → 仍 empty:true（原空回答语义不变，回归）", async () => {
  const out = await collectFrames(sse(["[DONE]"]))
  assert.equal(out.empty, true)
})

test("A3：readFrame 图像判定不受影响（回归）", () => {
  assert.equal(readFrame(IMG_FRAME).kind, "image")
  assert.equal(readFrame(IMG_COMPONENT).kind, "image")
})

// ---------- A4：双层信封剥壳 ----------

test("A4：denestMessage 剥双层/三层 JSON 信封", () => {
  const inner = "Duck.ai 需要位置权限才能回答这类问题。"
  assert.equal(denestMessage(JSON.stringify({ message: inner })), inner)
  assert.equal(denestMessage(JSON.stringify({ message: JSON.stringify({ message: inner }) })), inner)
  assert.equal(denestMessage(JSON.stringify({ detail: inner })), inner)
})

test("A4：普通文本与无 message 键的 JSON 原样保留（不吃合法正文）", () => {
  assert.equal(denestMessage("正常回答"), "正常回答")
  assert.equal(denestMessage('{"foo":1}'), '{"foo":1}')
  assert.equal(denestMessage("{不是合法JSON"), "{不是合法JSON")
  assert.equal(denestMessage(""), "")
})

test("A4：parseUpstreamBody 对双层信封给出干净 message（修前带 {\"message\": 前缀）", () => {
  const inner = "需要位置权限"
  const body = JSON.stringify({ status: 422, message: JSON.stringify({ message: inner }) })
  const parsed = parseUpstreamBody(body)
  assert.equal(parsed.message, inner)
  assert.equal(parsed.status, 422)
})

// ---------- A5：兜底 throw 的 signIn 透传 ----------

test("A5：openChatStream 连续失败兜底 throw 带 signIn（源码不变式）", async () => {
  const src = await readFile(new URL("../src/upstream.mjs", import.meta.url), "utf8")
  const at = src.indexOf("上游连续拒绝请求")
  assert.ok(at > 0, "兜底 throw 必须存在")
  const block = src.slice(at, at + 600)
  assert.match(block, /signIn: lastFailure\?\.signIn \?\? ""/, "兜底必须透传 signIn，与单次失败重抛同口径")
})

// ---------- B6：worker 池真并行 ----------

test("B6：POOL_SIZE=2 且宿主 maxConcurrency=2 对齐（单改一边=排队）", async () => {
  assert.equal(transport.__testables.POOL_SIZE, 2)
  const src = await readFile(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(src, /maxConcurrency: 2/)
})

test("B6：pickWorker 空闲优先；全忙且池未满 → 新建；满 → 排队最短；closed 剔除", () => {
  const { pickWorker, Worker } = transport.__testables
  const pool = []
  const w1 = pickWorker(pool, ["fake"], "p")
  assert.ok(w1 instanceof Worker)
  assert.equal(pool.length, 1)
  // 空闲复用
  assert.equal(pickWorker(pool, ["fake"], "p"), w1)
  // w1 忙 → 新建 w2
  w1.busy = true
  const w2 = pickWorker(pool, ["fake"], "p")
  assert.notEqual(w2, w1)
  assert.equal(pool.length, 2)
  // 全忙且满 → 排队最短的
  w2.busy = true
  w1.queue = [{}]
  w2.queue = []
  assert.equal(pickWorker(pool, ["fake"], "p"), w2)
  // closed 剔除后重建
  w1.closed = true
  w2.closed = true
  const w3 = pickWorker(pool, ["fake"], "p")
  assert.equal(pool.length, 1)
  assert.equal(pool[0], w3)
  for (const w of [w1, w2, w3]) {
    try { w.close() } catch { /* ignore */ }
  }
})

test("B6：closeTransport 关闭所有池内 worker 并清空（dispose 语义不变）", () => {
  const { Worker, pools } = transport.__testables
  const a = new Worker(["fake"], "pa")
  const b = new Worker(["fake"], "pb")
  const c = new Worker(["fake"], "pb")
  pools.set("pa", [a])
  pools.set("pb", [b, c])
  closeTransport()
  assert.equal(a.closed, true)
  assert.equal(b.closed, true)
  assert.equal(c.closed, true)
  assert.equal(pools.size, 0)
})

// ---------- B7：挑战 lease 看门狗 ----------

test("B7：漏 release 的 lease 在看门狗超时后强制放行，下一个 acquire 不再永久挂起", async () => {
  const mgr = new ChallengeManager({ leaseWatchdogMs: 60 })
  mgr._ensureSolvedLocked = async () => "header-x"
  const lease1 = await mgr.acquire()
  assert.equal(lease1.header, "header-x")
  // 刻意不 release（模拟调用方 bug）：修前第二个 acquire 永久挂起。
  const deadline = Date.now() + 2_000
  const lease2 = await mgr.acquire()
  assert.ok(Date.now() < deadline, "看门狗必须在 2s 内放行")
  assert.equal(mgr._stats.leaseWatchdogFires, 1)
  assert.equal(mgr._stats.lastError, "lease-watchdog")
  assert.equal(mgr._pending, null, "滚动链已断，缓冲挑战必须丢弃")
  lease2.release()
  // 迟到的 release 必须是幂等 no-op（不许二次放行弄乱 FIFO）
  lease1.release()
  const lease3 = await mgr.acquire()
  lease3.release()
  assert.equal(mgr._stats.leaseWatchdogFires, 1, "正常 release 后看门狗不得再触发")
})

test("B7：正常 release 清除看门狗；默认 240s > CHAT_TIMEOUT_MS(180s) 不误杀长流", async () => {
  const mgr = new ChallengeManager({ leaseWatchdogMs: 40 })
  mgr._ensureSolvedLocked = async () => "h"
  const lease = await mgr.acquire()
  lease.release()
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(mgr._stats.leaseWatchdogFires, 0)
  assert.equal(new ChallengeManager().leaseWatchdogMs, 240_000)
})
