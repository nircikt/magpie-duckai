// 传输层离线回归：用假 python 进程覆盖并发串线、定时器泄漏、截断 200、busy 卡死、dispose 语义。
// 不 spawn 真解释器、不发任何网络请求。
import assert from "node:assert/strict"
import test from "node:test"
import { EventEmitter } from "node:events"
import { Readable, Writable } from "node:stream"

import { __testables } from "../src/cffi-transport.mjs"

const { Worker } = __testables

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// runTask 里有多个 await（writeLine/readLine），单次 setImmediate 不够���多轮宏任务把微任务队列冲干净。
async function flush(times = 8) {
  for (let i = 0; i < times; i++) await sleep(0)
}

function fakeProc() {
  const proc = new EventEmitter()
  proc.stdout = new Readable({ read() {} })
  proc.stderr = new Readable({ read() {} })
  proc.writes = []
  proc.stdin = new Writable({
    write(chunk, _encoding, callback) {
      proc.writes.push(String(chunk))
      callback()
    },
  })
  proc.killed = false
  proc.kill = () => {
    proc.killed = true
    proc.emit("exit", null, "SIGTERM")
  }
  proc.requestId = () => (proc.writes.length ? JSON.parse(proc.writes[proc.writes.length - 1]).id : "")
  proc.sendMeta = (id, status = 200) => proc.stdout.push(`${JSON.stringify({ id, status, headers: {} })}\n`)
  proc.respond = (id, body) => {
    proc.sendMeta(id)
    proc.stdout.push(body)
    proc.stdout.push(`\n__END_${id}__\n`)
  }
  return proc
}

function spawnRecorder() {
  const procs = []
  return [procs, () => {
    const proc = fakeProc()
    procs.push(proc)
    return proc
  }]
}

test("并发两个请求被串行化：ensureProc 不再重置 busy（回归：响应串线 + 永久丢唤醒）", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const first = worker.request({ url: "https://duck.ai/one" })
  const second = worker.request({ url: "https://duck.ai/two" })
  await flush()

  assert.equal(procs.length, 1, "只允许一个常驻进程")
  assert.equal(procs[0].writes.length, 1, "第二个请求必须排队，不能同时往同一条 stdin 写")

  procs[0].respond(procs[0].requestId(), "BODY-ONE")
  const responseOne = await first
  assert.equal(await responseOne.text(), "BODY-ONE")

  await flush()
  assert.equal(procs[0].writes.length, 2, "前一个完成后才轮到第二个")
  procs[0].respond(procs[0].requestId(), "BODY-TWO")
  const responseTwo = await second
  assert.equal(await responseTwo.text(), "BODY-TWO")
})

test("上游静默时握手超时保留 504/超时语义（回归：被误报成 pip install curl_cffi）", async () => {
  const [, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const error = await worker.request({ url: "https://duck.ai/silent", timeoutMs: 60 }).then(
    () => null,
    (thrown) => thrown,
  )
  assert.ok(error, "静默上游必须失败而不是挂死")
  assert.equal(error.status, 504, `实际消息：${error?.message}`)
  assert.match(String(error.message), /超时/)
})

test("握手前失败不泄漏定时器误杀下一个请求（回归：内层 let totalTimer 遮蔽）", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const crashed = worker.request({ url: "https://duck.ai/crash", timeoutMs: 250 })
  await flush()
  procs[0].emit("exit", 1, null)
  await assert.rejects(() => crashed, /异常退出|没有回应|超时/)

  const next = worker.request({ url: "https://duck.ai/slow", timeoutMs: 30_000 })
  await flush()
  assert.equal(procs.length, 2, "失败后应重建进程")
  await sleep(380) // 越过第一个请求的 250ms 握手窗口
  assert.equal(procs[1].killed, false, "第一个请求泄漏的定时器杀掉了第二个请求的进程")

  procs[1].respond(procs[1].requestId(), "OK")
  const response = await next
  assert.equal(await response.text(), "OK")
})

test("进程中途崩溃 → 报错而不是截断的 200，且 busy 被释放（回归：静默截断 + 排队挂死）", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const pending = worker.request({ url: "https://duck.ai/stream" })
  await flush()
  const id = procs[0].requestId()
  procs[0].sendMeta(id)
  procs[0].stdout.push("data: partial\n\n")
  const response = await pending
  const reader = response.body.getReader()
  // 先挂上 read（pull 正卡在等上游字节），再让进程崩溃：顺序反了会自己等自己。
  const drained = (async () => {
    const seen = []
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      seen.push(Buffer.from(value).toString("utf8"))
    }
    return seen.join("")
  })()
  await sleep(10)
  procs[0].emit("exit", 3, null)
  await assert.rejects(() => drained, /异常退出|截断/)
  await flush()
  assert.equal(worker.busy, false, "失败后必须释放 busy，否则该出口后续请求全部排队挂死")
})

test("进程干净退出但缺 END 标记 → 判截断而不是完整 200", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const pending = worker.request({ url: "https://duck.ai/stream" })
  await flush()
  const id = procs[0].requestId()
  procs[0].sendMeta(id)
  procs[0].stdout.push("data: half\n\n")
  const response = await pending
  procs[0].stdout.push(null) // EOF，但没有 __END_<id>__
  procs[0].emit("exit", 0, null)
  await assert.rejects(() => response.text(), /截断/)
  await flush()
  assert.equal(worker.busy, false)
})

test("kill 时 stdin/stderr 的写入错误不会冒泡成 uncaughtException（回归：崩宿主）", async () => {
  const uncaught = []
  const onUncaught = (error) => uncaught.push(error)
  process.on("uncaughtException", onUncaught)
  try {
    const [procs, spawnImpl] = spawnRecorder()
    const worker = new Worker(["fake-python"], "key", spawnImpl)
    const pending = worker.request({ url: "https://duck.ai/a" })
    await flush()
    procs[0].stdin.emit("error", Object.assign(new Error("write EOF"), { code: "EOF" }))
    procs[0].stderr.emit("error", Object.assign(new Error("read ECONNRESET")))
    worker.kill()
    await pending.catch(() => {})
    await sleep(30)
    assert.deepEqual(uncaught, [], `未捕获异常：${uncaught.map((e) => e?.message).join(" | ")}`)
  } finally {
    process.off("uncaughtException", onUncaught)
  }
})

test("close() 拒绝排队任务且不再 respawn（回归：dispose 后任务在未跟踪的新 worker 上跑完）", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const running = worker.request({ url: "https://duck.ai/a" })
  const queued = worker.request({ url: "https://duck.ai/b" })
  await flush()
  worker.close()
  await assert.rejects(() => queued, /已关闭/)
  await running.catch(() => {})
  await flush()
  assert.equal(procs.length, 1, "close 之后不允许再 spawn 出未跟踪的进程")
  await assert.rejects(() => worker.request({ url: "https://duck.ai/c" }), /已关闭/)
})

test("调用方拿到 body 却一个字节都不读：通道仍会被释放，busy 不永久占住", async () => {
  const [procs, spawnImpl] = spawnRecorder()
  const worker = new Worker(["fake-python"], "key", spawnImpl)
  const pending = worker.request({ url: "https://duck.ai/unread" })
  await flush()
  procs[0].respond(procs[0].requestId(), "BODY")
  const response = await pending
  // ReadableStream 构造即 eager pull：即便调用方只 getReader() 从不 read，
  // 上游写完 END 标记后 finish() 也会跑，busy 必须归位（早先 stream.cancel() 对 locked 流
  // 抛 TypeError 被吞掉 → busy 永挂、该出口后续请求全排队）。
  const reader = response.body.getReader()
  assert.ok(reader)
  await flush()
  assert.equal(worker.busy, false, "流读完后 busy 必须释放")
  // 下一个请求能立刻排上，不被前一个卡死
  const next = worker.request({ url: "https://duck.ai/next" })
  await flush()
  assert.equal(procs[0].writes.length, 2)
  procs[0].respond(procs[0].requestId(), "NEXT")
  assert.equal(await (await next).text(), "NEXT")
})
