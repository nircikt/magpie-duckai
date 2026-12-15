import assert from "node:assert/strict"
import test from "node:test"
import { normalizeClientTools, parseToolCall, toolCallJsonResponse, toolCallSseResponse, toolInstruction } from "../src/toolbridge.mjs"
import { buildHistory } from "../src/history.mjs"

const tools = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a local file",
      parameters: {
        type: "object",
        properties: { file_path: { type: "string", description: "Path to the file" } },
        required: ["file_path"],
        additionalProperties: false,
      },
    },
  },
]

test("tool instructions include host schemas and explain tool-result continuation", () => {
  const note = toolInstruction(tools)
  assert.match(note, /Magpie 执行/)
  assert.match(note, /工具结果后继续/)
  assert.match(note, /file_path/)
  assert.deepEqual(normalizeClientTools(tools)[0].required, ["file_path"])
})

test("tool parser only accepts one allow-listed call with schema-valid arguments", () => {
  assert.deepEqual(parseToolCall('{"tool":"read","args":{"file_path":"D:/notes.txt"}}', tools), [
    { tool: "read", args: { file_path: "D:/notes.txt" } },
  ])
  assert.deepEqual(parseToolCall('```json\n{"tool":"read","args":{"file_path":"D:/notes.txt"}}\n```', tools), [
    { tool: "read", args: { file_path: "D:/notes.txt" } },
  ])
  assert.equal(parseToolCall('{"tool":"shell","args":{"command":"Remove-Item *"}}', tools), null)
  assert.equal(parseToolCall('{"tool":"read","args":{"path":"D:/notes.txt"}}', tools), null)
  assert.equal(parseToolCall('Example: {"tool":"read","args":{"file_path":"x"}}', tools), null)
  assert.equal(parseToolCall('{"tool":"read","args":{"file_path":"x","unexpected":true}}', tools), null)
  assert.deepEqual(parseToolCall('好的，先读文件：\n```json\n{"tool":"read","args":{"file_path":"D:/notes.txt"}}\n```', tools), [
    { tool: "read", args: { file_path: "D:/notes.txt" } },
  ])
  assert.equal(parseToolCall('```json\n{"tool":"read","args":{"file_path":"a"}}\n```\n```json\n{"tool":"read","args":{"file_path":"b"}}\n```', tools), null)
})

test("core file tools survive truncation and unknown tools are dropped", () => {
  const many = [
    { type: "function", function: { name: "mcp__zzz__one", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "mcp__zzz__two", parameters: { type: "object", properties: {} } } },
    ...tools,
  ]
  const names = normalizeClientTools(many, { maxTools: 2 }).map((tool) => tool.name)
  assert.deepEqual(names, ["read", "mcp__zzz__one"])
})

test("tool calls use OpenAI JSON and SSE response shapes", async () => {
  const args = { model: "duckai/gpt-6-luna", action: [{ tool: "read", args: { file_path: "D:/notes.txt" } }] }
  const json = await toolCallJsonResponse(args).json()
  assert.equal(json.choices[0].finish_reason, "tool_calls")
  assert.equal(json.choices[0].message.tool_calls[0].function.name, "read")
  assert.deepEqual(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments), { file_path: "D:/notes.txt" })

  const sse = await toolCallSseResponse(args).text()
  assert.match(sse, /"finish_reason":"tool_calls"/)
  assert.match(sse, /"function"/)
  assert.match(sse, /data: \[DONE\]/)
})

test("history retains current task, earlier turns and tool results instead of dropping them", () => {
  const { history } = buildHistory([
    { role: "system", content: "保留这些规则" },
    { role: "user", content: "先检查项目" },
    { role: "assistant", content: "我会先检查目录。" },
    { role: "assistant", tool_calls: [{ function: { name: "read", arguments: '{"file_path":"D:/a.txt"}' } }] },
    { role: "tool", name: "read", content: "文件正文" },
    { role: "user", content: "现在总结刚才读到的内容" },
  ])
  const text = JSON.stringify(history)
  assert.match(text, /保留这些规则/)
  assert.match(text, /先检查项目/)
  assert.match(text, /助手：我会先检查目录/)
  assert.match(text, /调用工具 read/)
  assert.match(text, /工具结果\] read/)
  assert.match(text, /文件正文/)
  assert.match(text, /现在总结刚才读到的内容/)
  assert.ok(history.every((message) => message.role === "user"))
})

test("tool rules do not displace the latest user request", () => {
  const note = toolInstruction(tools, { maxChars: 5_000 })
  const { history } = buildHistory([
    { role: "user", content: "第一步：看配置文件" },
    { role: "assistant", content: "收到。" },
    { role: "user", content: "现在把刚才说的配置改掉" },
    { role: "system", content: note },
  ])
  const text = JSON.stringify(history)
  assert.match(text, /现在把刚才说的配置改掉/)
  assert.match(text, /Magpie 工具调用规则/)
  assert.match(text, /第一步：看配置文件/)
  assert.match(text, /助手：收到/)
})
