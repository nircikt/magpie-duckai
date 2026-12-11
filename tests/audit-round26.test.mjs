// 第二十六轮回归：并发声明三处对齐（package.json magpie.maxConcurrency ↔ index.mjs
// auth.maxConcurrency ↔ cffi-transport POOL_SIZE）。B6 改运行时与池为 2 时漏改 package
// 元数据（仍 1）；宿主采运行时值（活体真并行已证），但元数据漂移会误导工具/未来宿主。
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("并发三处对齐且等于 2（B6 真并行）", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  const index = await readFile(new URL("../index.mjs", import.meta.url), "utf8")
  const transport = await readFile(new URL("../src/cffi-transport.mjs", import.meta.url), "utf8")
  const auth = Number(/maxConcurrency:\s*(\d+)/.exec(index)?.[1])
  const pool = Number(/POOL_SIZE\s*=\s*(\d+)/.exec(transport)?.[1])
  assert.equal(pkg.magpie.maxConcurrency, 2, "package.json magpie.maxConcurrency 须为 2")
  assert.equal(auth, 2, "index.mjs auth.maxConcurrency 须为 2")
  assert.equal(pool, 2, "cffi-transport POOL_SIZE 须为 2")
  assert.equal(pkg.magpie.maxConcurrency, auth)
  assert.equal(auth, pool)
})
