import assert from "node:assert/strict"
import test from "node:test"

import {
  adoptCatalogue,
  allModelIds,
  clampEffort,
  definitionFor,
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

test("静态表只给出匿名模型", () => {
  const table = staticTable()
  assert.equal(Object.keys(table).length, 6)
  assert.ok(table["gpt-6-luna"].free)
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
  assert.deepEqual(Object.keys(anon), ["gpt-6-luna"])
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
  assert.equal(Object.keys(modelTable({ paidIds: [] })).length, 6)
})
