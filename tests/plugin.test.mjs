import assert from "node:assert/strict"
import test from "node:test"

const { DuckAiPlugin } = await import("../index.mjs")

const anon = { type: "oauth", access: "anonymous", refresh: "", expires: 0, accountId: "匿名 测试", uid: "anon-test" }

async function pluginOf() {
  const plugin = await DuckAiPlugin({}, {})
  return plugin
}

test("config 返回供应商配置", async () => {
  const plugin = await pluginOf()
  const cfg = {}
  const provider = await plugin.config(cfg)
  assert.equal(provider.name, "Duck.ai")
  assert.equal(provider.website, "https://duck.ai")
  assert.ok(provider.models["gpt-6-luna"])
  assert.equal(cfg.provider.duckai, provider)
})

test("登录方式有匿名与订阅两条", async () => {
  const plugin = await pluginOf()
  const labels = plugin.auth.methods.map((method) => method.label)
  assert.equal(labels.length, 2)
  assert.match(labels[0], /免登录/)
  assert.match(labels[1], /订阅/)
  const anonMethod = plugin.auth.methods[0]
  const challenge = await anonMethod.authorize()
  const result = await challenge.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, "anonymous")
  assert.equal(result.access, undefined)
  assert.equal(result.expires, 0)
})

test("旧账号 access 形状仍可读（key 优先兼容）", async () => {
  const { accessOf, isAnonymous, statusOfAuth } = await import("../src/auth.mjs")
  assert.equal(accessOf({ access: "anonymous" }), "anonymous")
  assert.equal(accessOf({ key: "k", access: "old" }), "k")
  assert.equal(accessOf({ key: "", access: "valid-old" }), "valid-old")
  assert.equal(isAnonymous({ access: "anonymous" }), true)
  assert.equal(statusOfAuth({ key: "anonymous" }).anonymous, true)
})

test("订阅登录拒绝无效 token", async () => {
  const plugin = await pluginOf()
  const method = plugin.auth.methods[1]
  const result = await method.authorize({ accessToken: "not-a-jwt" })
  assert.equal(result.type, "failed")
})

test("loader 提供 /models", async () => {
  const plugin = await pluginOf()
  const loader = await plugin.auth.loader(async () => anon)
  const response = await loader.fetch("https://duck.ai/v1/models")
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.ok(body.data.some((model) => model.id === "gpt-6-luna"))
  assert.ok(body.data.every((model) => model.owned_by === "duckai"))
})

test("未知模型 404、空消息 400、未知端点 501", async () => {
  const plugin = await pluginOf()
  const loader = await plugin.auth.loader(async () => anon)

  const notFound = await loader.fetch("https://duck.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "duckai/nope", messages: [{ role: "user", content: "x" }] }),
  })
  assert.equal(notFound.status, 404)

  const empty = await loader.fetch("https://duck.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "duckai/gpt-6-luna", messages: [] }),
  })
  assert.equal(empty.status, 400)

  const unsupported = await loader.fetch("https://duck.ai/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(unsupported.status, 501)

  const badJson = await loader.fetch("https://duck.ai/v1/chat/completions", { method: "POST", body: "{" })
  assert.equal(badJson.status, 400)
})

test("生图请求参数校验", async () => {
  const plugin = await pluginOf()
  const loader = await plugin.auth.loader(async () => anon)
  const missing = await loader.fetch("https://duck.ai/v1/images/generations", { method: "POST", body: "{}" })
  assert.equal(missing.status, 400)
  const many = await loader.fetch("https://duck.ai/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ prompt: "duck", n: 3 }),
  })
  assert.equal(many.status, 400)
  const sized = await loader.fetch("https://duck.ai/v1/images/generations", {
    method: "POST",
    body: JSON.stringify({ prompt: "duck", size: "1024x1024" }),
  })
  assert.equal(sized.status, 400)
  assert.match((await sized.json()).error.message, /不接受尺寸/)
})

test("空文本消息不返回 200 占位回答", async () => {
  const plugin = await pluginOf()
  const loader = await plugin.auth.loader(async () => anon)
  const empty = await loader.fetch("https://duck.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "" }] }),
  })
  assert.equal(empty.status, 400)
})

test("卡片操作返回对应地址", async () => {
  const plugin = await pluginOf()
  assert.deepEqual(await plugin.auth.action(null, null, { id: "open-duckai" }), { url: "https://duck.ai/chat" })
  assert.deepEqual(await plugin.auth.action(null, null, { id: "open-plans" }), { url: "https://duckduckgo.com/pro" })
  assert.equal((await plugin.auth.action(null, null, { id: "other" })).message, "未知操作")
})
