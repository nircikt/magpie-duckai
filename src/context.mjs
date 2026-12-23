// 共享常量：上游地址、额度、模型静态表、请求头形状。

export const PROVIDER = "duckai"
export const PROVIDER_NAME = "Duck.ai"
export const PROVIDER_WEBSITE = "https://duck.ai"

export const CHAT_BASE = "https://duck.ai"

export const MODELS_PATH = "/duckchat/v1/models"
export const CHAT_PATH = "/duckchat/v1/chat"
export const STATUS_PATH = "/duckchat/v1/status"

export const SDK = "@ai-sdk/openai-compatible"

// 与挑战求解器使用的 UA 必须完全一致：挑战里的指纹会把 UA 哈希进去。
// 还必须与 curl_cffi 的 impersonate 目标同大版本：impersonate 决定 TLS/JA3 + HTTP2 指纹，
// UA 头决定应用层自述，两者对不上就是最典型的风控特征。本机 curl_cffi 0.17.0 提供
// chrome136/142/145/146/150/151/152（**没有 141**），早先却写着 UA=Chrome/141 + impersonate=chrome136
// —— 三方（context.UA / cffi-transport 默认 / challenge.DEFAULT_USER_AGENT=Chrome/156）各不相同。
// 现在统一成 142，并由 tests/audit-round6.test.mjs 的一条断言把「UA 大版本 == impersonate 大版本」钉死。
export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"

// curl_cffi 的 impersonate 目标，必须与上面 UA 的大版本一致（见上）。
export const IMPERSONATE = "chrome142"

export const QUACK_TOKEN_URL =
  "https://quack.duckduckgo.com/api/auth/v2/token?grant_type=refresh_token&client_id=fb417741-decf-4b1d-a614-32898aa8ecca"

export const ANON_ACCESS = "anonymous"
export const ANON_LABEL = "Duck.ai 匿名通道"

export const CHAT_TIMEOUT_MS = 180_000
export const STATUS_TIMEOUT_MS = 8_000
export const CATALOGUE_TIMEOUT_MS = 6_000
export const CATALOGUE_STALE_MS = 600_000
// 目录刷新失败后的退避：失败期间直接用静态兜底，别每次 models() 都卡满 6.5s。
export const CATALOGUE_FAILURE_TTL_MS = 30_000

// 上游按字符计：19,000 过 / 19,600 拒（实测 25000→400 ERR_INPUT_LIMIT，18000→200）。
// 这是「单条消息」上限；上游接受多条独立 user 消息（实测多条 user→200 且答案正确），
// 因此总上下文预算按多条累加，不再压平成单条。
export const MAX_MESSAGE_CHARS = 19_000
// 全局会话字符上限：上游实测 [WARN_CONVERSATION_LIMIT:N] 按百分比报占用——
// 60,019→75%、70,019→87%、80,019→100%（200），90,019→ERR_CONVERSATION_LIMIT。
// 故 80,000 字符 = 100% 实测硬顶（≈20,000 token）；旧值 60,000 只用到 75% 窗口，
// 让宿主过早压缩并静默丢弃最早轮次。再往上即触发上游会话超限，不得盲目调高。
export const CONTEXT_BUDGET_CHARS = 80_000
// 消息条数上限：上游只实测过 13 条（CHANGELOG 1.1.3：30037 字符 / 13 条 → 200）。
// mergeAdjacent 改成不合并之后条数只受字符预算约束，实测 30000 条短消息 → 7501 条 /
// body 483KB（duck.ai 把每条消息各自当一轮，条数极可能触发 400/超时/上下文重建失败）。
// 128 是保守上限：既挡住病态请求，又不影响真实 agent 会话（1200 条工具轮次实测 94KB，
// 会先被字符预算裁到 ~300 条以内）。上游的确切条数上限未实测，故留常量便于调整。
export const MAX_MESSAGES = 128
export const OUTPUT_TOKENS = 4_096
// 每 token 字符数：**实测值**，不是印象值。第四轮网关实测 19008 字符 → prompt_tokens=4750
// （= 4.002 字符/token）；第五轮四个独立数据点全部对齐 ceil(chars/4)：59→15、314→79、
// 255→64、19000→恰好 4750。而 src/relay.mjs 的 estimateUsage 一直用的就是 ÷4。
// 早先这里是 3 —— 同一个插件对外广告 limit.context=20000、对内按 4 估算，虚高 5007 token
// （≈20034 字符）：宿主按 20000 装填，插件在 60000 字符处静默丢最早轮次，agent 也不会提前压缩。
export const CHARS_PER_TOKEN = 4
// 通道有效上下文（总预算 / 每 token 字符数）；上游 /models 不报模型原生窗口，
// 这里声明的是本通道实际能送进去的上限，避免填模型印象值导致 agent 提前压缩。
export const CONTEXT_TOKENS = Math.floor(CONTEXT_BUDGET_CHARS / CHARS_PER_TOKEN)

// 第二十三轮实测：绕过间隔连发 3 次全 200（实际 POST 间隔 ~1.25s），上游无强制 1.5s；
// 1500 是早期怕风控拍的保守值，短请求/重试/降级路径每轮白等最多 1200ms。
// 300ms 保留最小串行余量（防同毫秒burst），429 仍由 invalidate+60s 退避兜底。
// 回滚即改回 1_500；上线后观察路由日志 429 率。
export const MINIMUM_GAP_MS = 300
export const RATE_LIMIT_BASE_MS = 60_000
export const RATE_LIMIT_CAP_MS = 1_800_000

export const IMAGE_TURN_MODEL = "gpt-6-luna"
export const IMAGE_MODEL_ID = "gpt-image-2-5"
export const IMAGE_MODEL_NAME = "GPT Image 2.5"

// 生图模型目录条目：output.image=true 让 magpie 生图 UI 能选到它（走 /images/generations，
// provider 路线不受 tools 55s 限制）。它不是对话模型，relayChat 会引导到生图端点。
export const IMAGE_MODEL_DEF = Object.freeze({
  id: IMAGE_MODEL_ID,
  name: IMAGE_MODEL_NAME,
  tier: "free",
  vision: false,
  efforts: [],
  webSearch: false,
  image: true,
})

// 免费（匿名可用）模型；live 目录会覆盖这里的名字与能力。
export const FREE_MODELS = Object.freeze([
  { id: "gpt-6-luna", name: "GPT-6 Luna", tier: "free", vision: true, efforts: ["none", "low"], webSearch: true },
  { id: "gpt-5.4-mini", name: "GPT-5.4 mini", tier: "free", vision: true, efforts: ["none", "low", "medium"], webSearch: true },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", tier: "free", vision: true, efforts: ["none", "low"], webSearch: true },
  { id: "mistral-small-2603", name: "Mistral Small 4", tier: "free", vision: false, efforts: [], webSearch: false },
  { id: "tinfoil/gpt-oss-120b", name: "gpt-oss 120B", tier: "free", vision: false, efforts: ["low"], webSearch: true },
  { id: "tinfoil/gemma4-31b", name: "Gemma 4 31B", tier: "free", vision: true, efforts: ["none", "low"], webSearch: true },
])

// 订阅模型：plus 档两个，pro 档再加两个。
export const PAID_MODELS = Object.freeze([
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", tier: "plus", vision: true, efforts: ["none", "low", "medium"], webSearch: true },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tier: "plus", vision: true, efforts: ["none", "low"], webSearch: true },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", tier: "pro", vision: true, efforts: ["none", "low", "medium"], webSearch: true },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", tier: "pro", vision: true, efforts: ["none", "low", "medium"], webSearch: true },
])

export const TAG_FREE = "匿名可用"
export const TAG_PAID = "订阅"
// 注：曾经还有一个 TAG_VISION="能看图" 常量，但本通道不转发附件（见 models.mjs 的 magpieModel
// 注释：input.image 诚实声明 false），挂着它只会诱使后来者给模型打上假标签 —— 第十一轮删除。
export const TAG_SEARCH = "联网"

export const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#f5b83d"/><stop offset="1" stop-color="#e8622c"/>
  </linearGradient></defs>
  <rect width="64" height="64" rx="15" fill="url(#g)"/>
  <ellipse cx="27" cy="38" rx="15" ry="12" fill="#fff" fill-opacity="0.96"/>
  <circle cx="42" cy="24" r="8.5" fill="#fff" fill-opacity="0.96"/>
  <path d="M50 24l9 4-9 4z" fill="#e8622c"/>
  <circle cx="44" cy="21.5" r="1.9" fill="#2b2b2b"/>
  <path d="M14 32c4-7 12-9 18-5-4-8-14-10-18 5z" fill="#fff" fill-opacity="0.75"/>
</svg>`,
    "utf8",
  ).toString("base64")
