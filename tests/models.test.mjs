import assert from "node:assert/strict"
import test from "node:test"

import { CHARS_PER_TOKEN, CONTEXT_BUDGET_CHARS, CONTEXT_TOKENS, OUTPUT_TOKENS } from "../src/context.mjs"
import {
  adoptCatalogue,
  allModelIds,
  catalogueFallback,
  catalogueStale,
  clampEffort,
  definitionFor,
  markCatalogueFailure,
  modelTable,
  paidIdsFor,
  resetCatalogue,
  staticTable,
} from "../src/models.mjs"
import { statusOfAuth } from "../src/auth.mjs"

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const makeJwt = (payload, signature = "sig") => `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(payload)}.${signature}`

const CATALOGUE = {
  models: [
    { id: "gpt-6-luna", name: "GPT-6 Luna", accessTier: ["free", "plus"], supportedReasoningEffort: ["none", "low"], supportsImageUpload: true, supportedTools: ["WebSearch"] },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", accessTier: ["plus", "pro"], supportedReasoningEffort: ["none", "low", "medium"], supportsImageUpload: true, supportedTools: ["WebSearch"] },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", accessTier: ["pro"], supportedReasoningEffort: ["medium"], supportsImageUpload: false, supportedTools: [] },
  ],
}

test("静态表给出匿名模型 + 生图模型", () => {
  const table = staticTable()
  assert.equal(Object.keys(table).length, 7)
  assert.ok(table["gpt-6-luna"].free)
  assert.ok(table["gpt-image-2-5"])
  assert.equal(table["gpt-image-2-5"].capabilities.output.image, true)
  assert.equal(table["gpt-image-2-5"].capabilities.output.text, false)
  assert.equal(table["gpt-image-2-5"].toolcall, false, "生图模型不参与工具桥")
  assert.equal(table["gpt-image-2-5"].tool_call, false)
})

test("模型声明五模态布尔与能力（不静默失效）", () => {
  const model = staticTable()["gpt-6-luna"]
  assert.deepEqual(model.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.equal(model.capabilities.output.text, true)
  assert.equal(model.toolcall, true)
  assert.equal(model.tool_call, true)
  assert.equal(model.attachment, false)
  assert.deepEqual(model.modalities.input, ["text"])
  assert.ok(model.api.id === "gpt-6-luna")
  assert.ok(model.variants.low.reasoningEffort === "low")
  // limit.context 必须是「实测字符/token 比」推出的等值，而不是一个下界。早先写
  // assert.ok(model.limit.context >= 20000)，把 CHARS_PER_TOKEN=3 这个印象值锁死了：
  // 第四轮网关实测 19008 字符 → prompt_tokens=4750（4.002 字符/token），第五轮四个独立数据点
  // 全部对齐 ceil(chars/4)（59→15、314→79、255→64、19000→4750），而 src/relay.mjs 的
  // estimateUsage 一直用 ÷4。改成 4 后随 CONTEXT_BUDGET_CHARS=80000 得 20000（上游 100% 硬顶）。
  assert.equal(CHARS_PER_TOKEN, 4, "字符/token 比是实测值，改动前请先复测网关 prompt_tokens")
  assert.equal(model.limit.context, CONTEXT_TOKENS)
  assert.equal(model.limit.context, Math.floor(CONTEXT_BUDGET_CHARS / CHARS_PER_TOKEN))
  assert.equal(model.limit.context, 20000)
  assert.equal(model.limit.output, OUTPUT_TOKENS)
})

test("订阅档位映射到付费模型", () => {
  resetCatalogue() // 目录为空时只看静态表；paidIdsFor 现在还会并入 live 目录（P1-8）
  assert.deepEqual(paidIdsFor(["plus"]).sort(), ["claude-sonnet-5-5", "gpt-6.1-terra"])
  assert.equal(paidIdsFor(["pro"]).length, 4)
  assert.deepEqual(paidIdsFor([]), [])
})

test("live 目录过滤掉没有权限的付费模型", () => {
  resetCatalogue()
  assert.equal(adoptCatalogue(CATALOGUE), true)
  const anon = modelTable({ paidIds: [] })
  assert.deepEqual(Object.keys(anon).sort(), ["gpt-6-luna", "gpt-image-2-5"])
  const pro = modelTable({ paidIds: paidIdsFor(["pro"]) })
  assert.ok(pro["gpt-6.2-sol"])
  assert.equal(pro["gpt-6.1-terra"].free, false, "付费档必须显式 free:false（1.1.7 起；修前是 undefined，宿主的布尔判断落到默认路）")
})

test("模型解析剥掉供应商前缀", () => {
  resetCatalogue()
  adoptCatalogue(CATALOGUE)
  assert.equal(definitionFor("duckai/gpt-6-luna", { paidIds: [] })?.id, "gpt-6-luna")
  assert.equal(definitionFor("gpt-6.2-sol", { paidIds: [] }), null)
  assert.equal(definitionFor("gpt-6.2-sol", { paidIds: ["gpt-6.2-sol"] })?.id, "gpt-6.2-sol")
  assert.ok(allModelIds({ paidIds: [] }).includes("gpt-6-luna"))
})

test("reasoning 档位夹到模型支持的集合", () => {
  const def = { efforts: ["none", "low"] }
  assert.equal(clampEffort(def, "high"), "none")
  assert.equal(clampEffort(def, "low"), "low")
  assert.equal(clampEffort({ efforts: [] }, "high"), "")
})

test("目录为空时回退静态表", () => {
  resetCatalogue()
  assert.equal(adoptCatalogue({ models: [] }), false)
  assert.equal(Object.keys(modelTable({ paidIds: [] })).length, 7)
})

test("上游显式空 efforts 不被静态兜底复活", () => {
  resetCatalogue()
  assert.equal(
    adoptCatalogue({
      models: [
        {
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          accessTier: ["free"],
          supportedReasoningEffort: [],
          supportsImageUpload: false,
          supportedTools: [],
        },
      ],
    }),
    true,
  )
  const model = modelTable({ paidIds: [] })["gpt-6-luna"]
  assert.equal(model.reasoning, false)
  assert.equal(model.variants, undefined)
})

test("目录失败 30s 内不重试，30s 后 stale；仍标记兜底", () => {
  resetCatalogue()
  markCatalogueFailure(1_000)
  assert.equal(catalogueStale(1_000 + 29_999), false)
  assert.equal(catalogueStale(1_000 + 30_000), true)
  assert.equal(catalogueFallback(1_000 + 1), true)
  resetCatalogue()
})

// 同一条退避规则在已有过期目录」分支也必须生效：早先 catalogueStale 里 `if (catalogue)`
// 直接 return，catalogueFailureAt 从不被读 → 上游目录挂掉后每次 provider.models() 都重打
// /models 并满 6.5s deadline（BUG #152-9 复发）。上面那条用例先 resetCatalogue()，只覆盖了
// 「从未成功过」的分支，所以修前一直是绿的（假绿）。
test("目录已过期时失败退避同样生效（回归：#152-9 在 stale 分支复发）", () => {
  resetCatalogue()
  const adopted = adoptCatalogue(
    {
      models: [
        {
          id: "backoff-1",
          name: "B",
          accessTier: ["free"],
          supportedReasoningEffort: ["none"],
          supportsImageUpload: false,
          supportedTools: [],
        },
      ],
    },
    { now: 1_000 },
  )
  assert.equal(adopted, true)
  assert.equal(catalogueStale(1_000), false, "目录新鲜时不该 stale")
  const expired = 1_000 + 600_001
  assert.equal(catalogueStale(expired), true, "目录过期后应刷新")
  markCatalogueFailure(expired)
  assert.equal(catalogueStale(expired + 1), false, "刷新失败后 30s 内不得重试（修前这里恒 true）")
  assert.equal(catalogueStale(expired + 29_999), false)
  assert.equal(catalogueStale(expired + 30_000), true, "30s 后才允许再试")
  assert.equal(catalogueFallback(expired + 1), true, "退避期间用静态兜底")
  resetCatalogue()
})

// ===== P1-7：目录里同 id 出现两次 → modelTable（后者胜）与 definitionFor（前者胜）不一致 =====
const DUP_CATALOGUE = {
  models: [
    { id: "dup-model", name: "OLD", accessTier: ["free"], supportedReasoningEffort: ["none"], supportsImageUpload: false, supportedTools: [] },
    {
      id: "dup-model",
      name: "NEW",
      accessTier: ["plus", "pro"],
      supportedReasoningEffort: ["none", "low", "medium"],
      supportsImageUpload: true,
      supportedTools: ["WebSearch"],
    },
    { id: "gpt-6-luna", name: "GPT-6 Luna", accessTier: ["free"], supportedReasoningEffort: ["none"], supportsImageUpload: false, supportedTools: [] },
  ],
}

test("P1-7 重复 id 合并去重：free 取并集、能力字段不丢、两处拿到同一条（第十一轮把「后写覆盖」改成逐字段合并）", () => {
  resetCatalogue()
  assert.equal(adoptCatalogue(DUP_CATALOGUE), true)
  const paidIds = paidIdsFor(["pro"])
  // 两条 accessTier 并集含 free → 该模型对匿名开放，不再进付费可见集合（付费用户照样能用）
  assert.equal(paidIds.includes("dup-model"), false, "含 free 的模型不应出现在付费集合")
  assert.equal(new Set(paidIds).size, paidIds.length, "paid 集合不应有重复 id")

  const table = modelTable({ paidIds })
  const def = definitionFor("dup-model", { paidIds })
  assert.equal(Object.keys(table).filter((id) => id === "dup-model").length, 1, "模型表里该 id 只出现一次")
  // 修前：modelTable 给 NEW、definitionFor 给 OLD → 列表里有、对话 404
  assert.equal(def?.name, "NEW", "名字仍按后写那条")
  assert.equal(table["dup-model"].name, "NEW")
  assert.deepEqual(def?.efforts, ["none", "low", "medium"])
  assert.deepEqual(Object.keys(table["dup-model"].variants ?? {}), ["none", "low", "medium"], "两处 efforts 必须一致")
  assert.equal(table["dup-model"].free, true, "先写那条的 free 不能被后写的 plus/pro 抹掉")
  // 后写那条带 supportedTools:["WebSearch"]，前一条没有 —— 合并后能力必须保留
  assert.equal(def?.webSearch, true)
  assert.match(table["dup-model"].tag, /联网/, "联网标签不能因为条目顺序消失")

  // 匿名（无付费权益）也能拿到：可见性不再取决于目录里条目的先后顺序
  assert.ok(definitionFor("dup-model", { paidIds: [] }), "免费档模型必须对匿名可见")
  assert.ok(modelTable({ paidIds: [] })["dup-model"], "匿名模型表里必须有它")
  resetCatalogue()
})

// ===== P1-8：上游新增付费模型（不在静态 PAID_MODELS 里）此前对付费用户完全不可见 =====
const NEW_PAID_CATALOGUE = {
  models: [
    { id: "gpt-6-luna", name: "GPT-6 Luna", accessTier: ["free"], supportedReasoningEffort: ["none", "low"], supportsImageUpload: true, supportedTools: ["WebSearch"] },
    { id: "brand-new-pro", name: "Brand New Pro", accessTier: ["pro"], supportedReasoningEffort: ["none", "high"], supportsImageUpload: true, supportedTools: ["WebSearch"] },
    { id: "brand-new-plus", name: "Brand New Plus", accessTier: ["plus", "pro"], supportedReasoningEffort: ["none"], supportsImageUpload: false, supportedTools: [] },
  ],
}

test("P1-8 live 目录里的新付费模型并入 paid 集合，静态表仍是兜底", () => {
  resetCatalogue()
  adoptCatalogue(NEW_PAID_CATALOGUE)
  const proIds = paidIdsFor(["pro"])
  assert.ok(proIds.includes("brand-new-pro"), "pro 权益要能看到上游新增的 pro 模型")
  assert.ok(proIds.includes("brand-new-plus"))
  for (const id of ["gpt-6.1-terra", "claude-sonnet-5-5", "gpt-6.2-sol", "claude-opus-5-5"]) {
    assert.ok(proIds.includes(id), `静态兜底 ${id} 不能丢`)
  }

  const plusIds = paidIdsFor(["plus"])
  assert.ok(plusIds.includes("brand-new-plus"), "plus 权益要能看到 accessTier 含 plus 的新模型")
  assert.ok(!plusIds.includes("brand-new-pro"), "plus 不该拿到 pro 专属新模型")
  assert.deepEqual(paidIdsFor([]), [], "匿名没有付费集合")

  // pro：modelTable 与 definitionFor 都拿得到
  const proTable = modelTable({ paidIds: proIds })
  assert.ok(proTable["brand-new-pro"], "pro 的模型表里应有新模型")
  assert.equal(proTable["brand-new-pro"].free, false, "live 目录里的付费模型也要显式 free:false")
  assert.deepEqual(Object.keys(proTable["brand-new-pro"].variants ?? {}), ["none", "high"])
  assert.equal(definitionFor("brand-new-pro", { paidIds: proIds })?.id, "brand-new-pro")
  assert.equal(definitionFor("duckai/brand-new-pro", { paidIds: proIds })?.id, "brand-new-pro", "带 provider 前缀也要能解析")

  // plus：拿得到 plus 档新模型，拿不到 pro 专属
  assert.equal(definitionFor("brand-new-plus", { paidIds: plusIds })?.id, "brand-new-plus")
  assert.equal(definitionFor("brand-new-pro", { paidIds: plusIds }), null)

  // 匿名：两处都拿不到
  assert.equal(definitionFor("brand-new-pro", { paidIds: [] }), null)
  assert.equal(modelTable({ paidIds: [] })["brand-new-pro"], undefined)
  assert.deepEqual(Object.keys(modelTable({ paidIds: [] })).sort(), ["gpt-6-luna", "gpt-image-2-5"])
  resetCatalogue()
})

test("P1-8 端到端：pro JWT 账号经 statusOfAuth 就能选到新付费模型，匿名账号不能", () => {
  resetCatalogue()
  adoptCatalogue(NEW_PAID_CATALOGUE)
  const proToken = makeJwt({
    email: "pro@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    entitlements: [{ product: "duck.ai", name: "pro" }],
  })
  const info = statusOfAuth({ key: proToken, uid: "duckai-sub-pro@example.com" })
  assert.equal(info.anonymous, false)
  assert.equal(info.plan, "pro")
  assert.ok(info.paidIds.includes("brand-new-pro"), "pro 账号的 paidIds 应含上游新模型")
  assert.equal(definitionFor("brand-new-pro", { paidIds: info.paidIds })?.id, "brand-new-pro")
  assert.ok(modelTable({ paidIds: info.paidIds })["brand-new-pro"])

  const anon = statusOfAuth({ key: "anonymous" })
  assert.equal(anon.anonymous, true)
  assert.deepEqual(anon.paidIds, [])
  assert.equal(definitionFor("brand-new-pro", { paidIds: anon.paidIds }), null)
  assert.equal(modelTable({ paidIds: anon.paidIds })["brand-new-pro"], undefined)
  resetCatalogue()
})

// ===== 声明层核对：宿主工具通过插件的文本动作桥执行 =====
test("声明层：live 目录构造出的模型显式支持桥接工具调用", () => {
  resetCatalogue()
  adoptCatalogue({
    models: [{ id: "gpt-6-luna", name: "GPT-6 Luna", accessTier: ["free"], supportedReasoningEffort: ["none"], supportsImageUpload: false, supportedTools: [] }],
  })
  const live = modelTable({ paidIds: [] })["gpt-6-luna"]
  assert.equal(live.tool_call, true, "config 静态表字段 tool_call 必须声明桥接能力")
  assert.equal(live.toolcall, true, "provider.models 字段 toolcall 必须声明桥接能力")
  assert.equal(live.capabilities.toolcall, true)
  assert.equal(live.attachment, false)
  assert.deepEqual(live.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })

  // index.mjs 的 config() 用的就是 staticTable()，同样两个字段都要在
  const cfg = staticTable()["gpt-6-luna"]
  assert.equal(cfg.tool_call, true)
  assert.equal(cfg.toolcall, true)
  assert.equal(Object.keys(cfg).includes("tool_call"), true)
  resetCatalogue()
})

// ===== 第十五轮：思考档按账号权益裁剪（reasoningEffortAccess）=====
// 上游真实字段（实测 /duckchat/v1/models）：gpt-5.4-mini 的 medium 只给 pro/internal，
// none/low 含 free。修前插件忽略这张表，免费/匿名账号在 GUI 里能选 medium，
// 请求发上去必然 400（实测 2/2，且 400 文案写的是「多为出口 IP 被风控」）。
const ACCESS_CATALOGUE = {
  models: [
    {
      id: "gpt-5.4-mini",
      name: "GPT-5.4 mini",
      accessTier: ["free", "plus", "pro"],
      supportedReasoningEffort: ["none", "low", "medium"],
      reasoningEffortAccess: [
        { id: "none", accessTier: ["free", "plus", "pro", "internal"], entityHasAccess: true },
        { id: "low", accessTier: ["free", "plus", "pro", "internal"], entityHasAccess: true },
        { id: "medium", accessTier: ["pro", "internal"], entityHasAccess: false },
      ],
      supportsImageUpload: true,
      supportedTools: ["WebSearch"],
    },
  ],
}

test("思考档裁剪：匿名账号看不到需要 pro 的 medium 档", () => {
  resetCatalogue()
  adoptCatalogue(ACCESS_CATALOGUE)
  const anon = definitionFor("gpt-5.4-mini", { paidIds: [], entitlements: [] })
  assert.deepEqual(anon.efforts, ["none", "low"], "匿名账号只应拿到 free 名单含的档位")
  assert.deepEqual(Object.keys(modelTable({ paidIds: [], entitlements: [] })["gpt-5.4-mini"].variants), ["none", "low"])
  resetCatalogue()
})

test("思考档裁剪：pro 账号拿回 medium，plus 账号仍拿不到（名单里没有 plus）", () => {
  resetCatalogue()
  adoptCatalogue(ACCESS_CATALOGUE)
  const pro = definitionFor("gpt-5.4-mini", { paidIds: ["gpt-5.4-mini"], entitlements: ["pro"] })
  const plus = definitionFor("gpt-5.4-mini", { paidIds: ["gpt-5.4-mini"], entitlements: ["plus"] })
  assert.deepEqual(pro.efforts, ["none", "low", "medium"])
  assert.deepEqual(plus.efforts, ["none", "low"], "medium 的 accessTier 是 pro/internal，plus 不含")
  assert.deepEqual(Object.keys(modelTable({ paidIds: ["gpt-5.4-mini"], entitlements: ["pro"] })["gpt-5.4-mini"].variants), [
    "none",
    "low",
    "medium",
  ])
  resetCatalogue()
})

test("思考档裁剪：clampEffort 把无权档位回落成默认档（不再把 medium 送上游）", () => {
  resetCatalogue()
  adoptCatalogue(ACCESS_CATALOGUE)
  const anon = definitionFor("gpt-5.4-mini", { paidIds: [], entitlements: [] })
  assert.equal(clampEffort(anon, "medium"), "none", "修前这里原样返回 medium → 上游 400")
  assert.equal(clampEffort(anon, "low"), "low")
  const pro = definitionFor("gpt-5.4-mini", { paidIds: ["gpt-5.4-mini"], entitlements: ["pro"] })
  assert.equal(clampEffort(pro, "medium"), "medium")
  resetCatalogue()
})

test("思考档裁剪：上游没上报 reasoningEffortAccess 时不误伤（fail-open）", () => {
  resetCatalogue()
  adoptCatalogue({ models: [{ id: "gpt-6-luna", accessTier: ["free"], supportedReasoningEffort: ["none", "low", "medium"] }] })
  const def = definitionFor("gpt-6-luna", { paidIds: [], entitlements: [] })
  assert.deepEqual(def.efforts, ["none", "low", "medium"], "没有权益名单就没有依据裁剪")
  resetCatalogue()
})

test("思考档裁剪：同一模型多条目录条目时权益名单取并集", () => {
  resetCatalogue()
  adoptCatalogue({
    models: [
      { id: "dup-effort", accessTier: ["free"], supportedReasoningEffort: ["none", "high"], reasoningEffortAccess: [{ id: "high", accessTier: ["pro"] }] },
      { id: "dup-effort", accessTier: ["pro"], reasoningEffortAccess: [{ id: "high", accessTier: ["internal"] }] },
    ],
  })
  const pro = definitionFor("dup-effort", { paidIds: ["dup-effort"], entitlements: ["pro"] })
  assert.deepEqual(pro.efforts, ["none", "high"], "pro 命中并集里的 pro")
  const anonDef = definitionFor("dup-effort", { paidIds: [], entitlements: [] })
  assert.deepEqual(anonDef.efforts, ["none"], "high 只在 pro/internal 名单里 → 普通账号拿不到；none 没上报限制 → 保留")
  resetCatalogue()
})
