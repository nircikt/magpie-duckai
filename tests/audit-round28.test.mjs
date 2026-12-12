// 第二十八轮自检回归（1.1.29）：单测曾经隐式依赖宿主出口环境。
//
// 实测（本机 HTTPS_PROXY=HTTP_PROXY=http://127.0.0.1:7897、python 存根没装 curl_cffi）：
//   node --test tests/*.test.mjs  →  306 tests / 293 pass / 13 fail
//   13 条全是「注入假 fetch」的纯离线用例，报错统一是「找不到可用的 python 解释器」；
//   清掉代理变量后同一命令 306/306。
// 根因：plainFetchFor / challengeFetchFor 检测到代理出口时会把注入的 fetchImpl 换成
// cffiFetch（出口一致性，不能削弱），于是注入被静默丢弃、测试替身失效。
// 修法：单测自己声明环境——统一入口 scripts/test.mjs 先清出口变量再跑 node --test，
// 并留三条回归防止回退：① 名单覆盖 effectiveProxy 读的每个名字（防漂移）；
// ② package.json / CI 必须走 hermetic 入口；③ 宿主带死代理时端到端仍必须 0 失败。
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { effectiveProxy } from "../src/cffi-transport.mjs"
import { clearedVars, hermeticEnv, PROXY_VARS, ROOT } from "../scripts/test.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))

// 跑子进程必须带预算：node:test 默认无超时，子进程若永不退出（僵住、等 stdin、留着活跃句柄），
// await 就永不 settle，套件与 CI 一起挂死，只剩「job 超时」这种无从定位的信号。
// 收尾三件套：定时器到点 SIGKILL、stdout/stderr 全收（失败时才有证据）、cleanup 关定时器。
function runBounded(command, args, { env = process.env, timeoutMs = 60_000, cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    let settled = false
    let timer
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ...payload, out, err })
    }
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (err += chunk))
    child.on("error", (error) => finish({ code: null, timedOut: false, error }))
    child.on("exit", (code) => finish({ code, timedOut: false }))
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish({ code: null, timedOut: true })
    }, timeoutMs)
  })
}

test("hermeticEnv 清掉全部出口变量，但不动其它环境（PATH/TEMP 原样保留）", () => {
  const base = {
    PATH: "C:\\Windows",
    TEMP: "C:\\Temp",
    CI: "true",
    DUCKAI_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897",
    https_proxy: "http://127.0.0.1:7897",
    HTTP_PROXY: "http://127.0.0.1:7897",
    http_proxy: "http://127.0.0.1:7897",
    ALL_PROXY: "socks5://127.0.0.1:7897",
    all_proxy: "socks5://127.0.0.1:7897",
    NODE_USE_ENV_PROXY: "1",
  }
  const env = hermeticEnv(base)
  for (const name of PROXY_VARS) assert.equal(name in env, false, `${name} 必须被清掉`)
  assert.equal(env.PATH, "C:\\Windows", "PATH 不能被误删（spawn python/node 靠它）")
  assert.equal(env.TEMP, "C:\\Temp")
  assert.equal(env.CI, "true")
  assert.deepEqual(clearedVars(base), [...PROXY_VARS], "宿主里存在的都要被报告出来")
  // 输入对象不能被就地改动：调用方可能还要用原 env 干别的。
  assert.equal(base.HTTPS_PROXY, "http://127.0.0.1:7897")
})

test("PROXY_VARS 覆盖 effectiveProxy() 读的每一个名字（防新增出口变量时漏清）", () => {
  const saved = Object.fromEntries(PROXY_VARS.map((name) => [name, process.env[name]]))
  try {
    for (const name of PROXY_VARS) delete process.env[name]
    assert.equal(effectiveProxy(), "", "全清后必须没有出口")
    // effectiveProxy 的取值顺序：DUCKAI_PROXY → HTTPS_PROXY → https_proxy → HTTP_PROXY → http_proxy
    const upstream = ["DUCKAI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
    for (const name of upstream) {
      for (const other of PROXY_VARS) delete process.env[other]
      process.env[name] = `http://probe-${name.toLowerCase()}:1`
      assert.equal(
        effectiveProxy(),
        `http://probe-${name.toLowerCase()}:1`,
        `${name} 能被 effectiveProxy 读到，就必须在 PROXY_VARS 里（否则测试入口清不干净）`,
      )
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test("发布门走 hermetic 入口：package.json 的 test 脚本 + CI 都必须是 scripts/test.mjs", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
  assert.match(String(pkg.scripts?.test ?? ""), /scripts\/test\.mjs/, "npm test 必须走隔离入口，不能退回裸 node --test")

  const ci = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
  assert.match(ci, /npm test/, "CI 必须通过 npm test 继承同一套隔离（写得再对，脚本改了 CI 也得跟）")

  const runner = readFileSync(path.join(ROOT, "scripts", "test.mjs"), "utf8")
  for (const name of ["DUCKAI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    assert.ok(runner.includes(name), `scripts/test.mjs 的名单缺 ${name}`)
  }
})

test("端到端：宿主带死代理 + 假解释器时，隔离入口下 upstream 用例仍必须 0 失败", () => {
  // 负向环境就是本机真实故障面：代理指到死端口、解释器指到不存在的路径。
  // 隔离入口必须把它清掉；若有人退回裸 node --test，这条会以「找不到可用的 python」炸掉。
  const hostile = {
    ...process.env,
    DUCKAI_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    DUCKAI_PYTHON: "C:/definitely-missing/python.exe",
  }
  return runBounded(process.execPath, [path.join(ROOT, "scripts", "test.mjs"), path.join(HERE, "upstream.test.mjs")], {
    env: hostile,
    timeoutMs: 180_000,
  }).then(({ code, timedOut, out, err }) => {
    assert.equal(timedOut, false, "隔离入口必须自己结束；超时被击杀说明子进程挂着没退")
    assert.equal(code, 0, `隔离入口应当 0 退出，实际 ${code}\n${err}\n${out.slice(-800)}`)
    assert.match(err, /已隔离宿主出口环境/, "应当明确提示清掉了哪些出口变量（排查时才知道环境被改过）")
    assert.equal(/✖/.test(out), false, `不应出现失败用例：\n${out.slice(-800)}`)
  })
})

// 这一条是自审产物：上面那条用例最初直接 await child 的 exit，没有超时——子进程一旦永不退出
// （node:test 默认没有超时），整个套件和 CI 就一起挂死，只留下「job 超时」这种无从下手的信号。
// 用「故意永不退出的子进程」证明守卫真的会击杀，而不是写在注释里。
test("超时守卫：卡死的子进程会被 SIGKILL 并如实回报，不让套件挂死", async () => {
  const started = Date.now()
  const result = await runBounded(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 500 })
  const elapsed = Date.now() - started
  assert.equal(result.timedOut, true, "永不退出的子进程必须被判超时")
  assert.equal(result.code, null, "被击杀的进程没有退出码")
  assert.ok(elapsed < 8000, `应在超时后立刻返回，实际 ${elapsed}ms`)
})
