// curl_cffi 持久 worker 传输：duck.ai 的 /chat 端点校验 TLS/H2 指纹，只有 Chrome 型指纹能稳定 200。
// 每个出口（proxy）一个常驻 python worker，进程内用 curl_cffi.Session 复用 TLS 连接：
// 省掉每请求的进程冷启动（~50ms）+ import curl_cffi（~250ms）+ 重新握手（~600–1000ms）。
// 协议：stdin 每行一个请求 JSON；stdout 先一行元数据，然后原始字节流，最后 __END_<id>__。
// 单个 worker 串行处理请求（busy 占住到流读完）；每个出口（proxy）一个 **worker 池**
// （POOL_SIZE=2，与 index.mjs auth.maxConcurrency=2 对齐）才有真并行 —— 第二十三轮实测
// 单 worker 时「并发 2」实为排队（1390/3394ms 串行）。空闲 30 分钟回收，dispose 时全部关闭。
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ApiError, CODES } from "./errors.mjs"
// impersonate 默认值必须与 context.UA 的大版本对齐（UA 是应用层自述，impersonate 决定 TLS/JA3
// + HTTP2 指纹，两者不同版本是风控最容易抓的特征）。单一来源，别在这里写死字符串。
import { IMPERSONATE } from "./context.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, "..", "bin", "transport.py")

const RAW_IDLE_MS = 60_000 // 传输层原始字节空闲上限（上游完全静默时及时断开）
// worker 空闲回收：5min→30min（第二十三轮）。实测冷启动罚时 300–400ms（spawn+import
// curl_cffi+TLS 握手），间歇使用场景每 5 分钟就要重付一次；一个常驻 python 实测 ~30MB，
// 保温 30 分钟的代价可忽略。回滚即改回 5 * 60_000。
const WORKER_IDLE_REAP_MS = 30 * 60_000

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

// 异步探测：命中的解释器永久缓存（路径极少变化）；**没命中**的结果只挡一小段时间。
// 早先只存 `{ argv: null }` 而不看它（短路条件是 `resolved?.argv`），等于负结果完全不缓存：
// 没装 curl_cffi 的机器上，每个请求都要把 candidates() 里的二十来个位置重新 spawn 一遍。
// 实测每次 ENOENT ~1ms、存在但 import 失败 ~150ms，最坏 ~20ms–3s/请求的纯浪费（第十二轮）。
const PYTHON_MISS_TTL_MS = 30_000
let resolved = null // { argv }
let resolving = null
let pythonMissUntil = 0 // 负缓存截止时间戳（0 = 没有负缓存）
let pythonMissTtlMs = PYTHON_MISS_TTL_MS
let probeImpl = probe // 仅测试注入：真实路径永远是下面的 probe()
let probeCalls = 0 // 仅测试观测：本次负缓存窗口内实际 spawn 了多少个候选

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

// 「依赖可能变了」时的唯一失效入口（cffiFetch 的 ENOENT/EPIPE 路径、测试复位）。
// 负缓存必须一起清：用户刚装好 python 却被旧负结果挡住 30 秒，是比省下 20ms 更糟的体验。
function invalidatePython() {
  resolved = null
  pythonMissUntil = 0
}

async function resolvePython() {
  if (resolved?.argv) return resolved.argv
  if (pythonMissUntil && Date.now() < pythonMissUntil) return null
  if (resolving) return resolving
  resolving = (async () => {
    for (const argv of candidates()) {
      probeCalls += 1
      if (await probeImpl(argv)) {
        resolved = { argv }
        pythonMissUntil = 0
        return argv
      }
    }
    resolved = { argv: null }
    pythonMissUntil = Date.now() + pythonMissTtlMs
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
    if (!chunk) {
      // 超时/取消的 kill 会带 ApiError(504/499)：保留原始 status/code，别误诊成「依赖缺失」。
      if (channel.failure) throw channel.failure
      throw new Error("curl_cffi 传输进程没有回应（确认已安装：pip install curl_cffi）")
    }
    buffer = Buffer.concat([buffer, chunk])
  }
}

function writeLine(stdin, text) {
  return new Promise((resolve, reject) => {
    stdin.write(text, (error) => (error ? reject(error) : resolve()))
  })
}

class Worker {
  constructor(argv, key, spawnImpl = spawn) {
    this.argv = argv
    this.key = key
    this.spawnImpl = spawnImpl
    this.proc = null
    this.channel = null
    this.queue = []
    this.busy = false
    this.dead = true
    this.closed = false
    this.reapTimer = null
  }

  ensureProc() {
    if (this.closed) throw new Error("curl_cffi 传输已关闭")
    if (this.proc && !this.dead) return
    const proc = this.spawnImpl(this.argv[0], [...this.argv.slice(1), "-u", SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // 管道 stdin 在无 PYTHONUTF8 的 zh-CN 机器上按 gbk 解码，会把 UTF-8 中文请求体解坏。
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    })
    // spawn 失败（ENOENT：解释器运行中被卸载 / 权限不足）时 Node 只在稍后异步派发 'error'，
    // 而 pid 此刻已是 undefined。不在这里同步判定，第一个请求会先撞上 write EPIPE 或
    // Cannot read properties of null（实测写坏解释器路径 → `write EPIPE`），消息里既没有
    // ENOENT 也没有「pip install curl_cffi」→ cffiFetch 的探测缓存不失效，用户永远看不到
    // 「请安装 python」这条清晰报错（第十一轮；第十轮只补了 channel.abort，是半个修复）。
    // 只对真实 spawn 判定：单元测试注入的假进程没有 pid 字段，不能因此被当成「起不来」。
    if (this.spawnImpl === spawn && !proc.pid) {
      this.dead = true
      proc.on?.("error", () => {}) // 稍后的 'error' 事件必须有人接，否则 uncaughtException
      throw new ApiError(
        `无法启动 curl_cffi 传输进程（${this.argv[0]}）：解释器不存在、不可执行或已被卸载。` +
          "请安装 python3 并执行 pip install curl_cffi（或用插件选项 python / 环境变量 DUCKAI_PYTHON 指定解释器路径）。",
        { status: 502, code: CODES.upstreamError, retryHint: "client-rejected" },
      )
    }
    // kill() 时正在提交的异步写会在 stdin 上派发 EOF/ECONNRESET；不挂监听就冒泡成 uncaughtException 崩宿主。
    proc.stdin?.on("error", () => {})
    proc.stderr?.on("error", () => {})
    proc.on("error", (error) => {
      this.dead = true
      // spawn 失败（ENOENT：解释器运行中被卸载）时 Node 不派发 exit，runTask 收到的只有
      // stdin 为 null 的 TypeError —— 消息不含 ENOENT，探测缓存永不清 → 每个请求白 spawn 一次、
      // 永远得不到「请安装 python」的清晰报错。把错误落到 channel.failure 走正规路径（第十轮）。
      this.channel?.abort(error)
    })
    proc.stderr?.resume?.()
    const channel = channelOf(proc.stdout)
    proc.on("exit", (code, exitSignal) => {
      // dead 只能由「当前这一份 proc」的 exit 置位：重建进程后旧 proc 的 exit 事件仍会异步到达，
      // 早先无条件 this.dead = true 会把健康的新 worker 标成死的（下面 this.proc/this.channel
      // 的清理早就有归属判定，dead 这一行漏了）。
      if (this.proc === proc) this.dead = true
      // 进程自然/外部死亡（curl_cffi C 层崩溃、OOM、外部 taskkill）只触发 stdout end：
      // 残余 pending 会被当成完整正文收尾成「截断的 200」。非零退出直接给 channel 打失败原因。
      if (this.channel === channel && code !== 0 && channel.failure == null) {
        channel.abort(
          new ApiError(`curl_cffi 传输进程异常退出（code=${code ?? "null"} signal=${exitSignal ?? "-"}）`, {
            status: 502,
            code: CODES.upstreamError,
          }),
        )
      }
      if (this.proc === proc) {
        this.proc = null
        this.channel = null
      }
    })
    this.proc = proc
    this.channel = channel
    this.dead = false
    // 注意：这里绝不重置 this.busy。busy 只由 pump()/finishTask() 管理——
    // 重建进程时清 busy 会让第二个请求在第一个还挂在 writeLine/readLine 时并发跑，
    // 两个任务共用一条 stdin/stdout 且 channelOf 只有一个 wake 槽 → 响应串线 + 永久丢唤醒。
  }

  kill(reason = new Error("worker killed")) {
    this.dead = true
    // 先摘掉 proc/channel 引用再 kill：进程 exit 事件是同步派发的，
    // 否则 exit 处理器会用通用原因覆盖掉本次的 499/504 ApiError。
    const channel = this.channel
    const proc = this.proc
    this.proc = null
    this.channel = null
    channel?.abort(reason)
    try {
      proc?.kill?.()
    } catch {
      /* ignore */
    }
    clearTimeout(this.reapTimer)
    this.reapTimer = null
  }

  request(params) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("curl_cffi 传输已关闭"))
        return
      }
      this.queue.push({ params, resolve, reject })
      this.pump()
    })
  }

  drain(error) {
    const queued = this.queue.splice(0)
    for (const task of queued) task.reject(error)
  }

  pump() {
    if (this.closed) {
      this.drain(new Error("curl_cffi 传输已关闭"))
      return
    }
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
    if (this.closed) {
      this.drain(new Error("curl_cffi 传输已关闭"))
      return
    }
    this.pump()
  }

  // dispose 语义：关掉后既不 respawn，也不让排队任务在「未跟踪」的新 worker 上偷偷跑完。
  close() {
    this.closed = true
    this.drain(new Error("curl_cffi 传输已关闭"))
    this.kill()
  }

  async runTask(task) {
    const { params, resolve, reject } = task
    const { url, method = "POST", headers, body, timeoutMs = 180_000, impersonate = IMPERSONATE, proxy, signal } = params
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
      // 必须赋给外层 totalTimer：早先用 let 新建内层同名变量，cleanup() 清的永远是 undefined，
      // 于是握手前失败（meta.error / readLine / writeLine / abort）泄漏的定时器会在 timeoutMs 后
      // kill() 掉此时正在服务下一个请求的 worker。
      totalTimer = handshakeTimer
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
        throw new ApiError(`curl_cffi 传输层元数据行异常：${line.slice(0, 200)}`, {
          status: 502,
          code: CODES.upstreamError,
        })
      }
      // 串线判定：channelOf 只有一个 wake 槽，一旦上一个任务的残余 meta 行落到这里，
      // 就会把别人的响应当自己的收尾（上面 L232 的注释正是在防这件事，但只有「不重置 busy」
      // 一道防线）。meta.id 对不上直接失败，比静默串线好得多。
      if (meta.id != null && String(meta.id) !== String(id)) {
        throw new ApiError(`curl_cffi 传输层响应串线：请求 id=${id}，收到 meta.id=${meta.id}`, {
          status: 502,
          code: CODES.upstreamError,
        })
      }
      if (meta.error) {
        // 早先这里 throw new Error(...) → asApiError 归成 502 internal_error「插件内部错误」，
        // 把上游/网络问题（超时、代理拒绝、DNS）算成插件自己的 bug；skill A1 要求分类正确，
        // 网关才知道该不该重试、该不该换线路。
        const text = String(meta.error)
        const timedOut = /timed?\s*out|timeout|读超时|连接超时/i.test(text)
        const transportError = new ApiError(`curl_cffi 传输失败：${text.slice(0, 300)}`, {
          status: timedOut ? 504 : 502,
          code: timedOut ? CODES.upstreamTimeout : CODES.upstreamError,
          retryHint: timedOut ? "upstream" : "",
        })
        // worker 进程与 curl_cffi 会话都还健康（python 只是把这一次请求的失败如实报上来），
        // 别让外层 catch 连坐杀掉它 —— 见 catch 里的 keepWorker 判定。
        transportError.keepWorker = true
        throw transportError
      }
      // 握手完成：长流靠 idle watchdog + 外层 signal 控制，不再用固定总时长误杀连续输出。
      clearTimeout(totalTimer)
      totalTimer = undefined

      const channel = this.channel
      if (!channel) throw new Error("curl_cffi 传输通道已关闭")
      let pending = Buffer.from(rest)
      const endMarker = Buffer.from(`\n__END_${meta.id ?? id}__\n`)
      const self = this
      let finished = false
      let sawEndMarker = false
      const finish = () => {
        if (finished) return
        finished = true
        cleanup()
        self.finishTask()
      }
      const failStream = (controller, error) => {
        if (pending.length > 0) {
          try {
            controller.enqueue(new Uint8Array(pending))
          } catch {
            /* 已关闭/已出错 */
          }
          pending = Buffer.alloc(0)
        }
        try {
          controller.error(error)
        } catch {
          /* ignore */
        }
        // 帧协议已错位或进程已死：丢掉这个 worker，别让下一个请求接着读脏缓冲。
        self.kill(error)
        finish()
      }
      const stream = new ReadableStream({
        async pull(controller) {
          clearTimeout(firstPullTimer)
          firstPullTimer = undefined
          try {
            for (;;) {
              const index = pending.indexOf(endMarker)
              if (index >= 0) {
                if (index > 0) controller.enqueue(new Uint8Array(pending.subarray(0, index)))
                pending = pending.subarray(index + endMarker.length)
                sawEndMarker = true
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
                  failStream(controller, channel.failure)
                  return
                }
                if (pending.length > 0) {
                  controller.enqueue(new Uint8Array(pending))
                  pending = Buffer.alloc(0)
                }
                // 进程正常收尾但没写出 __END_<id>__：这是截断，不能当完整 200 交给调用方。
                if (!sawEndMarker) {
                  failStream(
                    controller,
                    new ApiError("curl_cffi 传输提前结束（缺少响应终止标记），正文被截断", {
                      status: 502,
                      code: CODES.upstreamError,
                    }),
                  )
                  return
                }
                controller.close()
                finish()
                return
              }
              pending = Buffer.concat([pending, chunk])
            }
          } catch (error) {
            // pull 里任何异常（channel 被置 null 的 TypeError 等）都必须收尾，
            // 否则 finishTask 永不执行 → busy 永久 true → 该出口后续请求全部排队挂死。
            failStream(controller, error)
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
        const reason = new ApiError(`响应体长时间未被读取（${RAW_IDLE_MS}ms），已释放传输通道`, {
          status: 504,
          code: CODES.upstreamTimeout,
        })
        // 流被 getReader() 锁定后 stream.cancel() 会 reject(TypeError)，
        // 早先被 catch 吞掉 → busy 永挂、该出口后续请求全排队。锁定时改为让 pull 以错误收尾。
        try {
          if (!stream.locked) stream.cancel(reason).catch?.(() => {})
          else channel.abort(reason)
        } catch {
          channel.abort(reason)
        }
        if (!finished) {
          finished = true
          cleanup()
          self.kill(reason)
          self.finishTask()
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
      // 不是所有失败都该连坐杀掉 worker：meta.error 那一类（上游 429/418、代理拒绝、DNS、
      // 连接被重置）发生在 python 侧的「本次请求」上，进程与 curl_cffi 会话都还健康。早先这里
      // 无条件 this.kill(error) → 每撞一次 429 都要重新付出 worker 冷启（进程启动 + 会话重建），
      // 而限流是 duck.ai 的常态。只有传输层真坏了（串线、通道关闭、写不进 stdin、空闲超时、
      // 取消）才杀。keepWorker 由抛错点自己声明。
      if (!error?.keepWorker) this.kill(error)
      // 取消要按 499/504 分类（与 relay.mjs 的 cancelErrorOf 同一规则）：早先一律
      // Object.assign(new Error("请求已被取消"), { name: "AbortError" }) → asApiError 看到
      // AbortError 就归成 504「等待上游超时」，用户主动点停止被记成上游超时，网关还可能重试。
      // skill §4：499 是用户取消，别当失败；反之真超时不能被记成取消。
      if (signal?.aborted) {
        const reason = signal.reason
        reject(
          reason?.name === "TimeoutError"
            ? new ApiError(`等待上游超时：${String(reason?.message ?? "").slice(0, 160)}`, {
                status: 504,
                code: CODES.upstreamTimeout,
              })
            : new ApiError("请求已被取消", { status: 499, code: CODES.invalidRequest }),
        )
      } else {
        reject(error)
      }
      this.finishTask()
    }
  }
}

// 每出口 worker 池上限。与 index.mjs auth.maxConcurrency 同步改：单改宿主并发而池仍为 1
// 只会把并行变成排队（worker.busy 占住到流读完）。挑战链 mutex 保证协议正确性不受并行影响。
const POOL_SIZE = 2
const workers = new Map() // proxyKey -> Worker[]

// 池内调度：优先空闲 worker；池未满且全忙 → 新建；全忙且满 → 排队最短的。
// 只剔除 closed（显式关闭）的 worker：dead 但未被 close 的（空闲回收/崩溃）由
// ensureProc 在下次请求时原地 respawn，对象仍可复用。
function pickWorker(pool, argv, effProxy) {
  for (let i = pool.length - 1; i >= 0; i--) {
    if (pool[i].closed) pool.splice(i, 1)
  }
  const idle = pool.find((w) => !w.busy && w.queue.length === 0)
  if (idle) return idle
  if (pool.length < POOL_SIZE) {
    const worker = new Worker(argv, effProxy)
    pool.push(worker)
    return worker
  }
  let best = pool[0]
  for (const w of pool) {
    if (w.queue.length < best.queue.length) best = w
  }
  return best
}

export async function cffiFetch({ url, method = "POST", headers, body, timeoutMs = 180_000, impersonate = IMPERSONATE, proxy, signal } = {}) {
  const argv = await resolvePython()
  if (!argv) {
    // BUG #272：早先是裸 Error（无 status）→ errorResponseOf 回落 index.mjs 的 503
    // upstream_unavailable，宿主网关把它当「上游临时故障」指数退避重试（实测 again
    // 1000→2000→4000→8000→16000，白烧 ~31s），而解释器缺失是确定性本地配置错误，
    // 且 PYTHON_MISS_TTL_MS=30s 负缓存窗口内每次重试都必然同样失败。
    // 502 + client-rejected：网关只对 503 退避（同日 502 共 21 次、again 全空），
    // 语义也更准 —— 不是上游不可用，是本机环境不满足，装好 python 立刻就好。
    throw new ApiError(
      "找不到可用的 python 解释器：duck.ai 的对话通道需要 Chrome 指纹传输，" +
        "请安装 python3 并执行 pip install curl_cffi（或设置 DUCKAI_PYTHON 指向解释器）。",
      { status: 502, code: CODES.upstreamError, retryHint: "client-rejected" },
    )
  }
  const effProxy = proxy || effectiveProxy()
  let pool = workers.get(effProxy)
  if (!pool) {
    pool = []
    workers.set(effProxy, pool)
  }
  const worker = pickWorker(pool, argv, effProxy)
  worker.argv = argv
  try {
    return await worker.request({ url, method, headers, body, timeoutMs, impersonate, proxy: effProxy, signal })
  } catch (error) {
    // 只有「解释器/依赖真的不可用」才清缓存重探；上游超时消息里也含 curl_cffi 字样，
    // 早先的正则会把每次 504 都当成依赖缺失 → 下个请求重新探测解释器（性能抖动）。
    // EPIPE / spawn 类写失败同属「进程根本没起来」，一并重探（第十一轮）。
    if (
      error?.code === "ENOENT" ||
      error?.code === "EPIPE" ||
      /ENOENT|EPIPE|spawn|找不到可用的 python|pip install curl_cffi/i.test(String(error?.message ?? error))
    ) {
      // 负缓存一起清：依赖刚被装上/修好时下一个请求就该重探，不许被旧负结果挡住（第十二轮）。
      invalidatePython()
    }
    throw error
  }
}

export function closeTransport() {
  // 排队中的任务必须被拒绝、且不允许在旧 Worker 上 respawn 出「未跟踪」的 python 进程。
  for (const pool of workers.values()) {
    for (const worker of pool) worker.close()
  }
  workers.clear()
}

export const TRANSPORT_ARCH = "curl_cffi-persistent-worker-session-reuse"

// 离线回归测试注入假进程用（正常路径永远走 node:child_process 的 spawn）。
// pythonProbe 三件套（setProbe/state/reset）只服务「负缓存」回归，生产路径不碰。
export const __testables = {
  Worker,
  channelOf,
  readLine,
  SCRIPT,
  resolvePython,
  pickWorker,
  POOL_SIZE,
  pools: workers,
  pythonProbe: {
    setImpl: (fn) => {
      probeImpl = typeof fn === "function" ? fn : probe
    },
    setMissTtl: (ms) => {
      pythonMissTtlMs = Number(ms) > 0 ? Number(ms) : PYTHON_MISS_TTL_MS
    },
    reset: () => {
      invalidatePython()
      pythonMissTtlMs = PYTHON_MISS_TTL_MS
      probeCalls = 0
      probeImpl = probe
    },
    state: () => ({ resolved: resolved?.argv ?? null, missUntil: pythonMissUntil, calls: probeCalls }),
  },
}