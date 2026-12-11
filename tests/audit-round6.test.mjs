// 第六轮全面自检的回归测试：relay 看门狗 / 帧分类 / 取消分类 / usage 尾帧 / errors 统一出口。
// 全部离线（不打上游），用最小 idleMs 让看门狗测得动。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  cancelErrorOf,
  collectFrames,
  completionOf,
  frames,
  readFrame,
  streamToOpenAI,
  withIdleWatchdog,
} from "../src/relay.mjs"
import {
  ApiError,
  CODES,
  asApiError,
  envelopeOf,
  errorResponseOf,
  retryAfterOf,
  unwrapEnvelope,
} from "../src/errors.mjs"

const { DuckAiPlugin } = await import("../index.mjs")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const json = (value) => `data: ${JSON.stringify(value)}\n\n`
const sse = (...chunks) =>
  (async function* () {
    for (const chunk of chunks) yield chunk
  })()
// 每帧之间真的 await 一次：让 setTimeout(0) 有机会赢过 next()，
// 否则「帧立即可得」的微任务永远先落定，看门狗的基准 bug 测不出来。
const slowSse = (gapMs, ...chunks) =>
  (async function* () {
    for (const chunk of chunks) {
      await sleep(gapMs)
      yield chunk
    }
  })()
const drain = async (stream) => {
  // streamToOpenAI 产出 Uint8Array（ReadableStream 会编码），直接 += 得到的是 "100,97,116,97..."
  const decoder = new TextDecoder()
  let out = ""
  for await (const chunk of stream) out += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
  return out + decoder.decode()
}

test("带值的控制标记不续期空闲看门狗（C7：[CHAT_TITLE:x] 早先被当真实帧）", async () => {
  const source = (async function* () {
    for (;;) {
      yield "[CHAT_TITLE:一个标题]\n"
      yield "[FIXED_COST_WINDOW_USAGE:0.42]\n"
      yield "[SUMMARY_REFRESH_HINT:soon]\n"
      await sleep(8)
    }
  })()
  await assert.rejects(
    () => collectFrames(source, { idleMs: 60 }),
    (error) => error instanceof ApiError && error.status === 504 && /空闲超时/.test(error.message),
  )
})

test("消费方背压不再误杀：基准重置后长停顿只归因给消费方", async () => {
  // 修前实测：背压 150ms + 帧需 8ms + idleMs 60 → 收完第 1 帧就抛 504，剩余回答全丢。
  const source = slowSse(8, json({ role: "assistant", message: "第一段" }), json({ role: "assistant", message: "第二段" }), "[DONE]\n")
  const seen = []
  for await (const frame of withIdleWatchdog(frames(source), { idleMs: 60 })) {
    seen.push(frame)
    await sleep(150)
  }
  assert.equal(seen.length, 3, `应收满 3 帧，实际 ${seen.length}`)
  const collected = await collectFrames(
    slowSse(8, json({ role: "assistant", message: "甲" }), json({ role: "assistant", message: "乙" }), "[DONE]\n"),
    { idleMs: 60 },
  )
  assert.equal(collected.content, "甲乙")
})

test("取消按 499 / 超时按 504 分类，源抛错时也不退化", async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const stuck = (async function* () {
    await gate
    yield "不会到这"
  })()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(
    () => collectFrames(stuck, { signal: controller.signal, onCancel: release, idleMs: 5_000 }),
    (error) => error.status === 499 && error.code === CODES.invalidRequest,
  )

  let release2
  const gate2 = new Promise((resolve) => {
    release2 = resolve
  })
  const stuck2 = (async function* () {
    await gate2
    yield "不会到这"
  })()
  await assert.rejects(
    () => collectFrames(stuck2, { signal: AbortSignal.timeout(30), onCancel: release2, idleMs: 5_000 }),
    (error) => error.status === 504 && error.code === CODES.upstreamTimeout,
  )

  // 修前：用户取消与传输层 kill(new Error("worker killed")) 竞态 → 502 internal_error。
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    () =>
      collectFrames(
        (async function* () {
          throw new Error("worker killed")
        })(),
        { signal: aborted.signal, idleMs: 5_000 },
      ),
    (error) => error.status === 499,
  )
  assert.equal(cancelErrorOf(aborted.signal).status, 499)
  // AbortSignal.timeout(1) 刚建出来还没触发，reason 仍是 undefined；等它真烧完再判。
  const fired = AbortSignal.timeout(1)
  await sleep(20)
  assert.equal(fired.reason?.name, "TimeoutError")
  assert.equal(cancelErrorOf(fired).status, 504)
})

test("嵌套 / 数组 / 裸 status 错误帧都被分类成 error（早先泄漏成 200 正文或被 ignored）", () => {
  const cases = [
    ['{"error":{"type":"ERR_USER_LIMIT","status":429,"message":"当日额度用尽"}}', 429],
    ['{"data":{"type":"ERR_RATE_LIMIT","status":429,"message":"慢一点"}}', 429],
    ['{"type":"error","message":"boom"}', 502],
    ['{"status":429,"message":"limit"}', 429],
    ['{"error":{"message":"只有内层文案"}}', 502],
    ['[{"action":"error","status":429,"message":"数组信封"}]', 429],
    ['[[{"action":"error","status":418,"message":"数组套数组"}]]', 418],
  ]
  for (const [raw, status] of cases) {
    const read = readFrame(raw)
    assert.equal(read.kind, "error", `${raw} 应判成 error，实际 ${read.kind}`)
    const error = asApiError(read.payload)
    assert.ok(error.status >= 400, `${raw} 应带 >=400 状态，实际 ${error.status}`)
    if (status !== 502) assert.equal(Number(read.payload.status), status, `${raw} 的 status 应提到顶层`)
  }
  // 生图进度帧的 data.message 不能被误判成错误（否则正常生图会被打断）
  assert.equal(readFrame('{"role":"ui-component","name":"generate-image","data":{"message":"生成中","status":"success"}}').kind, "image")
  assert.equal(readFrame('{"role":"assistant","message":"正常正文"}').kind, "text")
})

test("正文里的真实换行不被删掉（JSON 修复候选择优，不再一律删换行）", () => {
  const raw = '{"role":"assistant","message":"line1\nline2"}'
  const read = readFrame(raw)
  assert.equal(read.kind, "text")
  assert.equal(read.text, "line1\nline2", `修前实测 content="line1line2"（换行被删）`)
  // 键名被切断的老夹具仍然要能解出正文（现有 relay.test.mjs 的多行 data 用例）
  const broken = '{"role":"assistant",\n"me\nssage":"多行"}'
  assert.equal(readFrame(broken).text, "多行")
})

test("[LIMIT_CONVERSATION] 上报截断：finish_reason=length（早先恒 stop）", async () => {
  const read = readFrame("回答被截断[LIMIT_CONVERSATION:reached]")
  assert.equal(read.kind, "text")
  assert.equal(read.text, "回答被截断")
  assert.equal(read.limitReached, true)
  const collected = await collectFrames(
    sse(json({ role: "assistant", message: "半句话" }), "[LIMIT_CONVERSATION:reached]\n", "[DONE]\n"),
    { idleMs: 5_000 },
  )
  assert.equal(collected.content, "半句话")
  assert.equal(collected.finishReason, "length")
  const done = completionOf({ id: "x", model: "m", created: 0, content: collected.content, promptChars: 4, finishReason: collected.finishReason })
  assert.equal(done.choices[0].finish_reason, "length")
  const normal = await collectFrames(sse(json({ role: "assistant", message: "完整" }), "[DONE]\n"), { idleMs: 5_000 })
  assert.equal(normal.finishReason, "stop")
})

test("尾标记连续出现时全剥且终止（[PING] [DONE] / [DONE]\\n[PING]）", () => {
  const a = readFrame("你好[PING] [DONE]")
  assert.equal(a.text, "你好", `修前实测正文里残留字面 "[PING]"`)
  assert.equal(a.terminal, true)
  const b = readFrame("你好[DONE]\n[PING]")
  assert.equal(b.text, "你好")
  assert.equal(b.terminal, true, `修前实测 [DONE] 不在最尾时 terminal 丢失`)
  // 模型讲 SSE 协议时正文里的字面标记不能被吃掉（只剥帧尾）
  // 只剥「帧尾」标记：标记出现在句中时属于模型正文（讲 SSE 协议），一个字都不能吃。
  // 句尾的 [DONE] 仍然会被剥 —— duck.ai 就是把控制标记追加在帧尾的，那是设计而非缺陷。
  const c = readFrame('{"role":"assistant","message":"控制标记是 [PING] 和 [DONE]，不是协议帧"}')
  assert.equal(c.text, "控制标记是 [PING] 和 [DONE]，不是协议帧")
})

test("流式默认补 usage 尾帧（include_usage 缺省即开）", async () => {
  const withUsage = await drain(
    streamToOpenAI({ source: sse(json({ role: "assistant", message: "你好世界" }), "[DONE]\n"), model: "m", promptChars: 12 }),
  )
  assert.match(withUsage, /"usage"/, "缺省应发 usage 尾帧")
  assert.match(withUsage, /"prompt_tokens":\s*[1-9]/, "prompt_tokens 不能是 0（used 宁缺勿零）")
  assert.match(withUsage, /data: \[DONE\]/)
  const without = await drain(
    streamToOpenAI({
      source: sse(json({ role: "assistant", message: "你好世界" }), "[DONE]\n"),
      model: "m",
      promptChars: 12,
      includeUsage: false,
    }),
  )
  assert.doesNotMatch(without, /"usage"/, "显式 false 的严格客户端不应收到 usage 帧")
})

test("errors 统一出口：429 带 Retry-After、signIn 头不再只有一处", async () => {
  assert.equal(retryAfterOf(new ApiError("慢一点", { status: 429, retryHint: "rate-limited" })), 60)
  const exhausted = retryAfterOf(new ApiError("额度用尽", { status: 429, retryHint: "exhausted" }))
  assert.ok(exhausted >= 1 && exhausted <= 86_400, `到下一个 UTC 午夜的秒数应落在 (0, 86400]，实际 ${exhausted}`)
  assert.equal(retryAfterOf(new ApiError("别的", { status: 502 })), 0)

  const limited = errorResponseOf(new ApiError("慢一点", { status: 429, code: CODES.rateLimited, retryHint: "rate-limited" }))
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("retry-after"), "60")
  const expired = errorResponseOf(new ApiError("登录已失效", { status: 401, code: CODES.signInRequired, signIn: "expired" }))
  assert.equal(expired.headers.get("x-magpie-sign-in"), "expired")
  const kept = errorResponseOf(new ApiError("上游在抖", { status: 503, signIn: "kept" }), { status: 502, code: CODES.upstreamError })
  assert.equal(kept.status, 503, "已分类的状态优先于调用方给的兜底")
  assert.equal(kept.headers.get("x-magpie-sign-in"), "kept")
  // 普通对象上的 signIn 也要活着穿过 asApiError
  assert.equal(asApiError({ status: 403, code: CODES.signInRequired, message: "x", signIn: "expired" }).signIn, "expired")

  assert.deepEqual(unwrapEnvelope([[{ type: "ERR_X", status: 429 }]]), { type: "ERR_X", status: 429 })
  assert.equal(unwrapEnvelope(["不是 JSON"]), null)
  assert.equal(envelopeOf({ error: { type: "ERR_X", message: "m" } }).type, "ERR_X")
})

test("/images/generations 校验 model：未知模型 404，不再对任意 model 照单全收", async () => {
  const plugin = await DuckAiPlugin({}, {})
  const loader = await plugin.auth.loader(async () => undefined)
  const post = (body) =>
    loader.fetch(new Request("http://local/v1/images/generations", { method: "POST", body: JSON.stringify(body) }))

  const unknown = await post({ prompt: "一只猫", model: "no-such-model" })
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).error.code, CODES.modelNotFound)

  const chatModel = await post({ prompt: "一只猫", model: "duckai/gpt-6-luna" })
  assert.equal(chatModel.status, 404, "chat 模型 id 不能当生图模型静默接受")

  // 省略 model 仍然放行（走到上游之前就只剩校验通过这一条路）
  const bare = await post({ prompt: "" })
  assert.equal(bare.status, 400, "空 prompt 应在校验阶段就 400")
})

// ---- 批次 C：指纹三方一致（UA / curl_cffi impersonate / 挑战求解器兜底 UA）----
test("指纹一致：UA 大版本 == curl_cffi impersonate 大版本，且求解器兜底 UA 同源", async () => {
  const { UA, IMPERSONATE } = await import("../src/context.mjs")
  const { DEFAULT_USER_AGENT } = await import("../src/challenge.mjs")
  const uaMajor = Number(/Chrome\/(\d+)\./.exec(UA)[1])
  assert.match(IMPERSONATE, /^chrome\d+$/)
  // 修前：context.UA=Chrome/141、cffi-transport 默认 impersonate="chrome136"、
  // challenge.DEFAULT_USER_AGENT=Chrome/156 —— 三方各不相同。UA 是应用层自述，
  // impersonate 决定 TLS/JA3 + HTTP2 指纹，版本对不上就是风控最容易抓的特征；
  // 求解器兜底 UA 若漂移，忘记传 userAgent 的调用方会拿 A 版 UA 求解、B 版 UA 发请求 → 挑战必败。
  assert.equal(Number(IMPERSONATE.replace("chrome", "")), uaMajor, "impersonate 与 UA 大版本必须一致")
  assert.equal(DEFAULT_USER_AGENT, UA, "挑战求解器兜底 UA 必须与请求头同源")
  // 本机 curl_cffi 0.17.0 只提供 136/142/145/146/150/151/152（没有 141）
  assert.ok(
    [136, 142, 145, 146, 150, 151, 152].includes(uaMajor),
    `chrome${uaMajor} 不在本机 curl_cffi 0.17.0 的 impersonate 支持列表里`,
  )
})

test("bin/transport.py 的 impersonate 默认值与 IMPERSONATE 同源", async () => {
  const { IMPERSONATE } = await import("../src/context.mjs")
  const src = readFileSync(new URL("../bin/transport.py", import.meta.url), "utf8")
  assert.ok(
    src.includes(`req.get("impersonate", "${IMPERSONATE}")`),
    "python 侧默认指纹与 context.IMPERSONATE 漂移了（node 侧改了、python 侧没改）",
  )
  // cookie jar 每次请求前清空：同一 (impersonate, proxy) 线路上会跑不同账号，
  // 不清就会把上一个账号的 Set-Cookie 带给下一个账号（串号）。
  assert.ok(src.includes("session.cookies.clear()"), "缺少每请求前的 cookie jar 清理")
  // 连接超时与读超时必须分开给：只给标量时代理端口不通要干等满 180 秒。
  assert.match(src, /timeout=\(min\(15, timeout\), timeout\)/, "缺少 (连接超时, 读超时) 元组")
})