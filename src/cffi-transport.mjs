// curl_cffi 子进程传输：duck.ai 的 /chat 端点校验 TLS/H2 指纹，只有 Chrome 型指纹能稳定 200。
// 每个请求一个短命子进程：stdout 先一行元数据，然后原始字节流，最后 __END_<id>__。
import { spawn, spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, "..", "bin", "transport.py")

const CANDIDATES =
  process.platform === "win32"
    ? [["py", "-3"], ["python"], ["python3"]]
    : [["python3"], ["python"]]

function candidates() {
  const list = []
  const configured = String(process.env.DUCKAI_PYTHON ?? "").trim()
  if (configured) list.push([configured])
  list.push(...CANDIDATES)
  if (process.platform === "win32") {
    // 常见的 Windows 安装位置：免去用户手动写路径。
    const localPrograms = path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Python")
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "C:\\"]) {
      if (!root) continue
      for (const version of ["313", "312", "311", "310", "39"]) {
        list.push([path.join(root, `Python${version}`, "python.exe")])
      }
    }
    for (const version of ["313", "312", "311", "310", "39"]) {
      list.push([path.join(localPrograms, `Python${version}`, "python.exe")])
    }
  }
  return list
}

function proxyFromEnv() {
  return (
    process.env.DUCKAI_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  )
}

let resolved = null // { argv, at }
const RESOLVE_TTL_MS = 60_000

function probe(argv) {
  try {
    const result = spawnSync(argv[0], [...argv.slice(1), "-c", "import curl_cffi"], {
      timeout: 12_000,
      windowsHide: true,
      stdio: "ignore",
    })
    return result.status === 0
  } catch {
    return false
  }
}

function resolvePython() {
  if (resolved && Date.now() - resolved.at < RESOLVE_TTL_MS) return resolved.argv
  for (const argv of candidates()) {
    if (probe(argv)) {
      resolved = { argv, at: Date.now() }
      return argv
    }
  }
  resolved = { argv: null, at: Date.now() }
  return null
}

function spawnWorker() {
  const argv = resolvePython()
  if (!argv) {
    throw new Error(
      "找不到可用的 python 解释器：duck.ai 的对话通道需要 Chrome 指纹传输，" +
        "请安装 python3 并执行 pip install curl_cffi（或设置 DUCKAI_PYTHON 指向解释器）。",
    )
  }
  const proc = spawn(argv[0], [...argv.slice(1), "-u", SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })
  proc.on("error", () => {})
  proc.stderr.resume()
  return proc
}

function channelOf(stdout) {
  let buffer = Buffer.alloc(0)
  let ended = false
  let failure = null
  let wake = null

  const flush = () => {
    if (!wake) return
    if (buffer.length > 0 || ended || failure) {
      const resolve = wake
      wake = null
      resolve()
    }
  }

  stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    flush()
  })
  stdout.on("end", () => {
    ended = true
    flush()
  })
  stdout.on("error", (error) => {
    failure = error
    flush()
  })

  return {
    async read() {
      if (buffer.length === 0 && !ended && !failure) {
        await new Promise((resolve) => {
          wake = resolve
        })
      }
      if (buffer.length > 0) {
        const out = buffer
        buffer = Buffer.alloc(0)
        return out
      }
      return null
    },
    get dead() {
      return ended || failure !== null
    },
    get failure() {
      return failure
    },
  }
}

async function readLine(channel) {
  let buffer = Buffer.alloc(0)
  for (;;) {
    const newline = buffer.indexOf("\n")
    if (newline >= 0) return { line: buffer.subarray(0, newline).toString("utf8"), rest: buffer.subarray(newline + 1) }
    const chunk = await channel.read()
    if (!chunk) throw new Error("curl_cffi 传输进程没有回应（确认已安装：pip install curl_cffi）")
    buffer = Buffer.concat([buffer, chunk])
  }
}

export async function cffiFetch({ url, headers, body, timeoutMs = 180_000, impersonate = "chrome136", proxy }) {
  const proc = spawnWorker()
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const channel = channelOf(proc.stdout)
  const kill = () => {
    try {
      proc.kill()
    } catch {
      /* ignore */
    }
  }
  const timer = setTimeout(kill, timeoutMs + 15_000)
  timer.unref?.()

  try {
    await new Promise((resolve, reject) => {
      proc.stdin.write(
        `${JSON.stringify({
          id,
          url,
          headers,
          body,
          timeout: Math.ceil(timeoutMs / 1000),
          impersonate,
          proxy: proxy || proxyFromEnv(),
        })}\n`,
        (error) => (error ? reject(error) : resolve()),
      )
    })

    const { line, rest } = await readLine(channel)
    let meta
    try {
      meta = JSON.parse(line)
    } catch {
      throw new Error(`curl_cffi 传输层元数据行异常：${line.slice(0, 200)}`)
    }
    if (meta.error) throw new Error(`curl_cffi 传输失败：${meta.error}`)

    let pending = Buffer.from(rest)
    const endMarker = Buffer.from(`\n__END_${meta.id ?? id}__\n`)

    const stream = new ReadableStream({
      async pull(controller) {
        for (;;) {
          const index = pending.indexOf(endMarker)
          if (index >= 0) {
            if (index > 0) controller.enqueue(new Uint8Array(pending.subarray(0, index)))
            pending = Buffer.alloc(0)
            controller.close()
            clearTimeout(timer)
            kill()
            return
          }
          const hold = Math.max(0, pending.length - (endMarker.length - 1))
          if (hold > 0) {
            controller.enqueue(new Uint8Array(pending.subarray(0, hold)))
            pending = pending.subarray(hold)
          }
          const chunk = await channel.read()
          if (!chunk) {
            if (pending.length > 0) {
              controller.enqueue(new Uint8Array(pending))
              pending = Buffer.alloc(0)
            }
            controller.close()
            clearTimeout(timer)
            kill()
            return
          }
          pending = Buffer.concat([pending, chunk])
        }
      },
      cancel() {
        clearTimeout(timer)
        kill()
      },
    })

    return {
      ok: meta.status >= 200 && meta.status < 300,
      status: meta.status,
      headers: new Headers(meta.headers || {}),
      body: stream,
      text: async () => {
        const reader = stream.getReader()
        const chunks = []
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          chunks.push(Buffer.from(value))
        }
        return Buffer.concat(chunks).toString("utf8")
      },
    }
  } catch (error) {
    clearTimeout(timer)
    kill()
    throw error
  }
}

export const TRANSPORT_ARCH = "curl_cffi-subprocess-per-request"
