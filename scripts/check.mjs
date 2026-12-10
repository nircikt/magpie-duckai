// 自检：jsdom / python / curl_cffi / 插件入口与配置。
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, "..")

const results = []

function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`)
}

// 1. 插件入口可加载
try {
  const mod = await import("../index.mjs")
  check("插件入口", typeof mod.DuckAiPlugin === "function", "DuckAiPlugin 已导出")
} catch (error) {
  check("插件入口", false, String(error?.message ?? error))
}

// 2. jsdom（挑战求解）
try {
  const jsdom = await import("jsdom")
  check("jsdom", typeof jsdom.JSDOM === "function", `jsdom ${jsdom.JSDOM ? "可加载" : "不可用"}`)
} catch (error) {
  check("jsdom", false, "未安装：npm install")
}

// 3. python 解释器
const candidates =
  process.platform === "win32"
    ? [["py", "-3"], ["python"], ["python3"]]
    : [["python3"], ["python"]]
const configured = String(process.env.DUCKAI_PYTHON ?? "").trim()
if (configured) candidates.unshift([configured])

// 也读 magpie plugins.json 里 duckai 的 options.python（宿主实际用的解释器），
// 避免 standalone 体检因 PATH 无 python 而假阴性。
try {
  const { readFileSync } = await import("node:fs")
  const { homedir } = await import("node:os")
  const pluginsPath = path.join(homedir(), ".config", "magpie", "plugins.json")
  const plugins = JSON.parse(readFileSync(pluginsPath, "utf8"))
  const list = Array.isArray(plugins?.plugins) ? plugins.plugins : []
  const entry = list.find((p) => String(p?.spec ?? "").includes("duckai"))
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
      pythonFound = { argv, version: String(probe.stdout ?? "").toString().trim() }
      break
    }
  } catch {
    /* try next */
  }
}

// 4. curl_cffi
let curlCffi = null
if (pythonFound) {
  try {
    const probe = spawnSync(pythonFound.argv[0], [...pythonFound.argv.slice(1), "-c", "import curl_cffi;print(curl_cffi.__version__)"], {
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    curlCffi = probe.status === 0 ? String(probe.stdout ?? "").toString().trim() : null
  } catch {
    /* ignore */
  }
}

check(
  "python + curl_cffi",
  Boolean(pythonFound && curlCffi),
  pythonFound
    ? curlCffi
      ? `python ${pythonFound.version} · curl_cffi ${curlCffi}`
      : "python 找到了但缺 curl_cffi：pip install curl_cffi"
    : "没找到 python：装 python3 后重跑",
)

// 5. 传输脚本与许可证
check("bin/transport.py", existsSync(path.join(ROOT, "bin", "transport.py")))
check("挑战求解器许可证", existsSync(path.join(ROOT, "LICENSES", "duckai-cpa-LICENSE")))

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
process.exit(failed.length > 0 ? 1 : 0)
