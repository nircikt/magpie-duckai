// 离线单测统一入口：先把宿主代理/出口环境隔离掉，再跑 `node --test`。
//
// 背景（1.1.29，第二十八轮实测）：`src/upstream.mjs` 的 plainFetchFor / challengeFetchFor
// 在检测到代理出口时，会把**调用方注入的 fetchImpl 换成 cffiFetch**（出口一致性，见
// challengeFetchFor 的注释）。于是「注入假 fetch 的纯离线用例」在设了 HTTPS_PROXY 的机器上
// 会被真的送去 spawn python：实测 306 tests / 293 pass / 13 fail，13 条全是注入替身的用例，
// 报错统一是「找不到可用的 python 解释器」；清掉代理变量后同一命令 306/306。
//
// 这不是代码回归，是**测试对宿主环境的隐式依赖**：单测要么自己声明环境，要么就永远带着
// 「开发机红、CI 绿」的假失败。所以 npm test / CI 一律走本入口。
// 直接 `node --test tests/*.test.mjs` 仍然可用（无代理环境下结果相同），但不再作为发布门。
import { spawn } from "node:child_process"
import { readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// effectiveProxy() 读的是这一组（DUCKAI_PROXY / HTTPS_PROXY / https_proxy / HTTP_PROXY /
// http_proxy）。大小写变体都要清：Node 在 Windows 上按名精确匹配，只清大写挡不住小写。
// ALL_PROXY 与 NODE_USE_ENV_PROXY 一并清掉——前者是若干工具链的兜底出口，后者会让内置
// fetch 也读环境代理；单测两者都不需要。
export const PROXY_VARS = Object.freeze([
  "DUCKAI_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NODE_USE_ENV_PROXY",
])

/** 返回去掉出口变量的 env 副本；其它变量（PATH、TEMP、CI 标记等）原样保留。 */
export function hermeticEnv(base = process.env) {
  const env = { ...base }
  for (const name of PROXY_VARS) delete env[name]
  return env
}

/** 宿主里实际存在、会被清掉的那些变量名（用于启动时提示）。 */
export function clearedVars(base = process.env) {
  return PROXY_VARS.filter((name) => base[name])
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, "..")

/** 仓库里全部离线用例（确定性顺序，便于对比两次运行的差异）。 */
export function testFiles(dir = ROOT) {
  return readdirSync(path.join(dir, "tests"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => path.join(dir, "tests", name))
}

function main(argv) {
  // 允许 `node scripts/test.mjs tests/upstream.test.mjs` 只跑子集（排查时用）。
  const files = argv.length > 0 ? argv.map((item) => path.resolve(item)) : testFiles()
  const cleared = clearedVars()
  if (cleared.length > 0) {
    process.stderr.write(
      `[test] 已隔离宿主出口环境：${cleared.join(", ")}\n` +
        `[test] 原因：设置代理时注入的 fetchImpl 会被换成 cffi 传输，纯离线用例会假红。\n`,
    )
  }
  const child = spawn(process.execPath, ["--test", ...files], { cwd: ROOT, env: hermeticEnv(), stdio: "inherit" })
  child.on("error", (error) => {
    process.stderr.write(`[test] 启动 node --test 失败：${error?.message ?? error}\n`)
    process.exitCode = 1
  })
  child.on("exit", (code, signal) => {
    // 被信号杀掉（Ctrl-C 之外）当失败，别让 CI 把 abort 当绿。
    process.exitCode = signal ? 1 : (code ?? 1)
  })
}

const launchedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (launchedDirectly) main(process.argv.slice(2))
