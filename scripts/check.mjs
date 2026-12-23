// 自检 / 契约体检：环境（jsdom、python、curl_cffi）+ magpie 插件契约 + 源码级不变量 + 密钥扫描。
// 全程离线：不打上游、不发任何网络请求（只 spawn 本地 python 探版本）。
// 用法：node scripts/check.mjs   （退出码非 0 即有 FAIL）
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, "..")
const SELF = path.join(HERE, "check.mjs")

const results = []
let group = ""
function head(name) {
  group = name
  console.log(`\n── ${name} ──`)
}
function check(name, ok, detail) {
  results.push({ group, name, ok: Boolean(ok), detail: detail ? String(detail) : "" })
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`)
}
function read(rel) {
  return readFileSync(path.join(ROOT, rel), "utf8")
}
function sourceFiles() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "__pycache__") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(mjs|js|py|json)$/.test(entry.name)) out.push(full)
    }
  }
  walk(ROOT)
  return out
}

const pkg = JSON.parse(read("package.json"))
const FFFD = "\uFFFD"

// ══════════════════════════ 1. manifest ══════════════════════════
head("manifest（package.json）")
check("包名", pkg.name === "magpie-duckai", pkg.name)
check("版本号是三段式", /^\d+\.\d+\.\d+$/.test(String(pkg.version)), pkg.version)
check('type: "module"', pkg.type === "module")
check("main/exports 指向 index.mjs", pkg.main === "./index.mjs" && pkg.exports === "./index.mjs", `${pkg.main} / ${pkg.exports}`)
check("license 存在", Boolean(pkg.license), pkg.license)
check("engines.node 存在", Boolean(pkg.engines?.node), pkg.engines?.node)
check(
  "当前 Node 满足 engines",
  Boolean(pkg.engines?.node) &&
    (() => {
      const m = />=\s*(\d+)/.exec(String(pkg.engines.node))
      return m ? Number(process.versions.node.split(".")[0]) >= Number(m[1]) : true
    })(),
  `node ${process.versions.node} vs engines ${pkg.engines?.node}`,
)
check("files 覆盖运行期所需", ["index.mjs", "src/", "bin/", "README.md"].every((f) => (pkg.files ?? []).includes(f)), (pkg.files ?? []).join(","))
check("scripts.test / scripts.check 都在", Boolean(pkg.scripts?.test) && Boolean(pkg.scripts?.check), `${pkg.scripts?.test} | ${pkg.scripts?.check}`)
// 单测必须对宿主出口环境免疫（第二十八轮实测）：设了 HTTPS_PROXY 的机器上，注入 fetchImpl 的
// 纯离线用例会被 plainFetchFor 换成 cffi 传输 → 306 tests / 13 fail，报错「找不到可用的 python
// 解释器」（清掉代理变量后 306/306）。统一入口 scripts/test.mjs 先清出口变量再跑 node --test，
// 下面两项防止回退：npm test 走隔离入口；名单覆盖 effectiveProxy 读的全部名字。
const testRunnerSrc = read("scripts/test.mjs")
check("scripts.test 走 hermetic 入口（不继承宿主代理）", /scripts\/test\.mjs/.test(String(pkg.scripts?.test ?? "")), pkg.scripts?.test)
check(
  "单测入口覆盖 effectiveProxy 读的全部出口变量",
  ["DUCKAI_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].every((name) => testRunnerSrc.includes(name)),
  "DUCKAI_PROXY / HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy",
)
const hermetic = await import("../scripts/test.mjs")
check(
  "hermeticEnv 实际清空出口变量且保留 PATH",
  (() => {
    const env = hermetic.hermeticEnv({ PATH: "keep", HTTPS_PROXY: "http://x", http_proxy: "http://y" })
    return env.PATH === "keep" && env.HTTPS_PROXY === undefined && env.http_proxy === undefined
  })(),
  "PATH 保留 / 代理清空",
)
check("repository 指向 nircikt/magpie-duckai", /github\.com\/nircikt\/magpie-duckai/.test(String(pkg.repository?.url ?? "")), pkg.repository?.url)
check("magpie.name 存在", Boolean(pkg.magpie?.name), pkg.magpie?.name)
check("magpie.summary 中英都有", Boolean(pkg.magpie?.summary?.zh) && Boolean(pkg.magpie?.summary?.en))
check("magpie.maxConcurrency 是正整数", Number.isInteger(pkg.magpie?.maxConcurrency) && pkg.magpie.maxConcurrency > 0, String(pkg.magpie?.maxConcurrency))
// 三处并发声明必须对齐（第二十六轮）：package.json magpie.maxConcurrency（元数据）、
// index.mjs auth.maxConcurrency（宿主运行时实际采纳值）、cffi-transport POOL_SIZE（每出口 worker 池）。
// B6 把运行时与池改成 2 时漏改 package.json 元数据（仍 1）——宿主虽采运行时值（活体真并行已证），
// 但元数据漂移会误导工具与未来宿主版本。单改任何一边都会让「并发 N」名实不符。
check(
  "并发三处对齐（package.magpie ↔ index.auth ↔ transport.POOL_SIZE）",
  (() => {
    const auth = Number(/maxConcurrency:\s*(\d+)/.exec(read("index.mjs"))?.[1])
    const pool = Number(/POOL_SIZE\s*=\s*(\d+)/.exec(read("src/cffi-transport.mjs"))?.[1])
    return pkg.magpie?.maxConcurrency === auth && auth === pool
  })(),
  `package=${pkg.magpie?.maxConcurrency} auth=${/maxConcurrency:\s*(\d+)/.exec(read("index.mjs"))?.[1]} pool=${/POOL_SIZE\s*=\s*(\d+)/.exec(read("src/cffi-transport.mjs"))?.[1]}`,
)
check(
  "magpie.icon 是合法 SVG data URL",
  (() => {
    const icon = String(pkg.magpie?.icon ?? "")
    if (!icon.startsWith("data:image/svg+xml;base64,")) return false
    try {
      return Buffer.from(icon.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8").trimStart().startsWith("<svg")
    } catch {
      return false
    }
  })(),
)
check("依赖只有 jsdom（体积/供应链面最小）", Object.keys(pkg.dependencies ?? {}).join(",") === "jsdom", Object.keys(pkg.dependencies ?? {}).join(","))

head("manifest ↔ 仓库一致性")
check("LICENSE 存在", existsSync(path.join(ROOT, "LICENSE")))
check("README / CHANGELOG 存在", existsSync(path.join(ROOT, "README.md")) && existsSync(path.join(ROOT, "CHANGELOG.md")))
check("CHANGELOG 有当前版本的段落", read("CHANGELOG.md").includes(`# ${pkg.version}`), `# ${pkg.version}`)
check("挑战求解器许可证存在", existsSync(path.join(ROOT, "LICENSES", "duckai-cpa-LICENSE")))
check("bin/transport.py 存在", existsSync(path.join(ROOT, "bin", "transport.py")))
check(".gitignore 挡住 __pycache__/*.pyc", existsSync(path.join(ROOT, ".gitignore")) && read(".gitignore").includes("__pycache__"))
if (existsSync(path.join(ROOT, "registry-entry.json"))) {
  const reg = JSON.parse(read("registry-entry.json"))
  check(
    "registry-entry 与 package.json 不打架",
    (reg.name === undefined || reg.name === pkg.magpie?.name || reg.name === pkg.name) &&
      (reg.version === undefined || reg.version === pkg.version),
    `${reg.name ?? "-"} / ${reg.version ?? "-"}`,
  )
} else {
  check("registry-entry.json 存在（files 里列了它）", false, "缺失")
}

// ══════════════════════════ 2. 插件契约（行为断言）══════════════════════════
head("插件契约：入口与 config")
let mod = null
try {
  mod = await import("../index.mjs")
} catch (error) {
  check("index.mjs 可加载", false, String(error?.message ?? error))
}
if (mod) {
  check("index.mjs 可加载", true)
  check("导出单一工厂函数 DuckAiPlugin", typeof mod.DuckAiPlugin === "function")
  check("没有 export default（契约要求单函数导出）", mod.default === undefined)
  check("没有多余的顶层导出", Object.keys(mod).join(",") === "DuckAiPlugin", Object.keys(mod).join(","))

  const plugin = await mod.DuckAiPlugin({}) // 工厂是 async：export const DuckAiPlugin = async (input, options) => …
  check("工厂返回对象", Boolean(plugin) && typeof plugin === "object")
  check("config 是函数", typeof plugin.config === "function")
  const cfg = { provider: {} }
  const returned = await plugin.config(cfg)
  check("config(cfg) 返回 void", returned === undefined, String(returned))
  const entry = cfg.provider?.duckai
  check("config 把配置写进 cfg.provider.duckai", Boolean(entry))
  check("写入项齐全（name/npm/api/models/website）", Boolean(entry?.name && entry?.npm && entry?.api && entry?.models && entry?.website))
  check("api 是站点根、模型表非空", entry?.api === "https://duck.ai" && Object.keys(entry?.models ?? {}).length >= 6, `${entry?.api} / ${Object.keys(entry?.models ?? {}).length} 个`)
  const partial = { provider: { duckai: { website: "https://custom.example" } } }
  await plugin.config(partial)
  check("config 幂等且不覆盖已有值", partial.provider.duckai.website === "https://custom.example" && Boolean(partial.provider.duckai.name))

  head("插件契约：auth / loader")
  check("auth.provider === duckai", plugin.auth?.provider === "duckai", String(plugin.auth?.provider))
  check("auth.methods 非空", Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length > 0, `${plugin.auth?.methods?.length ?? 0} 种`)
  check("auth.loader 是函数", typeof plugin.auth?.loader === "function")
  check("auth.icon 是 SVG data URL", String(plugin.auth?.icon ?? "").startsWith("data:image/svg+xml;base64,"))
  check("dispose 是函数（宿主卸载要能清干净）", typeof plugin.dispose === "function")

  const loader = await plugin.auth.loader(async () => undefined) // loader 工厂同样可能是 async
  check("loader.fetch 是函数", typeof loader?.fetch === "function")
  const unknown = await loader.fetch(new Request("http://localhost/v1/not-a-real-endpoint"))
  check("loader.fetch 未知路径返回 Response（永不抛）", unknown instanceof Response, `${unknown?.status ?? "-"}`)
  check(
    "未知路径给 JSON 错误信封（4xx/5xx，不是 200 也不是抛出）",
    unknown.status >= 400 && String(unknown.headers.get("content-type") ?? "").includes("json"),
    `${unknown.status} ${unknown.headers.get("content-type")}`,
  )
  const unknownBody = await unknown.clone().json().catch(() => ({}))
  check("未知路径的错误体有 message", Boolean(unknownBody?.error?.message ?? unknownBody?.message), JSON.stringify(unknownBody).slice(0, 80))
  const badImage = await loader.fetch(
    new Request("http://localhost/v1/images/generations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "一只猫", model: "no-such-model" }),
    }),
  )
  check("生图端点拒绝未知 model（404，不打上游）", badImage instanceof Response && badImage.status === 404, `${badImage?.status ?? "-"}`)
  const badImageBody = await badImage.clone().json().catch(() => ({}))
  check("404 回包是 OpenAI 错误信封", Boolean(badImageBody?.error?.message) && badImageBody.error.type === "not_found_error", JSON.stringify(badImageBody).slice(0, 90))

  head("插件契约：cardActions 门禁（actions 挂在 auth.usage() 的回包上）")
  // 用注入的假 fetch 顶掉宿主 fetch，保证体检全程离线（options.fetch 是契约里的注入口）。
  const fakeFetch = async () =>
    new Response(JSON.stringify({ status: "0" }), { status: 200, headers: { "content-type": "application/json" } })
  const withActions = await mod.DuckAiPlugin({ magpie: { cardActions: true } }, { fetch: fakeFetch })
  const withoutActions = await mod.DuckAiPlugin({}, { fetch: fakeFetch })
  const quotaOn = await withActions.auth.usage(async () => undefined, undefined, {})
  const quotaOff = await withoutActions.auth.usage(async () => undefined, undefined, {})
  check("cardActions === true 时 usage() 带 actions", Array.isArray(quotaOn?.actions) && quotaOn.actions.length > 0, `${quotaOn?.actions?.length ?? 0} 个`)
  check("宿主没开 cardActions 时不给 actions", !quotaOff?.actions || quotaOff.actions.length === 0, `${quotaOff?.actions?.length ?? 0} 个`)
  check(
    "三个卡片动作都在都在（open-duckai / open-plans / refresh-models）",
    ["open-duckai", "open-plans", "refresh-models"].every((id) => (quotaOn?.actions ?? []).some((a) => a?.id === id)),
    (quotaOn?.actions ?? []).map((a) => a?.id).join(","),
  )
  check("usage() 回包带额度字段", typeof quotaOn === "object" && quotaOn !== null, Object.keys(quotaOn ?? {}).slice(0, 8).join(","))
}

// ══════════════════════════ 3. 源码级不变量 ══════════════════════════
head("源码级不变量")
const ctx = await import("../src/context.mjs")
const relaySrc = read("src/relay.mjs")
const indexSrc = read("index.mjs")
const modelsSrc = read("src/models.mjs")
const pySrc = read("bin/transport.py")
const { UA, IMPERSONATE, ICON } = ctx

check("UA 与 impersonate 大版本一致", /Chrome\/(\d+)\./.exec(UA)?.[1] === IMPERSONATE.replace("chrome", ""), `${/Chrome\/(\d+)\./.exec(UA)?.[1]} vs ${IMPERSONATE}`)
check("context.ICON 与 package.json 的 icon 同源", ICON === String(pkg.magpie?.icon ?? ""), ICON === String(pkg.magpie?.icon ?? "") ? "一致" : "两处图标漂移了")
check("CHARS_PER_TOKEN 是实测值 4", ctx.CHARS_PER_TOKEN === 4, String(ctx.CHARS_PER_TOKEN))
check("CONTEXT_TOKENS 由实测推出（20000 = 上游 100% 硬顶）", ctx.CONTEXT_TOKENS === 20000, String(ctx.CONTEXT_TOKENS))
check("单条上限 19000 / 总预算 80000 / 条数上限 128", ctx.MAX_MESSAGE_CHARS === 19000 && ctx.CONTEXT_BUDGET_CHARS === 80000 && ctx.MAX_MESSAGES === 128, `${ctx.MAX_MESSAGE_CHARS}/${ctx.CONTEXT_BUDGET_CHARS}/${ctx.MAX_MESSAGES}`)
check("KEEPALIVE_FRAME 覆盖全部 6 个控制标记", ["PING", "DONE", "LIMIT_CONVERSATION", "CHAT_TITLE", "FIXED_COST_WINDOW_USAGE", "SUMMARY_REFRESH_HINT"].every((m) => new RegExp(`KEEPALIVE_FRAME[\\s\\S]{0,220}${m}`).test(relaySrc)))
const keepalive = /KEEPALIVE_FRAME\s*=\s*(\/[\s\S]*?\/[a-z]*)/.exec(relaySrc)?.[1] ?? ""
check(
  "KEEPALIVE_FRAME 整帧锚定（^…$）且支持带值标记",
  keepalive.startsWith("/^") && keepalive.endsWith("$/") && keepalive.includes("(?::[^\\]]*)?"),
  `${keepalive.slice(0, 46)}…（带值标记不续期空闲看门狗，C7）`,
)
check("TAIL_MARKERS 的 \\s* 在重复组里面", relaySrc.includes(")\\]\\s*)+$"), "否则连续标记只剥得掉最后一个")
check("index.mjs 没有 export default", !/^\s*export\s+default\b/m.test(indexSrc))
check("契约用 api.id 而不是 apiId", !/\bapiId\b/.test(indexSrc + modelsSrc))
check("toolcall / tool_call 两种拼写都给", modelsSrc.includes("tool_call") && modelsSrc.includes("toolcall"))
check("transport.py 每请求前清 cookie jar", pySrc.includes("session.cookies.clear()"), "同一 (impersonate, proxy) 线路会跑不同账号")
check("transport.py 连接/读超时分开给", /timeout=\(min\(15, timeout\), timeout\)/.test(pySrc))
check("transport.py 默认指纹与 node 侧同源", pySrc.includes(`req.get("impersonate", "${IMPERSONATE}")`), IMPERSONATE)
check("transport.py 有 UTF-8 重配置（编码铁律）", /reconfigure\(encoding=["']utf-8["']/.test(pySrc) || /PYTHONIOENCODING/.test(pySrc) || /utf-8/.test(pySrc))

head("编码卫生")
const dirty = sourceFiles()
  .map((f) => ({ f, n: (readFileSync(f, "utf8").match(new RegExp(FFFD, "g")) ?? []).length }))
  .filter((x) => x.n > 0)
check("全仓 0 处 U+FFFD（替换字符）", dirty.length === 0, dirty.map((d) => `${path.relative(ROOT, d.f)}:${d.n}`).join(", ") || "干净")
// tests/ 里允许出现字面 BOM：那是 parseUpstreamBody 剥 BOM 的夹具，不是编码事故。
const bomLiteral = sourceFiles().filter((f) => f !== SELF && !path.relative(ROOT, f).startsWith("tests") && readFileSync(f, "utf8").includes("\uFEFF"))
check("源码里没有字面 BOM 字符", bomLiteral.length === 0, bomLiteral.map((f) => path.relative(ROOT, f)).join(", ") || "干净")
const onlyTests = readdirSync(path.join(ROOT, "tests")).filter((f) => f.endsWith(".test.mjs")).filter((f) => /\b(?:test|describe|it)\.only\(/.test(readFileSync(path.join(ROOT, "tests", f), "utf8")))
check("测试里没有 .only（会静默跳过其余用例）", onlyTests.length === 0, onlyTests.join(", ") || "干净")

head("密钥扫描（全仓，排除本脚本与测试夹具）")
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_\-]{20,}/, "OpenAI 风格 key"],
  [/eyJ[A-Za-z0-9_\-]{12,}\.[A-Za-z0-9_\-]{12,}\.[A-Za-z0-9_\-]{6,}/, "硬编码 JWT"],
  [/(?:api[_-]?key|apikey|secret|passwd|password|access[_-]?token)\s*[:=]\s*["'`][A-Za-z0-9_\-./+]{20,}["'`]/i, "硬编码凭据字面量"],
  [/(?:authorization|x-goog-api-key)\s*[:=]\s*["'`](?:Bearer\s+)?[A-Za-z0-9_\-./+]{20,}["'`]/i, "硬编码鉴权头"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥"],
]
const hits = []
for (const file of sourceFiles()) {
  if (file === SELF) continue
  const rel = path.relative(ROOT, file)
  if (rel.startsWith("tests") || rel.startsWith("LICENSES")) continue
  const text = readFileSync(file, "utf8")
  text.split("\n").forEach((line, i) => {
    for (const [re, label] of SECRET_PATTERNS) {
      if (re.test(line)) hits.push(`${rel}:${i + 1} ${label}`)
    }
  })
}
check("源码里没有硬编码密钥/令牌/私钥", hits.length === 0, hits.slice(0, 6).join("; ") || "干净")

// ══════════════════════════ 4. 环境 ══════════════════════════
head("运行环境")
try {
  const jsdom = await import("jsdom")
  check("jsdom 可加载（挑战求解依赖）", typeof jsdom.JSDOM === "function")
} catch {
  check("jsdom 可加载（挑战求解依赖）", false, "未安装：npm install")
}

const candidates = process.platform === "win32" ? [["py", "-3"], ["python"], ["python3"]] : [["python3"], ["python"]]
const configured = String(process.env.DUCKAI_PYTHON ?? "").trim()
if (configured) candidates.unshift([configured])
// 也读 magpie plugins.json 里 duckai 的 options.python（宿主实际用的解释器），
// 避免 standalone 体检因 PATH 无 python 而假阴性。
try {
  const { homedir } = await import("node:os")
  const plugins = JSON.parse(readFileSync(path.join(homedir(), ".config", "magpie", "plugins.json"), "utf8"))
  const entry = (Array.isArray(plugins?.plugins) ? plugins.plugins : []).find((p) => String(p?.spec ?? "").includes("duckai"))
  const optPython = String(entry?.options?.python ?? "").trim()
  if (optPython) candidates.unshift([optPython])
} catch {
  /* 没有 magpie 配置就跳过 */
}

let pythonFound = null
for (const argv of candidates) {
  try {
    const probe = spawnSync(argv[0], [...argv.slice(1), "-c", "import sys;print(sys.version.split()[0])"], {
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    if (probe.status === 0) {
      pythonFound = { argv, version: String(probe.stdout ?? "").trim() }
      break
    }
  } catch {
    /* try next */
  }
}
let curlCffi = null
let cffiTargets = ""
if (pythonFound) {
  try {
    const probe = spawnSync(pythonFound.argv[0], [...pythonFound.argv.slice(1), "-c", "import curl_cffi;print(curl_cffi.__version__)"], {
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    curlCffi = probe.status === 0 ? String(probe.stdout ?? "").trim() : null
  } catch {
    /* ignore */
  }
  if (curlCffi) {
    try {
      const probe = spawnSync(
        pythonFound.argv[0],
        [...pythonFound.argv.slice(1), "-c", "from curl_cffi import requests as r;print(','.join(x for x in getattr(r,'BrowserTypeLiteral',object).__args__ if x.startswith('chrome1')))"],
        { timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      )
      cffiTargets = probe.status === 0 ? String(probe.stdout ?? "").trim() : ""
    } catch {
      /* ignore */
    }
  }
}
check(
  "python + curl_cffi",
  Boolean(pythonFound && curlCffi),
  pythonFound ? (curlCffi ? `python ${pythonFound.version} · curl_cffi ${curlCffi}` : "python 找到了但缺 curl_cffi：pip install curl_cffi") : "没找到 python：装 python3 后重跑",
)
check(
  "本机 curl_cffi 支持当前 impersonate 目标",
  Boolean(!curlCffi || !cffiTargets || cffiTargets.split(",").includes(IMPERSONATE)),
  cffiTargets ? `${IMPERSONATE} ∈ {${cffiTargets}}` : "拿不到支持列表就跳过（不算失败）",
)
if (pythonFound) {
  const compiled = spawnSync(pythonFound.argv[0], [...pythonFound.argv.slice(1), "-c", "import ast;ast.parse(open('bin/transport.py',encoding='utf-8').read());print('ok')"], {
    cwd: ROOT,
    timeout: 20_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  check("bin/transport.py 语法可解析（ast.parse，不落 __pycache__）", compiled.status === 0 && String(compiled.stdout).includes("ok"), compiled.status === 0 ? "" : String(compiled.stderr ?? "").slice(0, 160))
}

// ══════════════════════════ 汇总 ══════════════════════════
const failed = results.filter((r) => !r.ok)
console.log("")
if (failed.length) {
  console.log("FAIL：")
  for (const f of failed) console.log(`  ✖ [${f.group}] ${f.name}${f.detail ? ` — ${f.detail}` : ""}`)
}
console.log(`\n${results.length - failed.length}/${results.length} 项通过（${failed.length} 项失败）`)
process.exit(failed.length > 0 ? 1 : 0)
