import assert from "node:assert/strict"
import test from "node:test"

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
})

test("模型声明五模态布尔与能力（不静默失效）", () => {
  const model = staticTable()["gpt-6-luna"]
  assert.deepEqual(model.capabilities.input, { text: true, image: false, audio: false, video: false, pdf: false })
  assert.equal(model.capabilities.output.text, true)
  assert.equal(model.toolcall, false)
  assert.equal(model.tool_call, false)
  assert.equal(model.attachment, false)
  assert.deepEqual(model.modalities.input, ["text"])
  assert.ok(model.api.id === "gpt-6-luna")
  assert.ok(model.variants.low.reasoningEffort === "low")
  assert.ok(model.limit.context >= 20000)
})

test("订阅档位映射到付费模型", () => {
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
  assert.equal(pro["gpt-6.1-terra"].free, undefined)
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
