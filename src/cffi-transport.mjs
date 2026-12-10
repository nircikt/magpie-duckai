// curl_cffi 持久 worker 传输：duck.ai 的 /chat 端点校验 TLS/H2 指纹，只有 Chrome 型指纹能稳定 200。
// 每个出口（proxy）一个常驻 python worker，进程内用 curl_cffi.Session 复用 TLS 连接：
// 省掉每请求的进程冷启动（~50ms）+ import curl_cffi（~250ms）+ 重新握手（~600–1000ms）。
// 协议：stdin 每行一个请求 JSON；stdout 先一行元数据，然后原始字节流，最后 __END_<id>__。
// worker 串行处理请求（maxConcurrency=1），空闲 5 分钟回收，dispose 时全部关闭。
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ApiError, CODES } from "./errors.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, "..", "bin", "transport.py")

const RAW_IDLE_MS = 60_000 // 传输层原始字节空闲上限（上游完全静默时及时断开）
const WORKER_IDLE_REAP_MS = 5 * 60_000 // worker 空闲回收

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

export function effectiveProxy() {
  return (
    process.env.DUCKAI_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  )
}

// 异步探测，永久缓存（解释器路径极少变化）；失败时由调用方 invalidate 后重探。
let resolved = null // { argv }
let resolving = null

function probe(argv) {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(ok)
    }
    let proc
    try {
      proc = spawn(argv[0], [...argv.slice(1), "-c", "import curl_cffi"], { windowsHide: true, stdio: "ignore" })
    } catch {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      finish(false)
    }, 12_000)
    timer.unref?.()
    proc.on("error", () => finish(false))
    proc.on("exit", (code) => finish(code === 0))
  })
}

async function resolvePython() {
  if (resolved?.argv) return resolved.argv
  if (resolving) return resolving
  resolving = (async () => {
    for (const argv of candidates()) {
      if (await probe(argv)) {
        resolved = { argv }
        return argv
      }
    }
    resolved = { argv: null }
    return null
  })().finally(() => {
    resolving = null
  })
  return resolving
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
    abort(error) {
      failure = error ?? new Error("transport aborted")
      flush()
    },
    get failure() {
      return failure
    },
    get dead() {
      return ended || failure !== null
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

function writeLine(stdin, text) {
  return new Promise((resolve, reject) => {
    stdin.write(text, (error) => (error ? reject(error) : resolve()))
  })
}

class Worker {
  constructor(argv, key) {
    this.argv = argv
    this.key = key
    this.proc = null
    this.channel = null
    this.queue = []
    this.busy = false
    this.dead = true
    this.reapTimer = null
  }

  ensureProc() {
    if (this.proc && !this.dead) return
    this.proc = spawn(this.argv[0], [...this.argv.slice(1), "-u", SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.proc.on("error", () => {
      this.dead = true
    })
    this.proc.stderr.resume()
    this.channel = channelOf(this.proc.stdout)
    this.dead = false
    this.busy = false
  }

  kill(reason = new Error("worker killed")) {
    this.dead = true
    this.channel?.abort(reason)
    try {
      this.proc?.kill()
    } catch {
      /* ignore */
    }
    this.proc = null
    this.channel = null
    clearTimeout(this.reapTimer)
    this.reapTimer = null
  }

  request(params) {
    return new Promise((resolve, reject) => {
      this.queue.push({ params, resolve, reject })
      this.pump()
    })
  }

  pump() {
    if (this.busy) return
    const task = this.queue.shift()
    if (!task) {
      this.armReap()
      return
    }
    clearTimeout(this.reapTimer)
    this.reapTimer = null
    this.busy = true
    this.runTask(task)
  }

  armReap() {
    clearTimeout(this.reapTimer)
    this.reapTimer = setTimeout(() => this.kill(), WORKER_IDLE_REAP_MS)
    this.reapTimer.unref?.()
  }

  finishTask() {
    this.busy = false
    this.pump()
  }

  async runTask(task) {
    const { params, resolve, reject } = task
    const { url, method = "POST", headers, body, timeoutMs = 180_000, impersonate = "chrome136", proxy, signal } = params
    let onAbort
    let totalTimer
    let idleTimer
    let firstPullTimer
    let onData
    let procRef
    const cleanup = () => {
      clearTimeout(totalTimer)
      clearTimeout(idleTimer)
      clearTimeout(firstPullTimer)
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
      if (procRef && onData) procRef.stdout?.off?.("data", onData)
    }
    try {
      if (signal?.aborted) throw Object.assign(new Error("请求已被取消"), { name: "AbortError" })
      this.ensureProc()
      procRef = this.proc
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const armIdle = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(
          () => this.kill(new ApiError(`curl_cffi 传输空闲超时（${RAW_IDLE_MS}ms，没有收到任何响应字节）`, { status: 504, code: CODES.upstreamTimeout })),
          RAW_IDLE_MS,
        )
        idleTimer.unref?.()
      }
      onData = () => armIdle()
      procRef.stdout.on("data", onData)
      onAbort = () => {
        const reason = signal.reason
        this.kill(
          new ApiError(
            reason?.name === "TimeoutError" ? `等待上游超时：${reason?.message ?? ""}` : "请求已被取消",
            { status: reason?.name === "TimeoutError" ? 504 : 499, code: reason?.name === "TimeoutError" ? CODES.upstreamTimeout : CODES.invalidRequest },
          ),
        )
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      const handshakeTimer = setTimeout(() => {
        this.kill(new ApiError(`等待上游响应头超时（${timeoutMs}ms）`, { status: 504, code: CODES.upstreamTimeout }))
      }, timeoutMs)
      handshakeTimer.unref?.()
      let totalTimer = handshakeTimer
      armIdle()

      await writeLine(
        procRef.stdin,
        `${JSON.stringify({ id, url, method, headers, body, timeout: Math.ceil(timeoutMs / 1000), impersonate, proxy })}\n`,
      )
      const { line, rest } = await readLine(this.channel)
      let meta
      try {
        meta = JSON.parse(line)
      } catch {
        throw new Error(`curl_cffi 传输层元数据行异常：${line.slice(0, 200)}`)
      }
      if (meta.error) throw new Error(`curl_cffi 传输失败：${meta.error}`)
      // 握手完成：长流靠 idle watchdog + 外层 signal 控制，不再用固定总时长误杀连续输出。
      clearTimeout(totalTimer)
      totalTimer = undefined

      const channel = this.channel
      let pending = Buffer.from(rest)
      const endMarker = Buffer.from(`\n__END_${meta.id ?? id}__\n`)
      const self = this
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        cleanup()
        self.finishTask()
      }
      const stream = new ReadableStream({
        async pull(controller) {
          clearTimeout(firstPullTimer)
          firstPullTimer = undefined
          for (;;) {
            const index = pending.indexOf(endMarker)
            if (index >= 0) {
              if (index > 0) controller.enqueue(new Uint8Array(pending.subarray(0, index)))
              pending = pending.subarray(index + endMarker.length)
              controller.close()
              finish()
              return
            }
            const hold = Math.max(0, pending.length - (endMarker.length - 1))
            if (hold > 0) {
              controller.enqueue(new Uint8Array(pending.subarray(0, hold)))
              pending = pending.subarray(hold)
            }
            const chunk = await channel.read()
            if (!chunk) {
              if (channel.failure) {
                if (pending.length > 0) controller.enqueue(new Uint8Array(pending))
                controller.error(channel.failure)
                finish()
                return
              }
              if (pending.length > 0) {
                controller.enqueue(new Uint8Array(pending))
                pending = Buffer.alloc(0)
              }
              controller.close()
              finish()
              return
            }
            pending = Buffer.concat([pending, chunk])
          }
        },
        cancel() {
          if (finished) return
          finished = true
          cleanup()
          self.kill()
          self.finishTask()
        },
      })

      // 调用方拿到 Response 后一直不读 body 时，不能永久占住 busy；60s 后主动取消。
      firstPullTimer = setTimeout(() => {
        try {
          stream.cancel().catch?.(() => {})
        } catch {
          /* ignore */
        }
      }, RAW_IDLE_MS)
      firstPullTimer.unref?.()

      resolve({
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
      })
    } catch (error) {
      cleanup()
      this.kill()
      reject(signal?.aborted ? Object.assign(new Error("请求已被取消"), { name: "AbortError" }) : error)
      this.finishTask()
    }
  }
}

const workers = new Map() // proxyKey -> Worker

export async function cffiFetch({ url, method = "POST", headers, body, timeoutMs = 180_000, impersonate = "chrome136", proxy, signal } = {}) {
  const argv = await resolvePython()
  if (!argv) {
    throw new Error(
      "找不到可用的 python 解释器：duck.ai 的对话通道需要 Chrome 指纹传输，" +
        "请安装 python3 并执行 pip install curl_cffi（或设置 DUCKAI_PYTHON 指向解释器）。",
    )
  }
  const effProxy = proxy || effectiveProxy()
  let worker = workers.get(effProxy)
  if (!worker) {
    worker = new Worker(argv, effProxy)
    workers.set(effProxy, worker)
  }
  worker.argv = argv
  try {
    return await worker.request({ url, method, headers, body, timeoutMs, impersonate, proxy: effProxy, signal })
  } catch (error) {
    if (/curl_cffi|ENOENT|spawn/i.test(String(error?.message ?? error))) resolved = null
    throw error
  }
}

export function closeTransport() {
  for (const worker of workers.values()) worker.kill()
  workers.clear()
}

export const TRANSPORT_ARCH = "curl_cffi-persistent-worker-session-reuse"