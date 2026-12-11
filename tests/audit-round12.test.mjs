// 第十二轮自检回归（1.1.12）：upstream.mjs 引用未导入的 CATALOGUE_TIMEOUT_MS →
// listCatalogue 每次调用都抛 ReferenceError，模型目录永远拿不到真货（静默退回静态表）。
// 这一族「用了没导入的全大写常量」以前没有任何守卫，所以第二个用例是一台静态扫描器。
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { listCatalogue } from "../src/upstream.mjs"
import { CATALOGUE_TIMEOUT_MS } from "../src/context.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("listCatalogue 成功路径不再抛 ReferenceError（修前每次调用都炸在 CATALOGUE_TIMEOUT_MS）", async () => {
  const payload = { models: [{ id: "gpt-6-luna", accessTier: ["free"] }] }
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), headers: init?.headers ?? {}, signal: init?.signal }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) }
  }
  const catalogue = await listCatalogue({ fetchImpl })
  assert.deepEqual(catalogue, payload)
  assert.equal(seen.url, "https://duck.ai/duckchat/v1/models")
  assert.equal(seen.headers["x-vqd-accept"], "1")
  assert.ok(seen.signal, "必须带上 CATALOGUE_TIMEOUT_MS 预算的 signal")
})

test("listCatalogue 的读取预算来自 context.CATALOGUE_TIMEOUT_MS（单一来源）", async () => {
  const source = readFileSync(path.join(ROOT, "src", "upstream.mjs"), "utf8")
  assert.match(source, /plainFetchFor\(fetchImpl, CATALOGUE_TIMEOUT_MS\)/)
  assert.match(source, /withTimeout\(signal, CATALOGUE_TIMEOUT_MS\)/)
  assert.ok(!/withTimeout\(signal, 6_000\)/.test(source), "不许再把 6_000 硬写一遍")
  assert.equal(CATALOGUE_TIMEOUT_MS, 6_000)
})

// ── 静态扫描器：只做一件事 —— 用了但没声明/没导入的全大写常量 ──────────────────
const BUILTINS = new Set(
  (
    "JSON URL URLSearchParams Object Array Math Date Error TypeError RangeError SyntaxError String Number " +
    "Boolean Symbol Promise Map Set WeakMap WeakSet Uint8Array Int8Array Uint16Array Uint32Array Int32Array " +
    "Float64Array ArrayBuffer SharedArrayBuffer Atomics BigInt RegExp Proxy Reflect Intl Buffer process " +
    "globalThis TextDecoder TextEncoder AbortSignal AbortController DOMException FormData Response Request " +
    "Headers Blob File ReadableStream WritableStream TransformStream WebSocket Event CustomEvent setTimeout " +
    "clearTimeout setInterval clearInterval queueMicrotask structuredClone crypto fetch console performance"
  ).split(/\s+/),
)

// 把注释、字符串、模板字面量、正则字面量替换掉，只留代码骨架（保留换行，行号不乱）。
export function codeOnly(source) {
  let out = ""
  let prev = ""
  let i = 0
  const advance = (slice) => {
    out += slice.replace(/[^\n]/g, " ")
  }
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i)
      const stop = end < 0 ? source.length : end
      advance(source.slice(i, stop))
      i = stop
      continue
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      const stop = end < 0 ? source.length : end + 2
      advance(source.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2
          continue
        }
        if (source[j] === ch) {
          j++
          break
        }
        j++
      }
      advance(source.slice(i, j))
      out += ch === "`" ? "``" : "''"
      prev = ch
      i = j
      continue
    }
    // 正则字面量 vs 除号：上一处代码字符是这些时，`/` 只可能是正则起始
    if (ch === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev))) {
      let j = i + 1
      let inClass = false
      while (j < source.length) {
        const c = source[j]
        if (c === "\\") {
          j += 2
          continue
        }
        if (c === "[") inClass = true
        else if (c === "]") inClass = false
        else if (c === "/" && !inClass) {
          j++
          break
        } else if (c === "\n") break
        j++
      }
      advance(source.slice(i, j))
      prev = "/"
      i = j
      continue
    }
    out += ch
    if (!/\s/.test(ch)) prev = ch
    i++
  }
  return out
}

export function undeclaredConstants(code) {
  const declared = new Set()
  for (const m of code.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1])
  for (const m of code.matchAll(/import\s+([\s\S]*?)\s+from\s*["']/g)) {
    for (const part of m[1].replace(/[{}]/g, " ").split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        .trim()
        .replace(/^\*\s+as\s+/, "")
      if (name) declared.add(name)
    }
  }
  // 对象字面量的键名不是引用
  for (const m of code.matchAll(/([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*:/g)) declared.add(m[1])

  const found = []
  for (const m of code.matchAll(/(^|[^.\w$])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) {
    const token = m[2]
    if (declared.has(token) || BUILTINS.has(token)) continue
    const line = code.slice(0, (m.index ?? 0) + m[1].length).split("\n").length
    found.push({ token, line })
  }
  return found
}

test("扫描器自测：能抓出用了没声明的全大写常量，且不误报正则/字符串里的词", () => {
  const sample = [
    'import { ONLY_A } from "./x.mjs"', // 已导入
    "const LOCAL_B = 1", // 已声明
    "const re = /\\[LIMIT_CONVERSATION(?::[^\\]]*)?\\]/", // 正则字面量里的词不算引用
    'const text = "MISSING_IN_STRING_MS"', // 字符串里的词不算引用
    "export const out = ONLY_A + LOCAL_B + MISSING_CONST_MS + KEY_ONLY_MS", // 只有 MISSING_CONST_MS 该被抓
    "const obj = { KEY_ONLY_MS: 1 }", // 键名不算引用
  ].join("\n")
  const found = undeclaredConstants(codeOnly(sample))
  assert.deepEqual(
    found.map((f) => f.token),
    ["MISSING_CONST_MS"],
  )
})

test("src/ 与 index.mjs 里没有「用了没声明」的全大写常量（BUG #207 探测器）", () => {
  const files = [
    ...readdirSync(path.join(ROOT, "src"))
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => path.join("src", name)),
    "index.mjs",
  ]
  const offenders = []
  for (const rel of files) {
    for (const hit of undeclaredConstants(codeOnly(readFileSync(path.join(ROOT, rel), "utf8")))) {
      offenders.push(`${rel}:${hit.line} ${hit.token}`)
    }
  }
  assert.deepEqual(offenders, [], `这些常量用了但没声明/没导入：\n${offenders.join("\n")}`)
})
