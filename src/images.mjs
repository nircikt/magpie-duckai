// /images/generations 的请求校验与响应组装。
import { IMAGE_MODEL_ID } from "./context.mjs"
import { ApiError, CODES } from "./errors.mjs"

const SIZES = new Set(["auto", "1024x1024", "1024x1536", "1536x1024"])

export function readImageRequest(body) {
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : ""
  if (!prompt) throw new ApiError("images/generations 需要非空的 prompt", { status: 400, code: CODES.invalidRequest })

  const count = body?.n === undefined || body?.n === null ? 1 : Number(body.n)
  if (!Number.isInteger(count) || count < 1) {
    throw new ApiError(`n 必须是正整数，收到 ${String(body?.n)}`, { status: 400, code: CODES.invalidRequest })
  }
  if (count > 1) {
    throw new ApiError("上游每个回合只回一张图；需要多张请发多次请求", { status: 400, code: CODES.invalidRequest })
  }

  const size = body?.size === undefined || body?.size === null ? "auto" : String(body.size)
  if (!SIZES.has(size)) {
    throw new ApiError(`size 只接受 auto，收到 ${size}`, {
      status: 400,
      code: CODES.invalidRequest,
    })
  }
  if (size !== "auto") {
    throw new ApiError("Duck.ai 上游不接受尺寸参数，请省略 size 或用 auto（回包里的 size 是上游实际尺寸）", {
      status: 400,
      code: CODES.invalidRequest,
    })
  }

  const format = body?.response_format === undefined || body?.response_format === null ? "b64_json" : String(body.response_format)
  if (format !== "b64_json") {
    throw new ApiError("上游只回 base64，response_format 请写 b64_json 或省略", { status: 400, code: CODES.invalidRequest })
  }

  const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : IMAGE_MODEL_ID
  return { prompt, model: model.replace(/^duckai\//, ""), size }
}

export function imageHistoryOf(prompt) {
  return [{ role: "user", content: [{ type: "text", text: String(prompt) }] }]
}

export function imageResponseBody({ created, images, prompt }) {
  const data = images.map((image) => {
    const entry = { b64_json: image.base64 }
    const format = String(image.format || "").toLowerCase()
    if (format) entry.mime_type = format === "jpg" ? "image/jpeg" : `image/${format}`
    if (image.width && image.height) entry.size = `${image.width}x${image.height}`
    if (image.title || prompt) entry.revised_prompt = image.title || prompt
    return entry
  })
  return { created, data }
}
