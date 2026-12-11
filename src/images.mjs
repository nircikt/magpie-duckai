// /images/generations 的请求校验与响应组装。
import { IMAGE_MODEL_ID, MAX_MESSAGE_CHARS } from "./context.mjs"
import { ApiError, CODES } from "./errors.mjs"
import { clipText } from "./history.mjs"

export function readImageRequest(body) {
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : ""
  if (!prompt) throw new ApiError("images/generations 需要非空的 prompt", { status: 400, code: CODES.invalidRequest })

  // n 只收整数 number：Number("1")/Number(true)/Number([1]) 都是 1，早先宽松转换把
  // n:true、n:[1] 当 n=1 接受，n:[2] 又报「收到 2」（第十一轮）。
  const rawCount = body?.n
  if (rawCount !== undefined && rawCount !== null && (typeof rawCount !== "number" || !Number.isInteger(rawCount))) {
    throw new ApiError(`n 必须是正整数，收到 ${JSON.stringify(rawCount)}`, { status: 400, code: CODES.invalidRequest })
  }
  const count = rawCount ?? 1
  if (!Number.isInteger(count) || count < 1) {
    throw new ApiError(`n 必须是正整数，收到 ${String(body?.n)}`, { status: 400, code: CODES.invalidRequest })
  }
  if (count > 1) {
    throw new ApiError("上游每个回合只回一张图；需要多张请发多次请求", { status: 400, code: CODES.invalidRequest })
  }

  // size：上游只接受「不给尺寸」，回包 data[].size 由我们按字节头实测真实像素（见 imageResponseBody）。
  // 早先这里挂着一个 4 元素白名单 SIZES + 两条各自可达的 400：写 "1024x1024" 先过白名单、
  // 再撞第二条，两条文案还互相矛盾（"只接受 auto" vs "请省略 size 或用 auto"），
  // 白名单本身永远不可能放行任何非 auto 值 —— 纯装饰。合成一条判据。
  const size = body?.size === undefined || body?.size === null ? "auto" : String(body.size).trim().toLowerCase()
  if (size !== "auto") {
    throw new ApiError(
      `上游不接受尺寸参数（收到 size=${size}）：请省略 size 或写 auto，回包 data[].size 是实测真实像素`,
      { status: 400, code: CODES.invalidRequest },
    )
  }

  const format = body?.response_format === undefined || body?.response_format === null ? "b64_json" : String(body.response_format)
  if (format !== "b64_json") {
    throw new ApiError("上游只回 base64，response_format 请写 b64_json 或省略", { status: 400, code: CODES.invalidRequest })
  }

  const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : IMAGE_MODEL_ID
  // 与对话路径 definitionFor 同一套前缀归一化（大小写不敏感、duckai/duck.ai/duckduckgo 都剥）：
  // 早先只剥小写 /^duckai\//，客户端写 "DUCKAI/gpt-image-2-5" 会残留前缀 → relayImage 404，
  // 而同一客户端写 "DUCKAI/gpt-6-luna" 走对话却正常（第十九轮实测不一致）。
  return { prompt, model: model.replace(/^(?:duckai|duck\.ai|duckduckgo)\//i, ""), size }
}

// 生图 prompt 与对话同一套输入预算：上游对生图输入同样有 ~20000 字符的单条上限
// （第十七轮实测：中文 19500→200、20000→400 ERR_INPUT_LIMIT；ASCII 30000→400），
// 而对话路径 buildHistory→trimParts 会夹到 MAX_MESSAGE_CHARS=19000 后成功。
// 早先这里原样透传 String(prompt)：客户端把整段会话塞进 prompt（长文生图很常见）就必然
// 400「上游拒收这段输入：ERR_INPUT_LIMIT」，文案不说上限也不说怎么办。与对话同源夹取：
// clipText 保头 55% + 尾 45%（尾部常是「扁平图标/极简风」这类关键风格指令，不能只留头）。
export function imageHistoryOf(prompt) {
  return [{ role: "user", content: [{ type: "text", text: clipText(String(prompt), MAX_MESSAGE_CHARS) }] }]
}

// 从 base64 头解出**真实像素**。上游图像帧不总带 width/height（第七轮：那时 data[].size 直接
// 缺席，客户端无从排版），而带的时候给的是**标称值**（第十六轮实测 7/7 帧写 1024x1024，JPEG 真实
// 像素 1254x1254，PIL 复核一致）—— 所以回包尺寸一律以这里解析出的实测值为准，帧值只在解不出时兜底。
// 只读前 256KB base64（头部信息全在最前面），解不出就返回 null，绝不影响图像本身。
export function imageSizeOf(base64) {
  try {
    const buf = Buffer.from(String(base64 ?? "").slice(0, 262_144), "base64")
    if (buf.length < 24) return null
    // PNG：8 字节签名 + IHDR（4B 长度 + "IHDR" + w4 + h4，均 BE）
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: "png" }
    }
    // GIF："GIF87a"/"GIF89a" + w2 + h2（LE）
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), format: "gif" }
    }
    // BMP："BM"，宽高位置取决于 DIB 头长度（偏移 14）：BITMAPCOREHEADER(12) 是 2 字节 LE @18/@20，
    // BITMAPINFOHEADER(40)+ 才是 4 字节 LE @18/@22。早先不分头型一律读 4 字节，CORE 头会解出
    // width|planes<<16 这样的垃圾值而不是 null（第十轮）。
    if (buf[0] === 0x42 && buf[1] === 0x4d) {
      const dibSize = buf.readUInt32LE(14)
      if (dibSize === 12) {
        if (buf.length < 26) return null
        return { width: buf.readUInt16LE(18), height: Math.abs(buf.readInt16LE(20)), format: "bmp" }
      }
      if (buf.length < 26) return null
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)), format: "bmp" }
    }
    // WebP："RIFF" + 4B 长度 + "WEBP" + fourcc
    if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
      const fourcc = buf.toString("ascii", 12, 16)
      if (fourcc === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3), format: "webp" }
      if (fourcc === "VP8L") {
        const bits = buf.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: "webp" }
      }
      if (fourcc === "VP8 ") {
        // 有损帧：3B frame tag + 同步码 9D 0A 2A + w2 + h2（各取低 14 位）
        let i = 20
        while (i + 10 < buf.length && !(buf[i] === 0x9d && buf[i + 1] === 0x0a && buf[i + 2] === 0x2a)) i += 1
        if (i + 10 < buf.length) {
          return { width: buf.readUInt16LE(i + 3) & 0x3fff, height: buf.readUInt16LE(i + 5) & 0x3fff, format: "webp" }
        }
      }
      return null
    }
    // JPEG：FF D8 之后扫 SOFn（C0–CF，排除 DHT=C4 / JPG=C8 / DAC=CC）
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue }
        const marker = buf[i + 1]
        if (marker === 0xff) { i += 1; continue } // 填充字节
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue } // 无长度段
        const len = buf.readUInt16BE(i + 2)
        if (len < 2) return null
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), format: "jpg" }
        }
        i += 2 + len
      }
      return null
    }
  } catch {
    /* 解码失败就不给 size，图像照常返回 */
  }
  return null
}

export function imageResponseBody({ created, images, prompt }) {
  const data = images.map((image) => {
    const entry = { b64_json: image.base64 }
    // 尺寸一律以**字节头实测**为准。第十六轮实测：上游帧里的 data.width/height 是标称值
    // （7/7 样本都写 1024x1024，JPEG 真实像素 1254x1254，PIL 复核一致）。早先「帧给了宽高就跳过
    // 实测」的三元短路会把标称值原样当成事实发给客户端。
    // imageSizeOf 只解前 256KB base64（头部信息在最前面），代价可忽略；解不出才退回帧值。
    const measured = imageSizeOf(image.base64)
    const format = String(measured?.format || image.format || "").toLowerCase()
    if (format) entry.mime_type = format === "jpg" ? "image/jpeg" : `image/${format}`
    const width = measured?.width || image.width
    const height = measured?.height || image.height
    if (width && height) entry.size = `${width}x${height}`
    if (image.title || prompt) entry.revised_prompt = image.title || prompt
    return entry
  })
  return { created, data }
}
