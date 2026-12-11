// 第二十三轮自检 · BUG #272：本地依赖缺失（python / curl_cffi）被归成 503 upstream_unavailable，
// 宿主网关按「上游临时故障」指数退避重试（实测 again=1000→2000→4000→8000→16000，白烧 ~31s），
// 而这是确定性本地配置错误，且负缓存 30s 内重试必失败 —— 必须 fail-fast。
// 判据：本地依赖缺失 → 502 + retryHint:"client-rejected"（网关只对 503 退避，502 全天 21 次无 again）。
import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import * as transport from "../src/cffi-transport.mjs"
import { errorResponseOf, retryAfterOf } from "../src/errors.mjs"

const BAD_PYTHON = "C:/definitely/not/python.exe"

test("ensureProc：解释器起不来 → 502 client-rejected（不是可重试的 503）", () => {
  const worker = new transport.__testables.Worker([BAD_PYTHON], "r23-ensure")
  try {
    assert.throws(
      () => worker.ensureProc(),
      (error) => {
        assert.match(error.message, /无法启动 curl_cffi 传输进程/)
        assert.match(error.message, /pip install curl_cffi/)
        assert.equal(error.status, 502, `本地依赖缺失必须 fail-fast，实收 ${error.status}`)
        assert.equal(error.retryHint, "client-rejected", `必须显式标记不可重试，实收 ${error.retryHint}`)
        return true
      },
    )
  } finally {
    try { worker.close() } catch { /* ignore */ }
  }
})

test("request：解释器不可执行 → 502 client-rejected，且报错文案仍然清晰", async () => {
  const worker = new transport.__testables.Worker([BAD_PYTHON], "r23-request")
  try {
    await worker.request({ url: "https://example.com/", method: "GET", timeoutMs: 2_000 })
    assert.fail("不该成功")
  } catch (error) {
    const message = String(error?.message ?? error)
    assert.match(message, /无法启动 curl_cffi 传输进程|找不到可用的 python/, `实收：${message}`)
    assert.doesNotMatch(message, /EPIPE|Cannot read properties of null/, `实收：${message}`)
    assert.equal(error.status, 502, `实收 ${error.status}`)
    assert.equal(error.retryHint, "client-rejected", `实收 ${error.retryHint}`)
  } finally {
    try { worker.close() } catch { /* ignore */ }
  }
})

test("依赖缺失的错误响应不带 Retry-After（不给客户端重试的依据）", async () => {
  const worker = new transport.__testables.Worker([BAD_PYTHON], "r23-response")
  let captured
  try {
    await worker.request({ url: "https://example.com/", method: "GET", timeoutMs: 2_000 })
    assert.fail("不该成功")
  } catch (error) {
    captured = error
  } finally {
    try { worker.close() } catch { /* ignore */ }
  }
  assert.ok(captured, "必须拿到错误")
  const response = errorResponseOf(captured)
  assert.equal(response.status, 502, `网关按状态码决定是否退避：503 会重试，502 不会。实收 ${response.status}`)
  assert.equal(response.headers.get("retry-after"), null)
  assert.equal(retryAfterOf(captured), 0)
  const body = await response.json()
  assert.match(body.error.message, /pip install curl_cffi/)
  assert.equal(body.error.status, 502)
})

test("源码不变式：依赖缺失的两个抛出点都不再用 upstreamUnavailable", async () => {
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../src/cffi-transport.mjs", import.meta.url), "utf8")
  // ensureProc 的 spawn 失败分支
  const spawnBlock = src.slice(src.indexOf("无法启动 curl_cffi 传输进程"), src.indexOf("无法启动 curl_cffi 传输进程") + 700)
  assert.match(spawnBlock, /status:\s*502/, "spawn 失败必须 502")
  assert.match(spawnBlock, /retryHint:\s*"client-rejected"/, "spawn 失败必须标记 client-rejected")
  assert.doesNotMatch(spawnBlock, /CODES\.upstreamUnavailable/, "不得再归类为上游不可用")
  // resolvePython 失败的裸 Error 分支：必须带 status/retryHint，否则 errorResponseOf 回落 503
  const resolveBlock = src.slice(src.indexOf("找不到可用的 python 解释器"), src.indexOf("找不到可用的 python 解释器") + 700)
  assert.match(resolveBlock, /status:\s*502/, "解释器缺失必须 502")
  assert.match(resolveBlock, /retryHint:\s*"client-rejected"/, "解释器缺失必须标记 client-rejected")
})
