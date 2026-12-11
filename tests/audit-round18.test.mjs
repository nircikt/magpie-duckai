// 第十八轮回归：
// A. 上游交互式组件（location-permission-prompt 等）不再被当图像静默丢弃 → 误报「空回答/换代理」
//    修前实测：「今天天气如何」「我附近有什么好吃的餐厅」2/2 → 502 空回答（IP 风控文案）；
//    上游真实回 location-permission-prompt 组件 + [DONE] 无正文；「北京今天天气如何」→ 正常正文。
// B. GET /v1/models/{id}（OpenAI models.retrieve）修前 → 501 not_implemented，补齐为 200/404。
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { readFrame, collectFrames, streamToOpenAI, uiComponentError } from "../src/relay.mjs"
import { DuckAiPlugin } from "../index.mjs"

// 把若干 SSE 事件包成异步源（collectFrames / streamToOpenAI 的入参形态）。
async function* sse(events) {
  for (const e of events) yield `data: ${e}\n\n`
}
const LOC_PLACEMENT = '{"action":"success","role":"ui-component","state":"placement","name":"location-permission-prompt","id":"x"}'
const LOC_DATA = '{"action":"success","role":"ui-component","state":"data","name":"location-permission-prompt","id":"x","data":{"status":"prompt_displayed"}}'

test("readFrame：location-permission-prompt 组件 → kind:ui 带组件名（修前误判 kind:image 被 chat 路径丢弃）", () => {
  const r = readFrame(LOC_DATA)
  assert.equal(r.kind, "ui")
  assert.equal(r.name, "location-permission-prompt")
})

test("readFrame：generate-image 组件仍归图像（生图路径不受影响）", () => {
  const r = readFrame('{"role":"ui-component","name":"generate-image","data":{"b64Image":"AAAA"}}')
  assert.equal(r.kind, "image")
})

test("readFrame：generated-image / partial-image 角色仍归图像（回归）", () => {
  assert.equal(readFrame('{"role":"generated-image","result":"AAAA"}').kind, "image")
  assert.equal(readFrame('{"role":"partial-image","result":"AAAA"}').kind, "image")
})

test("collectFrames：仅位置组件 + DONE 无正文 → 抛 422 可操作错误（修前退化成 502 空回答/换代理）", async () => {
  await assert.rejects(
    () => collectFrames(sse([LOC_PLACEMENT, LOC_DATA, "[DONE]"])),
    (err) => {
      assert.equal(err.status, 422, "确定性结果须用 4xx，避免网关当 5xx 反复重试")
      assert.equal(err.code, "upstream_error")
      assert.equal(err.signIn, "kept", "账号正常，不该标记账号失效")
      assert.match(err.message, /location-permission-prompt/)
      assert.match(err.message, /写明地点|城市/, "必须给出可操作指引（写明地点），而非「换代理」")
      assert.doesNotMatch(err.message, /换.*代理|风控/, "不能再误导成 IP 风控/换代理")
      return true
    },
  )
})

test("collectFrames：有正文时位置组件被忽略，正文照常返回（组件不压过真答案）", async () => {
  const out = await collectFrames(sse([LOC_PLACEMENT, '{"role":"assistant","message":"北京今天晴。"}', "[DONE]"]))
  assert.equal(out.content, "北京今天晴。")
  assert.equal(out.empty, false)
})

test("collectFrames：真无正文且无组件 → 仍 empty:true（原空回答语义不变）", async () => {
  const out = await collectFrames(sse(["[DONE]"]))
  assert.equal(out.empty, true)
  assert.equal(out.content, "")
})

test("streamToOpenAI：仅位置组件的流 → 错误帧带 422 与可操作文案（与非流式同源）", async () => {
  const stream = streamToOpenAI({ source: sse([LOC_PLACEMENT, LOC_DATA, "[DONE]"]), model: "gpt-6-luna" })
  const text = await new Response(stream).text()
  assert.match(text, /location-permission-prompt/)
  assert.match(text, /422/)
  assert.match(text, /写明地点|城市/)
  assert.match(text, /data: \[DONE\]/)
})

test("uiComponentError：未知组件 → 文案点名组件、422、不误导换代理", () => {
  const err = uiComponentError(["some-interactive-widget"])
  assert.equal(err.status, 422)
  assert.match(err.message, /some-interactive-widget/)
  assert.doesNotMatch(err.message, /换.*代理|风控/)
})

const anon = { type: "oauth", access: "anonymous", refresh: "", expires: 0, accountId: "匿名", uid: "anon" }
const loaderOf = async () => {
  const plugin = await DuckAiPlugin({}, {})
  const loader = await plugin.auth.loader(async () => anon)
  return { plugin, loader }
}

test("GET /v1/models/{id}：已知模型（裸 id）→ 200 model 对象（修前 501 not_implemented）", async () => {
  const { plugin, loader } = await loaderOf()
  try {
    const res = await loader.fetch("https://duck.ai/v1/models/gpt-6-luna", { headers: {} })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, "model")
    assert.equal(body.id, "gpt-6-luna")
    assert.equal(body.owned_by, "duckai")
  } finally {
    await plugin.dispose()
  }
})

test("GET /v1/models/{id}：带 duckai/ 前缀也能解（与 definitionFor 同归一化）", async () => {
  const { plugin, loader } = await loaderOf()
  try {
    const res = await loader.fetch("https://duck.ai/v1/models/duckai/gpt-6-luna", { headers: {} })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).id, "gpt-6-luna")
  } finally {
    await plugin.dispose()
  }
})

test("GET /v1/models/{id}：未知模型 → 404 model_not_found（而非 501）", async () => {
  const { plugin, loader } = await loaderOf()
  try {
    const res = await loader.fetch("https://duck.ai/v1/models/duckai/no-such", { headers: {} })
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error.code, "model_not_found")
  } finally {
    await plugin.dispose()
  }
})

test("GET /v1/models：列表仍 200（回归，不被单模型路由误伤）", async () => {
  const { plugin, loader } = await loaderOf()
  try {
    const res = await loader.fetch("https://duck.ai/v1/models", { headers: {} })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, "list")
    assert.ok(Array.isArray(body.data) && body.data.length >= 6)
  } finally {
    await plugin.dispose()
  }
})

test("源码契约：readFrame 有 kind:ui 分支；index.mjs 补齐 models.retrieve", async () => {
  const relay = await readFile(new URL("../src/relay.mjs", import.meta.url), "utf8")
  assert.match(relay, /kind:\s*"ui"/)
  assert.match(relay, /export function uiComponentError/)
  const index = await readFile(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(index, /models\.retrieve/)
  assert.match(index, /const bare = rawId\.replace/)
})
