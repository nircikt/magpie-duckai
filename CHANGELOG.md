# 1.1.33

**把会话上下文预算提到上游实测硬顶：60,000 → 80,000 字符（15,000 → 20,000 token）。**

- 实测：`gpt-6-luna` 直连 `/duckchat/v1/chat`，多条独立 user（单条 ≤19,000 字符），
  60,019 / 70,019 / 80,019 字符均 200，响应尾分别 `[WARN_CONVERSATION_LIMIT:75/87/100]`；
  90,019 字符 → `ERR_CONVERSATION_LIMIT`。故 80,000 字符（4 字符/token = 20,000 token）
  是上游会话窗口的真实上限，旧值只用到 75%，且宿主按 15K 装填导致过早压缩、插件静默裁旧。
- 修复：`src/context.mjs` 的 `CONTEXT_BUDGET_CHARS` 60,000→80,000，`CONTEXT_TOKENS`
  随之变为 20,000；同步更新 `tests/models.test.mjs`、`scripts/check.mjs` 的契约断言，
  新增 `tests/audit-round29.test.mjs` 钉住 80K 预算与上游上限边界。
- 验收：生产 Magpie 网关 72,019 字符真调 → 200、`usage.prompt_tokens=18005`、
  SSE `delta.content="OK"`、`finish_reason=stop`。`npm test` 308/308、
  `npm run check` 75/75 全绿。

# 1.1.32

**全面自检修复：补全对话上下文，并把本机工具能力桥接到 Magpie。**

- 修复：Duck.ai 对话转换不再静默丢弃文本以外的消息形态；工具调用消息与工具结果会转成可读的轮次，先经过上下文预算裁剪，再发给上游。当前 `messages`、system 指令、历史 assistant 与 tool 结果均保留。
- 修复：插件此前声明 `toolcall=false`，宿主因此不会向模型提供文件工具。现在声明桥接工具能力，并在请求带工具时把工具清单与严格动作格式写入最后一条用户消息；Duck.ai 的 JSON 动作被转换为标准 OpenAI `tool_calls`，由 Magpie 本机代理执行。
- 安全边界：动作必须精确匹配本次请求提供的工具名、必填参数与参数键；只返回单个调用，不执行 shell，不越权假设文件工具存在。插件本身不访问文件系统。
- 覆盖：新增 `src/toolbridge.mjs` 与 `tests/toolbridge.test.mjs`，并更新工具能力/模型声明回归。完整离线自检与契约体检必须全绿才可发布。

# 1.1.31

**第二十四轮自检：刷新响应的 expires 不再被畸形 `expires_in` 污染。**

旧写法 `Number(json?.expires_in) || 14_400`：负数给出已经过期的时刻 → 每次请求
都判「需要刷新」→ 刷新风暴 + 上游风控；超大值（`1e12`、`"99999999999"`）
把过期推到几十年后 → 永不刷新，最后硬 401。

`src/upstream.mjs` 新增 `expiresAtForRefresh(json, access)` 并导出：
① 优先信 JWT 自带 `exp`（JWT 是权威，上游的 expires_in 经常是另一个 session
的）；② 其次读 `expires_in`（数字或非空数字串）；③ 统一钳到
`[now+60s, now+7d]`，畸形/缺省回落 4 小时。

`tests/audit-round24.test.mjs` 新增 6 条回归（负数、超大、JWT 优先、过期
JWT 回落、畸形入参、合法 4 小时不被改写）。旧夹具 `tests/upstream.test.mjs`
里 `exp: 9999999999`（2286 年）改为 `now+100s`，与新逻辑的 JWT 优先语义一致。
`npm test` 300/300 绿。
# 1.1.30

**自审产物：给 1.1.29 新写的子进程用例补超时守卫**（离线单测 310 → 311）。1.1.29 那条端到端用例直接 `await` 子进程的 `exit`——`node:test` 默认**没有**超时，子进程一旦永不退出（僵住、等 stdin、留着活跃句柄），`await` 永不 settle，整套用例和 CI 一起挂死，留下的只有「job 超时」这种无从定位的信号。

- **修复**：新增 `runBounded(command, args, { timeoutMs })` —— 定时器到点 `SIGKILL`、`stdout`/`stderr` 全收（失败才有证据）、`settled` 闸门防重复 settle、清理定时器；端到端用例改走它（180s 预算），并新增 1 条用「故意永不退出的子进程」（`node -e "setInterval(() => {}, 1000)"`）证明守卫真会击杀。
- 实测：`node --test tests/audit-round28.test.mjs` → **5/5 通过**，其中超时用例耗时 **504.8ms**（500ms 预算 + 击杀耗时），说明是击杀而不是等它自己退；`node scripts/test.mjs` → **311/311**。
- 未改业务代码，未改 `plainFetchFor`/`challengeFetchFor` 语义；体检项维持 75 项（`node scripts/check.mjs` 75/75）。

# 1.1.29

**第二十八轮自检：单测对宿主出口环境免疫**（306 → 310 个离线单测，体检 72 → 75 项）。这一轮修的不是业务逻辑，而是「测试自己的环境依赖」——同一份代码在装了代理的机器上与在 CI 上给出不同结论，红色是假的，但它足以让人去改本来正确的代码。

- **修复：设了代理的机器上 13 条离线用例恒假红**（`scripts/test.mjs` + `package.json` + `scripts/check.mjs`，实测）。`src/upstream.mjs` 的 `plainFetchFor` / `challengeFetchFor` 在检测到代理出口时会把**调用方注入的 fetchImpl 换成 cffiFetch**——这是第十轮的出口一致性修复，**不能削弱**（正是它让目录/状态/续期不再从另一个 IP 发出，也避免 WAF 403 把仍有权益的订阅号标 expired）。代价是注入替身被静默丢弃：本机 `HTTPS_PROXY=HTTP_PROXY=http://127.0.0.1:7897`、python 存根没装 curl_cffi 时，注入假 fetch 的纯离线用例会被真的送去 spawn python。
  - 修前实测（裸入口 + 本机真实环境）：`node --test tests/upstream.test.mjs` → **17 tests / 11 pass / 6 fail**；`node --test tests/*.test.mjs` → **306 tests / 293 pass / 13 fail**，13 条报错统一是「找不到可用的 python 解释器」；把 `DUCKAI_PROXY/HTTPS_PROXY/HTTP_PROXY`（含小写）清空后同一命令 **306/306**。
  - 修复：新增统一入口 `scripts/test.mjs` —— 先清空 `DUCKAI_PROXY / HTTPS_PROXY / https_proxy / HTTP_PROXY / http_proxy / ALL_PROXY / all_proxy / NODE_USE_ENV_PROXY`（大小写变体都清：Windows 环境变量名按精确匹配，只清大写挡不住小写），再 `spawn(node, ["--test", ...files], { env })`；`npm test` 改走它，CI 原本就用 `npm test`，无需改工作流。真的清掉了什么会往 stderr 打一行（排查时得知道环境被改过）。
  - 修后实测（宿主仍带同一个代理）：`node scripts/test.mjs` → **310 tests / 310 pass / 0 fail**，stderr 打出 `已隔离宿主出口环境：HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy, NODE_USE_ENV_PROXY`。
  - **没有**改 `plainFetchFor` 的行为，也**没有**按「fetchImpl 是不是全局 fetch」做身份判断：生产同样注入宿主 fetch，按身份判断会把出口一致性一起打穿（skill `dsh-plugin-dev` AA1 明文禁止）。
- **四条防回退回归**（`tests/audit-round28.test.mjs`）：
  - `hermeticEnv` 清掉全部出口变量，但保留 `PATH`/`TEMP`/`CI`，且不就地改入参（调用方还要用原 env）；
  - `PROXY_VARS` 必须覆盖 `effectiveProxy()` 能读的每一个名字——逐个设值验证，将来新增出口变量却漏清即红；
  - 发布门必须走隔离入口：`package.json` 的 test 脚本 + CI 必须出现 `npm test`，名单缺任一大写/小写变体即红；
  - 端到端：宿主带死代理（`http://127.0.0.1:9`）+ 假解释器（`DUCKAI_PYTHON=C:/definitely-missing/python.exe`）时，隔离入口跑 `tests/upstream.test.mjs` 必须 0 退出、输出无 `✖`、stderr 有隔离提示。
- **体检加固**（`scripts/check.mjs` 72 → 75 项）：① `scripts.test` 必须走 `scripts/test.mjs`（防退回裸 `node --test`）；② 入口名单必须覆盖 `effectiveProxy` 读的全部五个名字；③ `hermeticEnv` 行为级断言（PATH 保留 / 代理清空）。
- 验证：`tests 310/310`（本机带代理环境下）、`check 75/75`。

# 1.1.28

**第二十七轮全面自检**（303 → 306 个离线单测）。审完此前未深审的全部模块：context.mjs 常量、history.mjs 历史/预算/截断、models.mjs 目录与权益门控、auth.mjs 鉴权、checkin.mjs 签到、usage.mjs 额度、state.mjs 并发账本，以及 index.mjs 工具/hooks 面。**未发现新功能 bug**；把本轮实测确认的预算全局不变式钉成回归，防未来漂移。

- **静态复核（均无 bug）**：
  - history.mjs：mergeAdjacent 不合并（保多条独立 user）、trimParts 整条丢弃最早轮次 + 省略说明计入预算 + 单条超预算保底截断、clipText/trimSurrogateEdge 防孤立代理（Python encode 崩）、buildHistory 无条件预留 system 预算且 system 独立成条（不折叠挖空中段）、toUpstream assistant 转「助手：」前缀 user 并再夹 19000。
  - models.mjs：paidIdsFor 静态∪live 目录、definitionFor 权益门控、clampEffort/defaultEffort 档位裁剪、catalogueStale 失败退避覆盖「已有过期目录」分支。
  - auth.mjs：subscriptionMeta 权益过滤、statusOfAuth 过期闸（expired+signIn 走刷新）、normalizeToken 剥 Bearer/折行。
  - checkin.mjs/usage.mjs/state.mjs：签到键不取 JWT 前 24 字符（防串号）、percentUsedOf 缺报不填 0、claimToday 日志追加 + 合并复核 + 写失败不虚报、replaceWithTmp Windows EPERM 降级、ownRecord 防原型污染。
- **预算不变式实测 + 回归加固**（`tests/audit-round27.test.mjs` 3 条）：实测 120 轮 user/assistant 交替（assistant 带「助手：」前缀）上游总字符 59966 ≤ 预算 60000（溢出 -34）；大 system 18000 + 多轮总字符 59886（溢出 -114）——会计保守 under budget，正确。新增回归钉死：① 多 assistant 轮 + 大 system 总字符 ≤ 预算；② buildHistory 返回 characters === 真实上游总字符；③ 单条超预算保底保留非空。此前无测试覆盖此全局不变式。
- **活体验证**：大 prompt（120 轮 ×480 字符 ≈57600）→ 200 正常作答，不撞 ERR_INPUT_LIMIT；`magpie quota refresh duckai` 额度卡片正确（6 个匿名模型，生图模型已排除）。
- 验证：`tests 306/306`、`check 72/72`。

# 1.1.27

**第二十六轮全面自检**（302 → 303 个离线单测，体检 71 → 72 项）。换未深审面复核：index.mjs 请求全路径、relay.mjs 流转换、transport.py Python 侧、errors.mjs 分类、契约漂移。发现并修复一处并发元数据漂移，其余无 bug。

- **修复：并发声明三处对齐**（`package.json` + `scripts/check.mjs`）。B6（1.1.25）把运行时 `index.mjs auth.maxConcurrency` 与 `cffi-transport POOL_SIZE` 改成 2 时，漏改 `package.json magpie.maxConcurrency`（仍 1）。宿主实际采纳运行时 auth 值（活体真并行已证 wall<sum），但包元数据漂移会误导工具与未来宿主版本。现在三处统一为 2，并新增体检不变式「并发三处对齐（package.magpie ↔ index.auth ↔ transport.POOL_SIZE）」+ `tests/audit-round26.test.mjs` 回归，单改任何一边即红，杜绝再漂移。
- **静态复核（均无 bug）**：
  - index.mjs relayChat/relayImage：lease 全四路释放、取消 499 与超时 504 分流、signIn 头四出口统一、空回答/图像/组件三类 422/502 判定一致、model 校验两端点契约对齐。
  - relay.mjs：streamToOpenAI 与 collectFrames 两路同源（reasoning 判空、sawImage/uiNames 优先级、finish_reason length/stop、usage 默认开）；withIdleWatchdog 背压基准重置与 idleMs 夹取正确。
  - transport.py：UTF-8 强制、cookie 每请求清空防串号、(连接 15s, 读 timeout) 双段超时、流中断补 SSE 错误帧 + END、连接类错误才丢 session（429 保留复用）。
  - errors.mjs：unwrapEnvelope 数组信封 + denestMessage 双层剥壳 + parseUpstreamBody 分类链完整。
- **活体五路径全过**：reasoning 模型 gpt-5.4-mini low → 200 答案正确（9.9）；多轮历史 → 200 正确召回「小明」；GET /v1/models → 200 count=114；tools 参数被忽略不报错 → 200；GET /v1/models/{id} → 200。
- 验证：`tests 303/303`、`check 72/72`；网关非流式/流式/错误模型/真并行全绿。

# 1.1.26

**第二十五轮全面自检**（300 → 302 个离线单测）。重点复核 1.1.25 七项新代码的边界与并发正确性，活体四组探针全过，另加固一处看门狗防御缺口。

- **活体复核（1.1.25 装好后实测）**：
  - 并行流式 + 取消隔离：A 流 800ms 取消（AbortError），B 流完整收完（200 / 5 帧 / 含 B / usage / [DONE]，4380ms）——池内 kill 一个 worker 不影响另一个 ✓
  - 生图回归（relay.mjs 改动后）：`/images/generations` gpt-image-2-5 → 200，真实图像 ~44.6KB，10406ms ✓（size 参数被正确 400 拒绝，属设计行为）
  - A1 快连发：3 条顺序非流式全 200（2987/1069/1456ms），无 429 ✓
  - 混合并行：坏模型 404 + 好模型 200 同时返回 ✓
- **B7 加固：看门狗强制回收后迟到 commit 必须 no-op**（`src/challenge.mjs`）。1.1.25 的看门狗超时强制放行并丢弃缓冲挑战，但漏 release 的持有者若随后迟到 `commit()`，仍会把那条已死请求的滚动挑战写进 `_pending`，污染新持有者刚取到的挑战链。现在 `watchdogFired` 标记后 commit 直接返回；正常路径 commit 恒在 release 之前（upstream.mjs），不受影响。新增 `tests/audit-round25.test.mjs` 2 条回归（正常 commit 存储 / 迟到 commit 不写入不计数、新持有者 commit 仍有效）。
- 静态复核确认无新 bug：lease 全路径释放（ok/非流式错误/可重试/传输异常四路均 release）；`takeChatGap` 串行锁 + `markChatSent` 发送时刻打点在并发下正确；`pickWorker` 单线程无竞态、closed 剔除 / dead 原地 respawn 语义正确；`denestMessage` 只剥 message/detail/reason 键不吃合法正文。
- 验证：`tests 302/302`、`check 71/71`；网关非流式/流式/错误模型/生图全绿。

# 1.1.25

**第二十四轮：审计清单「全修」批次**（283 → 300 个离线单测，新增 `tests/audit-round24.test.mjs` 17 条）。七项一次落地，每项独立可回滚。

- **A1 请求间隔 `MINIMUM_GAP_MS` 1500→300**（`src/context.mjs`）。第二十三轮实测绕过间隔连发 3 次全 200（实际 POST 间隔 ~1.25s），上游无强制 1.5s；1500 是早期怕风控的保守值，短请求/重试/降级路径每轮白等最多 1200ms。300ms 保留最小串行余量，429 仍由 invalidate+60s 退避兜底。回滚即改回 1500；上线后观察路由日志 429 率。
- **A2 worker 保温 5min→30min**（`src/cffi-transport.mjs` `WORKER_IDLE_REAP_MS`）。实测冷启动罚时 300–400ms（spawn + import curl_cffi + TLS 握手），间歇使用每 5 分钟重付一次；一个常驻 python 实测 ~30MB，保温代价可忽略。
- **A3 chat 路径「只有图像帧、零正文」→ 422 指路生图端点**（`src/relay.mjs`）。实测网关把生图意图路由到 chat 模型时，上游回 generated-image 帧 + [DONE] 零正文，chat 路径丢弃图像帧后退化成 502「出口被风控/换代理」——误导且触发重试，而上游其实已成功出图（白烧一轮 15.9s）。现在 `collectFrames` / `streamToOpenAI` 两路同源：无正文但有图像帧 → `imageOnlyError()` 422 + signIn:kept + 明确指路 `POST /images/generations（model=gpt-image-2-5）`。有正文时图像帧照旧忽略；真空回答语义不变。
- **A4 双层 JSON 信封 message 剥壳**（`src/errors.mjs` `denestMessage`）。实测 422 location-permission 帧的落账文案带原始 `{"message":"…` 前缀（message 字段本身又是一层 JSON 字符串）。最多剥 3 层、只认 message/detail/reason 键；普通正文原样保留。`parseUpstreamBody` 统一接入，HTTP body 层与 SSE 帧层同源。
- **A5 `openChatStream` 连续失败兜底 throw 补 `signIn` 透传**（`src/upstream.mjs`）。当前可重试路径（400/418）signIn 恒空、无实际差异，但与单次失败重抛口径对齐，防将来扩大重试范围时把「登录失效」静默降级成普通上游错误。
- **B6 真并行：transport 每出口 2-worker 池 + 宿主 `maxConcurrency=2`**（`src/cffi-transport.mjs` + `index.mjs`）。第二十三轮实测单 worker 的 `busy` 占住到流读完，「并发 2」实为排队（1390/3394ms 串行）。现在 `pickWorker` 池内调度：空闲优先 → 池未满新建 → 全忙排最短队；closed 剔除、dead 未 closed 的原地 respawn 复用；`closeTransport` 关闭全部池。挑战链 mutex 保证滚动挑战协议在并行下仍然正确。两处必须同步改（单改一边=排队），回滚两处一起改回 1。
- **B7 挑战 lease 看门狗**（`src/challenge.mjs`）。调用方契约是 finally 必 release()，生产 openChatStream 恒守约；但任何未来路径漏 release 都会把 FIFO mutex 永久堵死（审计探针实测 200s+ 全队列挂起）。现在超过 `leaseWatchdogMs`（默认 240s > CHAT_TIMEOUT_MS 180s，正常长流绝不误杀；构造器可注入）强制放行 + 丢弃缓冲挑战（持有者没 commit，滚动链已断，下个请求重新 /status）+ `stats.leaseWatchdogFires` 计数。迟到 release 幂等 no-op。
- 验证：`tests 300/300`、`check 71/71`；网关非流式/流式/错误模型三路径 + `provider test` 全绿（见发布记录）。

# 1.1.24

**第二十三轮自检**（279 → 283 个离线单测）。这一轮把「插件自己的环境问题」和「上游的临时故障」分开——前者重试一万次也不会好，却被当成后者反复重试。

- **BUG #272：本地依赖缺失被归成 503，宿主网关指数退避白烧 ~31 秒**（`src/cffi-transport.mjs`，实测）。python 解释器或 curl_cffi 缺失时，插件回 `503 upstream_unavailable`。宿主网关对 503 一律按「上游临时故障」重试，实测同一请求连发 7 次：`again=1000 → 2000 → 2000 → 4000 → 8000 → 16000`，累计约 31 秒，而 `PYTHON_MISS_TTL_MS=30s` 的负缓存窗口内**每一次重试都必然同样失败**。这是确定性的本地配置错误，不是上游抖动。
  - 修前实测（`tests/audit-round23.test.mjs`，注入不存在的解释器路径）：`error.status=503`、`retryHint` 为空、`errorResponseOf(error).status=503`。线上同形证据（`routing/2026-12-11.jsonl`，20:54:04–20:54:43）：7 条 503「找不到可用的 python 解释器」带 `again` 指数退避。
  - 根因两处：① `ensureProc()` 的 spawn 失败分支显式写 `{status:503, code:upstreamUnavailable}`；② `cffiFetch()` 在 `resolvePython()` 返回空时抛**裸 Error**（无 status），被 `errorResponseOf` 回落到 `index.mjs` 的 503 兜底。
  - 修复：两处统一为 `502 + CODES.upstreamError + retryHint:"client-rejected"`。选 502 的依据是实测的网关行为——同日 duckai 的 502 共 21 次、`again` 全空，而 503 共 12 次、11 次带 `again`：**网关只对 503 退避**。语义也更准确：不是上游不可用，而是本机环境不满足，装好 python 立刻恢复。报错文案一字未改（仍是「请安装 python3 并执行 pip install curl_cffi」），`invalidatePython()` 的负缓存失效判据按 message 匹配，不受影响。
  - 修后实测：`error.status=502`、`retryHint="client-rejected"`、响应无 `retry-after` 头、`retryAfterOf=0`；新增 4 条离线回归，全量 `tests 283 / pass 283 / fail 0`，`check 71/71`。
  - 复发检测：`node --test tests/audit-round23.test.mjs`；`Select-String ~/.config/magpie/routing/*.jsonl -Pattern '找不到可用的 python.*"again"'` 应无输出。
- **编码卫生**：`check.mjs` 的「全仓 0 处 U+FFFD」项抓出 1.1.23 的 CHANGELOG 与本批改动里共 3 处替换字符（中文写入被截断），已全部修正。这一项此前从未红过，正好证明它有用。

# 1.1.23

**第二十二轮自检·交付门禁补完**。1.1.22 的代码修复是对的，但发布动作本身漏了两道门禁——这一版把它们补齐，并把「发布前必须跑 check」这件事变成 CI 能挡住的事。

- **`npm run check` 在 1.1.22 的 HEAD 上是红的**（实测 `70/71 项通过（1 项失败）`，exit 1）：`scripts/check.mjs` 有一项断言 CHANGELOG 里存在 `# <package.version>` 段落，而 1.1.22 只改了 `package.json` 与 README，CHANGELOG 顶部仍是 `# 1.1.21`。也就是说 1.1.22 的代码没问题，但它的**发布自检没跑**——`node --check`（语法）不等于 `npm run check`（契约体检）。本版补上 1.1.22 的完整变更记录（BUG #257 的三处降级点、修前/修后实测数据、复发检测命令），实测 `71/71 项通过（0 项失败）`。
- **CI 从单系统扩到三系统矩阵**（`.github/workflows/ci.yml`）：此前 `runs-on: ubuntu-latest`，矩阵只有 node 20/22/24。本插件的主要用户环境是 Windows，而 Windows 的路径分隔符、`DUCKAI_PYTHON` 解释器探测、python worker 启动路径**完全没有门禁覆盖**。现在 `os × node` 双矩阵（ubuntu / windows / macos × 20 / 22 / 24 = 9 组），并统一 `defaults.run.shell: bash`——windows runner 默认 pwsh，`npm pack --dry-run --json > tarball.json` 会被写成 UTF-16LE，后面 `JSON.parse` 必炸；`pip` 也改成 `python -m pip` 以免命中 PATH 上的存根。本机（Windows）实测 279/279 单测 + 71/71 体检全绿，证明 windows 分支可行。

# 1.1.22

**第二十二轮自检**（271 → 279 个离线单测）。这一轮盯「用户点停止之后发生了什么」，抓出一条让取消被当成上游故障、进而触发网关无效重试的分类缺陷。

- **BUG #257：取消 / 超时被逐级降级成 503，网关按 failRate 重试已取消的请求**（`src/challenge.mjs` + `src/upstream.mjs`，实测）。用户点停止后，插件回的是「连不上上游：请求已被取消」+ 503，网关据此认为上游故障，按 `again:1000/2000` 又发两轮——白烧匿名额度、白占一条 `maxConcurrency=1` 的出口。根因是三处连续降级：
  1. `ChallengeManager._fetchWithTimeout()` 用 `{ ...init, signal: controller.signal }` **覆盖**调用方 signal，宿主的取消传不到传输层；
  2. 同一个 catch 把任何错误（含传输层已分类的 `ApiError(499/504)`）一律包成 `ChallengeError(type:"network_error")`，状态码丢失；
  3. `challengeLeaseError()` 的 `network_error` 分支与 `sendChat()` 的 catch 都把它们统一映射成 `503 upstream_unavailable`。
  - 修前实测（注入 `fetchImpl` 抛 `ApiError(499)`，无代理）：`chatCalls=2`、`RESULT status=503 code=upstream_unavailable msg="连不上挑战端点（网络或代理不可用）：请求已被取消"`。
  - 线上同形证据（`~/.config/magpie/routing/2026-12-11.jsonl`）：`{"id":"duckai","status":503,"ms":5601,"again":1000,"error":"Duck.ai: 连不上上游：请求已被取消"}`、另两条 `ms:8599/queued:4391` 与 `ms:969` 同样带 `again`。
  - 修复：`_fetchWithTimeout` 改用 `AbortSignal.any([controller.signal, callerSignal])` 合并两个信号；catch 对 `status===499/504` 保留 `ChallengeError.status` 与 `type`（`canceled`/`timeout`，`retriable:false`）；`_fetchStatusChallengeLocked` / `_ensureVersionLocked` / `_ensureSolvedLocked` / `acquire` 全链路把 signal 传下去，`openChatStream` 在 `manager.acquire()` 时带上 signal；`challengeLeaseError()` 与 `sendChat()` 的 catch 都先读 `error.status`，只对 499/504（及 sendChat 的 502）原样透传并保留 `signIn:"kept"`。未分类的裸网络错误仍兜底 503，不改原语义。
  - 修后实测（同一探针、同一环境）：`chatCalls=1`、`RESULT status=499 code=invalid_request`、`signIn=kept`；新增 8 条离线回归（`tests/audit-round22.test.mjs`），全量 `tests 279 / pass 279 / fail 0`；网关端到端 `POST /v1/chat/completions` → 200 `content=OK`。
  - 复发检测：`node --test tests/audit-round22.test.mjs`；`Select-String ~/.config/magpie/routing/*.jsonl -Pattern '"status":503.*请求已被取消'` 应无输出。
- **CI 矩阵补齐三系统**（`.github/workflows/ci.yml`）：此前只在 `ubuntu-latest` 上跑 node 20/22/24，Windows 的路径分隔符、`DUCKAI_PYTHON` 探测与 python worker 启动路径没有任何门禁覆盖——而本插件的主要用户环境就是 Windows。现在 `os × node` 双矩阵（ubuntu / windows / macos × 20 / 22 / 24），离线用例与 `check.mjs` 在三系统上都必须绿。

# 1.1.21

**第二十一轮自检**（267 → 271 个离线单测，契约体检 71 项保持全绿）。这一轮盯挑战求解状态机，抓出一个让过期滚动挑战永远无法退避重取的时钟缺陷。

- **P2：求解失败回填 `_pending` 时把 `_pendingAt` 重置成 `Date.now()`，过期挑战永远触发不了 stalePendingDropped**（`src/challenge.mjs`，实测）：`_ensureSolvedLocked` 在 `_solveLocked` 抛错时会把滚动挑战回填（`this._pending = pending`）以免丢链，但回填时写的是 `this._pendingAt = Date.now()`，等于每次求解失败都把 `pendingTtlMs`（默认 120s）倒计时重新开始。一个早已过期的滚动挑战被反复求解失败后，`Date.now() - _pendingAt > pendingTtlMs` 恒不成立 → 永远走不到「丢弃过期挑战、重取 /status」分支，后续请求持续拿旧挑战撞 418 ERR_CHALLENGE。这与 `_commitLocked` 对同一挑战「保留原始时间戳」的设计自相矛盾。
  - 修前实测（离线注入失败求解器，r21-probe3）：`_pendingAt` 设为 5s 前，`acquire` 求解失败后 `_pendingAt` 被重置到当前（delta=+5000ms）；连续 3 次失败 `stalePendingDropped=0`（过期丢弃永不触发）。
  - 修复：回填前捕获原始接收时刻 `const pendingAt = this._pendingAt`，失败时 `this._pendingAt = pendingAt`（保留原值）。只有真正换到新挑战（`_commitLocked`/`_fetchStatusChallengeLocked`/`noteChallengeFromHeader`）才刷新时钟。
  - 修后实测（r21-probe4）：求解失败后 `_pendingAt` delta=0ms（保留原值）；把 `_pendingAt` 设为 70s 前（超 60s TTL）→ `stalePendingDropped=1`，过期挑战被丢弃、下次重取 /status。

# 1.1.20

**第二十轮自检**（261 → 267 个离线单测，契约体检 71 项保持全绿）。这一轮把第十九轮的思考轨修复往流式/非流式一致性上收口，抓出一个两路结论相反、且文案误导用户的缺陷。

- **P1：只有末尾完整摘要、没有有效增量时，流式误报 502「空回答/换代理」，非流式却 200**（`src/relay.mjs`，实测）：第十九轮让 `streamToOpenAI` 对 `role:"reasoning"` 的 `done` 完整摘要（`final:true`）一律跳过，以防与已下发的 `text-delta` 增量重复。但当整段思考**只有**末尾摘要、没有有效增量（增量帧缺失，或增量全是空白被 `sendReasoning` 的 `!text.trim()` 挡掉）时，`sentReasoning` 恒为 false、`sawText` 也 false → 流式走到 `!sawText && !sentReasoning` 分支误抛 502 `EMPTY_ANSWER`，文案是「上游这次没有返回文本：可能是出口被风控或额度已用尽，换个代理线路或稍后重试」。而同一份上游产出，非流式 `collectFrames` 用 `final` 摘要替换增量累积 → `reasoning="完整推理摘要"`、`empty=false` → 200。
  - 修前实测（离线纯函数，r20-probe3）：仅 `done` 摘要 → 非流式 `empty=false reasoning_len=6`、流式 `reasoning_len=0` + 502 错误帧；空白增量 + `done` 摘要 → 非流式 `reasoning="完整推理摘要"`、流式 `reasoning_len=0` + 502。两路结论相反，502 文案把用户支去换代理（真因根本不是代理）。
  - 修复：`final` 摘要改为**仅在尚未发过任何 reasoning 时补发**（`else if (!sentReasoning) sendReasoning(read.reasoning)`）。增量已实时下发 → `sentReasoning=true` → 跳过摘要（防重复，第十九轮性质保留）；增量缺失/全空白 → `sentReasoning=false` → 补发摘要，与非流式同源。
  - 修后实测：仅 `done` 摘要 → 流式 `reasoning_len=6`、无错误帧；空白增量 + 摘要 → 流式 `reasoning_len=6`、无错误帧；有效增量 + 摘要 → 流式仍只发增量 `AB`、摘要不重复（防重复回归通过）；纯空白思考轨（增量与摘要都空白）→ 两路一致判空 502。

# 1.1.19

**第十九轮自检**（249 → 261 个离线单测，契约体检 71 项保持全绿）。这一轮盯思考轨与参数边界，抓出一个影响所有思考模型的功能缺陷和一个前缀归一化不一致。

- **P1：思考轨被静默丢弃，`reasoning_effort` 形同虚设**（`src/relay.mjs`，实测）：上游思考模型把推理放在 `role:"reasoning"` 的帧里——`state:"text-delta"` 帧的 `body.text` 是增量摘要（low 档实测 87 帧聚合成完整推理），末尾 `state:"done"` 帧另带 `summaryText`（完整摘要，有时为空）与 `encryptedText`（加密推理，不可读）。早先 `readFrame` 只认 `role:""`/`"assistant"` 帧里的 `reasoning`/`reasoning_content` 字段，`role:"reasoning"` 整类落到 `kind:"ignored"` → 推理轨被完全丢弃。
  - 修前实测（仓库代码直连上游，gpt-6-luna `reasoning_effort:low`）：非流式 `reasoning_len=0`、流式无 `reasoning_content` 帧；抓原始 SSE 见 85+ 帧 `role:"reasoning"`（`text` 携带推理、`summaryText`/`encryptedText` 在 done 帧），`readFrame` 全判 ignored。正文路径正常（`content="9.9"`），唯独思考轨丢失。
  - 修复：`readFrame` 新增 `role:"reasoning"` 分支——增量帧（`body.text` 非空）给 `kind:"reasoning"`；done 帧的 `summaryText` 标 `final:true`。`collectFrames` 遇 `final` 用完整摘要**替换**增量累积（避免与 text-delta 重复计数），无 final 时增量拼接；`streamToOpenAI` 实时下发增量、**跳过** final 完整摘要（增量已下发，再发会重复）。`encryptedText` 不可读，忽略。
  - 修后实测：非流式 low → `reasoning_len=451`（头「**Calculating probability of drawing red marbles**」）、`content="3/10"` 正确；流式 low → 增量聚合 `len=404`；纯思考无正文也不算空回答。
- **P3：生图 `model` 前缀归一化与对话不一致，大写前缀 404**（`src/images.mjs`，实测）：`readImageRequest` 早先只剥小写 `/^duckai\//`，客户端写 `DUCKAI/gpt-image-2-5` 残留前缀 → `relayImage` 404；而同一客户端写 `DUCKAI/gpt-6-luna` 走对话却正常（`definitionFor` 大小写不敏感剥 `duckai/duck.ai/duckduckgo`）。
  - 修前实测：`model:"DUCKAI/gpt-image-2-5"` → `404 model_not_found`。
  - 修复：改用与 `definitionFor` 同源的 `/^(?:duckai|duck\.ai|duckduckgo)\//i`。
  - 修后实测：`DUCKAI/gpt-image-2-5` → `200`（b64len=43752）；`duck.ai/`、`duckduckgo/`、小写 `duckai/`、无前缀均正常。

# 1.1.18

**第十八轮自检**（236 → 249 个离线单测，契约体检 71 项保持全绿）。这一轮拿非常规问句与路由边界逐条探，抓出一个确定性复现的归因缺陷和一个 OpenAI 兼容缺口。

- **P1：天气/位置类问句被误报成「空回答 / IP 风控 / 换代理」，真实原因是上游索要位置权限**（`src/relay.mjs`，实测 2/2 确定性复现）：问「今天天气如何」「我附近有什么好吃的餐厅」时，上游回 `location-permission-prompt` 交互组件（`role:"ui-component"`）+ `[DONE]` 而**无正文**。早先 `readFrame` 把所有 `ui-component` 一律判 `kind:"image"`，chat 路径（`collectFrames` / `streamToOpenAI`）又把 image 帧静默丢弃 → 正文为空 → 退化成 502「上游返回了空回答：常见于出口 IP 被风控或额度已用尽，换一条代理线路」。换代理/重试都无效（确定性结果），用户被引向完全错误的处置。
  - 修前实测（仓库代码直连上游）：「今天天气如何」非流式 2/2 → `502 upstream_error` 空回答文案；抓原始 SSE 见 `location-permission-prompt` 组件两帧 + `[DONE]`，`readFrame` 全判 `image`。对照「北京今天天气如何」→ 正常正文（写明地点即绕过权限弹窗）、「1+1等于几」→ 正常。
  - 修复：`readFrame` 把非生图 `ui-component` 改判 `kind:"ui"` 并带组件名（`generate-image` 仍归图像，生图路径不受影响）；新增 `uiComponentError(names)`：`location-permission-prompt` 给「需要位置权限…请直接写明地点，例如『北京今天天气如何』」，未知组件点名组件并建议改写成无需交互授权的形式。`collectFrames` 与 `streamToOpenAI` 在「无正文但收到交互组件」时抛该错误（**422**，确定性结果不触发网关 5xx 重试；`signIn:kept` 不标记账号失效），有正文时组件照旧忽略、正文优先。
  - 修后实测：天气非流式 → `422` 可操作文案；天气流式 → SSE 错误帧带 422 与文案；位置问句 → `422`；「北京今天天气如何」→ `200` 正常天气正文。
- **P3：`GET /v1/models/{id}`（OpenAI `models.retrieve`）回 501，补齐为 200/404**（`index.mjs`，实测）：早先 `loader.fetch` 只实现 `GET /v1/models` 列表，单模型查询落到 501 `not_implemented`。直连 loader 的 OpenAI 客户端 `models.retrieve()` 拿不到模型对象（magpie 网关侧虽自答此路由，插件作为 OpenAI 兼容面仍应补齐）。
  - 修前实测：`GET /v1/models/gpt-6-luna`、`/v1/models/duckai/gpt-6-luna`、`/v1/models/duckai/no-such` 全 → `501 not_implemented`。
  - 修复：取 `/models/` 之后整段为 id（含斜杠的 `duckai/gpt-6-luna`、`tinfoil/gpt-oss-120b` 都接），`decodeURIComponent` 后剥 `duckai/` 前缀查表（与 `definitionFor` 同归一化）；已知回 200 `{id,object:"model",created,owned_by,name}`，未知回 404 `model_not_found`。列表路由不受影响。
  - 修后实测：`gpt-6-luna` / `duckai/gpt-6-luna` → `200` model 对象；`duckai/no-such` → `404 model_not_found`；`GET /v1/models` 列表仍 `200`（7 模型）。

# 1.1.17

**第十七轮自检**（229 → 236 个离线单测，契约体检 71 项保持全绿）。这一轮把「输入预算」和「错误归因」两条横切路径拿真实流量逐条对照：生图与对话走的是同一个上游、同一套单条输入上限，但只有对话路径做了夹取；挑战端点的网络失败被默认状态码伪装成了「上游答了 502」。各抓出一个可复现缺陷。

- **P2：生图 `prompt` 没有输入预算，超长必 400 `ERR_INPUT_LIMIT`，而同一上游的对话路径却能夹取后成功**（`src/images.mjs`，实测）：`imageHistoryOf` 早先原样透传 `String(prompt)`，不夹取。上游对生图输入同样有 ~20000 字符的单条上限，客户端把整段会话/长文塞进 `prompt`（长文生图很常见）就必然被拒。
  - 修前实测（仓库代码直连上游，`/v1/images/generations`）：中文 20000 字符 → `400 ERR_INPUT_LIMIT`、25000 → `400`；ASCII 30000 → `400`、60000 → `400`。边界：中文 18500/19000/19500 → `200`，21000 → `400`。对照同一时刻的对话路径：单条 60000 字符 → `200`（`buildHistory→trimParts` 夹到 19000 后成功）。文案「上游拒收这段输入：ERR_INPUT_LIMIT」既不说上限也不说怎么办。
  - 修复：`imageHistoryOf` 与对话同源夹取——`clipText(String(prompt), MAX_MESSAGE_CHARS)`（19000，保头 55% + 尾 45% + 显式省略标记）。尾部常是「扁平图标/极简风」这类关键风格指令，只留头会丢风格，故保尾。
  - 修后实测（同一探针）：中文 30000 → `200`（14203ms，size=1254x1254）、60000 → `200`（9751ms）。新增 4 条离线用例（夹取上界、保头保尾、正常长度不变、源码级「必须走 clipText」契约）。
- **P2：挑战端点网络失败（代理没开/DNS/连接重置）被默认状态码伪装成「上游答了 502」，curl 真因整段丢失**（`src/upstream.mjs`，实测）：`challenge.mjs` 的 `_fetchWithTimeout` 在网络失败时抛 `ChallengeError{type:'network_error'}`，其 `status` 取默认值 **502**（这次根本没有 HTTP 响应）。`challengeLeaseError` 早先只看 `status>=400` 就交给 `classifyUpstream`，于是被当成「上游答了 502 但正文为空」→ 通用文案「上游暂时不可用（HTTP 502）」，真实原因（`curl: (7) Failed to connect ... Could not connect to server`）整段丢掉。用户看着「上游不可用」去怪 duck.ai，实际是自己 Clash 没开。
  - 修前实测（把代理指向未监听端口 7999，模拟 Clash 没开）：chat / 生图均 `503 upstream_unavailable`，文案仅「上游暂时不可用（HTTP 502）」，无任何 curl 细节。
  - 修复：`challengeLeaseError` 在 `status>=400` 分流**之前**先认 `type==='network_error'`——剥掉 `request to <url> failed:` 前缀、保留 curl 真因，文案点明「网络或代理不可用」，`503 + signIn:kept`（网络失败不得标记账号登录失效）。真实 HTTP 502 响应（无 network_error 类型）仍走原通用分类，不被误伤。
  - 修后实测（同一死代理）：chat / 生图均 `503`，文案「连不上挑战端点（网络或代理不可用）：curl_cffi 传输失败：Failed to perform, curl: (7) Failed to connect to duck.ai:443 over proxy 127.0.0.1 ... Could not connect to server」。新增 2 条离线用例（network_error 保真因 + 真实 502 不被误伤）。
- **文档**：README 生图条目同步第十六轮的实测结论（`data[].size` 是字节头实测真实像素 1254×1254，而非帧标称 1024×1024），并补记 prompt 输入预算。

# 1.1.16

**第十六轮自检**（221 → 229 个离线单测，契约体检 71 项保持全绿）。这一轮不再读代码找嫌疑，而是拿真实流量当探针：21 组对抗 payload、真 worker 被杀、live 目录逐字段对比、以及「超预算长对话」和「生图包体」两条此前从未逐字节核对过的路径——后者各抓出一个我们的输出与事实不符的缺陷。

- **P2：上游新标记 `[WARN_CONVERSATION_LIMIT:<百分比>]` 未登记 → 连它前面的 `[DONE]` 一起漏进正文**（`src/relay.mjs`，实测）：对话接近上下文上限时，上游把终止标记和告警标记塞进**同一帧**：
  ```text
  data: [DONE][WARN_CONVERSATION_LIMIT:71]
  ```
  而帧尾剥离只认 `PING / DONE / LIMIT_CONVERSATION / CHAT_TITLE / FIXED_COST_WINDOW_USAGE / SUMMARY_REFRESH_HINT`，未知名字让**整段**尾部匹配失败（正则锚在帧尾、连续段必须整体命中），于是 `[DONE]` 也一起留下，`terminal` 判定同时丢失（流只能等断流收尾，多等一轮 IO）。
  - 修前实测（网关流式，25 轮超预算对话，口令「绿松石-77」）：正文 `"绿松石-77[DONE][WARN_CONVERSATION_LIMIT:71]"`，`finish_reason=stop`；非流式同一对话同样是 `"绿松石-77[DONE][WARN_CONVERSATION_LIMIT:71]"`。用户看到的是斜杠方括号噪声，而客户端拿不到「这轮该收尾了」的信号。
  - 修复：`TAIL_MARKERS` 登记新名字，并加一条兜底分支——**带下划线的全大写标记**（`[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+`，可带 `:值`）一律算控制标记；`KEEPALIVE_FRAME` 同步同源（否则整帧告警会被当成真实数据帧给空闲看门狗续期）。要求「至少一个下划线」是刻意的：模型讲解协议时写出的 `[DONE]`/`[TODO]` 这类无下划线形态仍只按名单处理，第七/九轮实测的「正文里的 [DONE] 被吃掉」不会复发。告警语义上**不是截断**，`limitReached` 保持 false（`finish_reason` 不该变 `length`）。
  - 修后实测（同一对话，仓库代码直连上游）：流式正文 `"绿松石-77"`，`finish_reason=stop`，泄漏标记 0；非流式同样 `"绿松石-77"`。新增 8 条离线用例（含「正文中间的同形标记不被剥」与「两处正则同源」的源码级契约）。
- **P2：生图 `data[].size` 回的是上游帧的标称宽高（1024x1024），不是图片真实像素（1254x1254）**（`src/images.mjs`，实测）：`readImageFrame` 把帧里的 `data.width/height` 填进结果，而 `imageResponseBody` 早先写的是「帧给了宽高就跳过实测」的三元短路——于是我们自带的字节头解析（第七轮加的 `imageSizeOf`）在**有帧值**时根本不跑，标称值被当成事实发出去。
  - 修前实测（7/7 个样本一致）：插件包体 `size: "1024x1024"`、`mime_type: "image/jpeg"`；把同一段 `b64_json` 落盘后 `PIL.Image.open()` 读出 **1254x1254 JPEG**，`imageSizeOf` 也解出 `{width:1254,height:1254,format:"jpg"}` —— 三条独立读数一致，帧里的 1024 只是模型标称画布。
  - 修复：`imageResponseBody` 无条件实测（只解前 256KB base64，代价可忽略），**实测优先、帧值仅在解不出时兜底**；`mime_type` 同样以字节为准（帧说 png、实际 JPEG 时不再报错格式）。第七轮那条「帧值优先」的旧断言按新事实改写，并加源码级契约防止短路回潮。
  - 修后实测：同一提示词插件包体 `size: "1254x1254"`、`mime_type: "image/jpeg"`，与 PIL 完全一致。
- **本轮其余复审结论（无新缺陷，附数据）**：
  - **真 worker 死亡自愈**：起 worker 后 kill 掉本进程的 python 子进程（`Stop-Process`），下一请求 **200 / 1149ms**（重新拉起 worker），后续 789ms / 921ms 正常，无挂死、无残留排队。
  - **21 组对抗 payload**（content 数组/null/空串、多条 system、tool/function 角色、带 tools、带 response_format、max_tokens=1/999999、temperature=2.5、n=2、stop 数组、`stream:"true"` 字符串、`duckai/` 前缀与大小写/空格、未知消息字段、3 万字符单条、50 条历史）：**0 个 5xx**；四个 400 全部有准确文案（空正文「messages 里没有可发送的内容」、`stream` 非布尔是宿主侧 Go 类型错误、模型名大小写 404 并列出可用模型）。`max_tokens`/`stop`/`n` 等按 README 第 82 行「上游不支持，收到即忽略」表现（`max_tokens:1` 仍给完整答案，与文档一致）。
  - **live 目录逐字段对比**：10 个模型的 `accessTier` / `supportedReasoningEffort` / `supportedTools` / `name` 与静态兜底表**逐字段一致**（第十五轮的 webSearch 修复已同步）。
  - **`/status` 结构复核**：匿名账号只回 `{status:"0",secondaryStatus:"0",statusV2:0,grant:null}`，无 `fixedCostWindowUsage` → 卡片只显示「免费额度」说明行，没有编造 `used`。
  - **上下文裁剪实测**：12 万字符单条 → 200，`prompt_tokens=4814`，尾部口令命中（`紫水晶-42`）；25 轮 10 万字符 → 200，`prompt_tokens=14118`，最新口令命中（`绿松石-77`）——裁剪丢的是中段旧轮次，最新消息与结尾口令都保住。
  - **生图契约**：`n=2` → 400「上游每个回合只回一张图」；生图模型走 chat → 400「请走 POST /images/generations」；`response_format: "url"` / `size: "1024x1024"` → 400 单条文案（第十二轮已收敛）。
  - **宿主行为记录（不是插件缺陷）**：网关会把 `data[].size` 归一化掉（插件包体带 `size`，经 `/v1/images/generations` 回来的 `data[0]` 只剩 `b64_json` / `mime_type` / `revised_prompt`）——插件侧值已是真实像素，客户端拿不到是宿主归一化的结果。

# 1.1.15

**第十五轮自检**（212 → 221 个离线单测，契约体检 71 项保持全绿）。本轮把注意力放在「上游真实字段里我们没读的那一半」：拉下 live 目录逐字段对比，发现 `reasoningEffortAccess`（思考档的权益白名单）被完全忽略，直接导致免费/匿名账号选档必失败。

- **P1：免费/匿名账号选「中等思考档」必 400，且报错文案指向错误方向**（`src/models.mjs` + `src/upstream.mjs`，实测）：上游 `/duckchat/v1/models` 给每个思考档一张 `accessTier` 名单——`gpt-5.4-mini` 的 `medium` 是 `["pro","internal"]`，`none`/`low` 才是 `["free","plus","pro","internal"]`。插件只读 `supportedReasoningEffort`（= 该模型支持的档位全集），于是 GUI 对免费账号也列出 `medium`，选它就必然 400。
  - 修前实测（匿名通道，网关 `reasoning_effort=medium`）：**400 ERR_BAD_REQUEST，2/2 复现**；同模型 `none`/`low` → 200（1750ms / 1560ms）。400 的文案是「多为出口 IP 被风控（伴随 418 ERR_BN_LIMIT）或消息形状不合规」——用户照着换代理、重装插件都修不好，真因是档位不属于本账号。
  - 修复：`adoptCatalogue` 采集 `reasoningEffortAccess`（同 id 多条目录取并集），新增 `effortsForAccount(def, entitlements)` 按「名单含 free 即人人可用；否则需持有名单里的权益，pro 视为 plus 超集」裁剪；`modelTable` / `definitionFor` / `allModelIds` 都接受 `entitlements`，`index.mjs` 四处调用点接 `info.entitlements`。`clampEffort` 于是自然回落默认档。
  - 修后实测：匿名账号 `definitionFor("gpt-5.4-mini").efforts` = `["none","low"]`、`clampEffort(anon,"medium")` = `"none"` → 同一请求 **HTTP 200**；`pro` 账号 `efforts` = `["none","low","medium"]`、`clampEffort(pro,"medium")` = `"medium"`；`plus` 仍是 `["none","low"]`（medium 名单里没有 plus）。GUI 侧 `variants` 同步变化（匿名 `["none","low"]`，pro `["none","low","medium"]`）。
- **P2：降级重试形同虚设——两处判据各自把路堵死**（`src/upstream.mjs`，实测）：
  - ① 上游这种 400 **不带 body**（空体），`parseUpstreamBody("")` 的 `type` 是空串，而 `retryBadRequest` 只认 `type === "ERR_BAD_REQUEST"` → 400 立即抛出，第 3 次的降级形态永远不可达。新增 `shouldRetryBadRequest(status, type, attempt)`：400 且（type 是 ERR_BAD_REQUEST **或空**）且 attempt < 2 才重试；`ERR_BN_LIMIT` 这类限流 400 仍不重试（白烧挑战）。
  - ② 降级体把档位写成 `reasoningEffort: ""`（= 不写该字段）。实测 `gpt-5.4-mini` **不带档位字段直接 400**（2/2），而 `"none"` → 200 —— 也就是说「最朴素的降级体」不是「没有档」，而是「该模型能接受的最朴素档」。新增 `fallbackEffort` 参数，`index.mjs` 传 `defaultEffort(definition)`（生图路径传 `"none"`）。
  - 修前实测（强制送 `medium`，绕开裁剪）：400 抛出（4085ms 失败）。修后同一调用：attempt 0/1 吃 400 → attempt 2 用 `fallbackEffort: "none"` → **HTTP 200，7.4s，回答 "降级成功"、finish_reason: stop**。
- **P3：`tinfoil/gpt-oss-120b` 的联网能力被漏报**（`src/context.mjs`）：live 目录里它的 `supportedTools` 含 `WebSearch`，实测 `web_search: true` → 200（1689ms），但静态兜底表写的是 `webSearch: false` → 目录取不到时 GUI 不显示「联网」标签、用户以为不支持。已改为 `true`，`tag` 变为「匿名可用 · 联网」。
- **本轮其余复审结论（无新缺陷，附数据）**：网关边角 7 项全绿——省略/未知 model（400/404）、空 messages（400 文案准确）、messages 非数组、生图模型走 chat（400 提示改走 /images/generations）、100 条历史（200，3898ms，答案正确）、`stream_options.include_usage`（200，尾帧带 usage）；畸形 unicode 6 项全 200（孤立代理、NUL、控制字符、零宽/方向覆盖符）；6 并发流式（其中 3 条中途断开）后立刻再发 3 条全部成功（无串话、worker 未被打死）；`magpie quota duckai --json` 正常出卡片；`src/checkin.mjs`、`src/usage.mjs`、`src/images.mjs`（WebP VP8X/VP8L/VP8、BMP CORE/INFO、PNG、GIF 解码）逐行复审。

# 1.1.14

**第十四轮自检**（210 → 212 个离线单测，契约体检 71 项保持全绿）。本轮用 `--experimental-test-coverage` 找无人覆盖的代码面，把火力集中在覆盖率最低的签到账本（`src/state.mjs`，行覆盖 30.8%、函数覆盖 6.67%），用一个真并发的跨进程探针打出一个 P1 数据丢失。

- **P1 数据丢失：多进程并发签到会「自报已确认、账本里却没有」**（`src/state.mjs`，实测）：账本是「读整份 JSON → 改 → 整份写回」的 RMW，锁只是 best-effort（拿不到就无锁写），于是每一次写入都会把「自己快照里没有的键」一起抹掉；1.1.7 加的「并集补写收敛循环」本身也是 RMW，照样被对端盖掉。修前同一探针（12 进程 × 8 键 × 5 轮，480 次签到）实测：**10 次 `claimed:true, persisted:true` 但账本里查不到该键**，账本 376/384、470/480，stderr 打出「并集补写 10 轮未收敛」。后果是真实的：用户当天被报「已确认签到」，第二天再签时账本认为昨天没签 → 连续天数归 1，且同一天可以重复签。
  - 实现（append-only 日志）：每次签到只往 `<账本>.journal` **追加一行** `{"id":…,"record":{day,streak,at}}`（`appendFileSync`，O_APPEND 小行写入不互相踩），整份 JSON 降级成「投影」（人读 + 老版本兼容）；`load()` = 投影 + 日志逐行合并（后写胜）。别人覆盖投影只会让投影陈旧，事实在日志里，**键不可能再被覆盖掉**。日志只追加不截断（一条约 80 字节，一天一账号一条）。
  - 顺带删掉整块互斥代码（`acquireLock`/`stealStaleLock`/`releaseLock`/锁常量，约 65 行）：append-only 不需要锁，`claimToday` 也不再同步阻塞宿主（原实现最多等 100ms）。
  - **读窗口重试**：并发写者用「删+改名」降级路径刷新投影时，读者会撞上极短的 ENOENT/EBUSY 窗口，读一次性失败会让整次签到被放弃（实测压力下有 2~3% 的读失败）。`readSnapshot()`/`readJournal()` 现在各自重试 3 次（间隔 1ms）才判定「读不到」。
  - 修后同探针：**480 次签到，报成功却丢键 0 次、诚实失败 0 次、账本 480/480**。
  - 回归用例（`tests/state.test.mjs`，10 → 12 条）：① 投影被别人整份覆盖 → 日志补齐；② 投影被删除 → 键仍在；③ 日志坏行只丢那一行；④ 残留 `.lock` 不再卡住签到；⑤ **12 进程 × 8 键 × 3 轮跨进程并发，一个都不丢**（原「两进程 300 键」用例升级）。
- **本轮其余复审结论（无新缺陷，附数据）**：`src/state.mjs` 边界探针 15 项全过（跨 UTC 日界 +1、断签重置、损坏 JSON 隔离副本保住原文、`__proto__`/`constructor` 键不被当成记录、字符串 streak 归一）；`src/errors.mjs` 未覆盖分支（信封解析失败、REFUSAL/INPUT_LIMIT/EXHAUSTED 分类、HTTP 400/404/429/5xx 文案）逐行复审；13 个模块全部可导入。

# 1.1.13

**第十三轮自检**（206 → 210 个离线单测，契约体检 71 项保持全绿）。本轮先落地上一轮留档的性能项，再把传输层并发/取消、异常消息形状两条线上路径实测一遍。

- **解释器探测的负结果完全不缓存**（cffi-transport.mjs，P2，实测）：`resolvePython()` 命中后永久缓存，但「没命中」只存成 `{ argv: null }`，而短路条件看的是 `resolved?.argv` —— 等于负结果压根不缓存：没装 curl_cffi 的机器上，**每个请求**都要把 `candidates()` 里二十来个位置重新 spawn 一遍（Windows 含 `py/python/python3` + `C:\Python313|312|311|310|39` + `%LOCALAPPDATA%\Programs\Python\*`）。修前实测连续 4 次请求 `8, 7, 8, 11 ms`（后续每次 8.7ms 纯浪费，装错版本的候选 `import curl_cffi` 失败可达 ~150ms/个）；修后 `10, 0, 0, 0 ms`。
  - 实现：新增 `PYTHON_MISS_TTL_MS = 30_000` 负缓存截止时间戳；`invalidatePython()` 作为唯一失效入口（`cffiFetch` 的 ENOENT/EPIPE/spawn 路径、测试复位），**清 `resolved` 的同时清负缓存**——用户刚装好 python 却被旧负结果挡住 30 秒，比省下 20ms 糟糕得多。
  - 4 条回归用例：① 探不到时第一次全量探测、窗口内 0 次 spawn；② 负缓存过期后自愈命中且命中后永久缓存；③ 并发调用只探测一轮（`resolving` 去重不被负缓存破坏）；④ 真实 ENOENT 之后 `resolved` 与负缓存同时清零（下一个请求立刻可重探）。
  - 探测实现与观测点通过 `__testables.pythonProbe`（`setImpl` / `setMissTtl` / `state` / `reset`）注入，生产路径永远走真实 `probe()`，且 `reset()` 会把 TTL 与注入还原成出厂值。
- **本轮复审结论（无新缺陷，附实测）**：`src/cffi-transport.mjs` 的 `Worker` 状态机（`busy` 只由 `pump/finishTask` 管理、`dead` 带 proc 归属判定、`kill` 先摘引用再 kill、`ensureProc` 不重置 `busy`、`failStream` 三条收尾路径、`firstPullTimer` 对 locked 流走 `channel.abort`）逐行看完；线上实测并发两条流式请求（`甲`/`乙` 各自正确、无串线）、中途断开后新请求 2370ms 正常完成；异常消息形状 `content` 数组分片 / `assistant tool_calls + tool 结果` / 仅 assistant / `max_tokens+stop` 四种全部 200 且语义正确；13 个模块全部可导入（0 失败）。

# 1.1.12

**第十二轮自检**（202 → 206 个离线单测，契约体检 71 项保持全绿）。本轮从「线上实证」入手：拿 `magpie provider refresh duckai` 当探针，直接把「插件取不到厂商模型列表」这条软失败钉成了硬 bug，并为这一类「用了没导入的常量」补了一台静态扫描器。

- **`listCatalogue` 引用未导入的 `CATALOGUE_TIMEOUT_MS` → 模型目录永远拿不到真货**（upstream.mjs，P1，线上实证）：第十轮给目录/状态/续期三通道加 `plainFetchFor(fetchImpl, timeoutMs)` 时，`listCatalogue` 传的 `CATALOGUE_TIMEOUT_MS` 只存在于 `context.mjs` 的导出里，upstream.mjs 的 import 列表忘了它——于是**每一次**调用都在函数第一行炸 `ReferenceError`（不是 catch 里的边角路径，是入口第一行），异常被 `refreshCatalogue` 吞成「目录拉取失败」→ 退回静态表 + `FELL_BACK` 标记：模型目录永久停留在硬编码的 10 条，上游新增/改名/改档位一律看不到，`refresh-models` 卡片动作和 `magpie provider refresh <id>` 一起报失败。
  - 修前实测（探针直调 `listCatalogue`，带代理出口）：`listCatalogue(20s) 失败 1ms | ReferenceError status=- | CATALOGUE_TIMEOUT_MS is not defined`；同进程 `magpie provider refresh duckai` 输出 `magpie: Duck.ai couldn't list its models: the plugin couldn't get its vendor's list`。
  - 修后实测（同一探针）：`listCatalogue(20s) OK 1262ms | 模型数=10`、`listCatalogue(6s) OK 865ms | 模型数=10`；插件自身 `models()` 返回 `models() 1235ms | 条目=7 | 兜底标记=无`（匿名通道 6 个免费模型 + 1 个生图模型，`FELL_BACK` 消失）。
  - 顺带把 `withTimeout(signal, 6_000)` 改成 `CATALOGUE_TIMEOUT_MS`，两处预算同源，避免下一次改常量时又漂移。
  - 为什么 202 个单测没抓到：第十轮的用例只断言「目录拉取失败要回退静态表」——`ReferenceError` 被吞掉后回退照样发生，用例全绿；没有任何用例走过**成功路径**。本轮补上成功路径用例（假 fetch 返回目录 → 必须解析出正文、必须带 `x-vqd-accept`、必须带预算 signal）。
- **新增静态守卫：全大写常量「用了没声明」扫描**（`tests/audit-round12.test.mjs`，护栏）：这类 bug 的共同形状是「某个文件引用了项目里存在的常量名，但本文件既没声明也没导入」，运行时只在被调用的那一刻炸、而且多半被 catch 吞成软失败，靠人工通读很难发现。扫描器用状态机剥掉注释/字符串/模板/正则字面量（正则 vs 除号的经典判定），再核对每个 `ALL_CAPS_WITH_UNDERSCORE` 记号是否在本文件声明、导入或作为对象键出现；自带一条「扫描器自测」用例（能抓 `MISSING_CONST_MS`、不误报正则里的 `LIMIT_CONVERSATION`/字符串里的词），对当前仓库输出 `0 处`。把导入删掉复测：两条用例同时失败，并精确点出 `src\upstream.mjs:398 CATALOGUE_TIMEOUT_MS` / `:404 CATALOGUE_TIMEOUT_MS`。

# 1.1.11

**第十一轮自检**（195 → 202 个离线单测，契约体检 71 项保持全绿）。本轮把此前只抽读的 `src/history.mjs`、`src/models.mjs`、`src/usage.mjs`、`src/context.mjs`、`src/checkin.mjs`、`src/auth.mjs`、`index.mjs`（cards/loader 全段）、`src/relay.mjs`（帧解析与流式出口）逐行审完，并用探针实测解释器缺失、重复 id 目录、n 校验三条路径，共 6 项修复：

- **同 id 目录条目整条覆盖 → 丢 free 标记与能力字段**（models.mjs，P1）：`adoptCatalogue` 用 `byId.set(id, {...})` 逐条覆盖，上游按 accessTier 分组返回同一模型（`[{id:"x",accessTier:["free"],supportedReasoningEffort:["low"],supportedTools:["WebSearch"]},{id:"x",accessTier:["plus"]}]`）时后一条把前一条的 free 标记、efforts、webSearch、name 全抹掉：① 匿名用户看不到本该免费的模型（可见性取决于目录条目先后顺序）；② `variants` 消失、联网标签消失、名字退化成 id。实测（探针合成同 id 两条）：修前 `name=重复项（后者胜） variants=undefined tag=匿名可用`（无联网）；修后 `name=重复项（前者胜） variants=["low"] tag=匿名可用 · 联网 free=true`。改为逐字段合并：accessTier 取并集、字段缺失沿用已有值、显式空数组仍然尊重（不复活静态兜底）。线上当前目录 10 条无重复，此修复对现行数据零行为变化。
- **最小间隔打点被挑战求解吞掉**（upstream.mjs，P2）：`takeChatGap` 里 `lastChatAt = Date.now()` 打在 `manager.acquire()`（挑战 GET + jsdom 求解，实测数秒）**之前**，于是「间隔」量的是 acquire 之前的时间点：两次真实 chat POST 的间隔可能只有 acquire 耗时（800ms < MINIMUM_GAP_MS=1500ms），上游最小间隔形同虚设、撞 429/418；反过来 acquire 失败（挑战 418）时又白烧一个间隔槽。改为等待（takeChatGap）与打点（markChatSent，紧贴 sendChat）分离，`__testables` 增 `markChatSent`/`gapSnapshot`。
- **解释器不可执行时报错退化成 `write EPIPE`**（cffi-transport.mjs，P2）：spawn 失败（解释器运行中被卸载/权限不足）时 Node 只异步派发 `error`，第一个请求先撞 `write EPIPE`（实测：`Error code=EPIPE write EPIPE`），消息里既无 ENOENT 也无 `pip install curl_cffi` → 探测缓存不失效，用户永远看不到「请安装 python」。改为 spawn 后同步判 `!proc.pid` 抛 503+清晰文案（含 `pip install curl_cffi` 以便缓存失效），并给稍后的 `error` 事件挂空监听；`cffiFetch` 的缓存失效判据补 `EPIPE`。修后实测：`ApiError status=503 无法启动 curl_cffi 传输进程（...）：解释器不存在、不可执行或已被卸载。请安装 python3 并执行 pip install curl_cffi`。判定只对真实 spawn 生效，注入的假进程不受影响。
- **`n` 校验宽松**（images.mjs，P2）：`Number(body.n)` 把 `true`/`[1]`/`"1"` 都当 1 接受，`[2]` 又报「收到 2」。改为只收整数 number，其余一律 400 并回显原始 JSON（修后：`n=true/"[1]"/"1"` → 400，`n=1` → 接受）。
- **目录 TTL 常量漂移**（models.mjs/context.mjs，P2）：`CATALOGUE_STALE_MS` 是死常量，models.mjs 里硬写 `600_000` 两处、失败退避 `30_000` 无名字。改为引用 `CATALOGUE_STALE_MS` + 新增 `CATALOGUE_FAILURE_TTL_MS`（600s 成功 TTL / 30s 失败退避边界由测试钉住）。
- **死常量 `TAG_VISION`**（context.mjs，P2）：本通道不转发附件（`INPUT_MODALITIES.image=false`），`def.vision` 采集后从未被消费；挂着 `"能看图"` 标签常量只会诱使后来者给模型打假标签。删除常量，并在 `adoptCatalogue` 注明 vision 仅留档。

# 1.1.10

**第十轮自检**（188 → 195 个离线单测，契约体检 71 项保持全绿）。本轮逐行审完剩余未深审的 `src/upstream.mjs`、`src/auth.mjs`、`src/errors.mjs`、`src/images.mjs`、`bin/transport.py`，共 15 项修复：

- **目录刷新 catch 的 ReferenceError**（index.mjs，P1，修前探针实证）：上一轮把 `const generation = models.catalogueGenerationNow()` 放进 try 块，catch 却引用它——任何目录拉取失败（网络失败/6s 超时/5xx/非 JSON）都变成 `ReferenceError: generation is not defined`：`markCatalogueFailure` 永不执行（失败退避失效 → 每次 models() 都重打 /models）、`refresh-models` 卡片动作抛错、`ensureCatalogue` 整体 reject。修前探针（临时 worktree 跑未修复代码）：`models() 抛错 → ReferenceError - generation is not defined`；修后回退静态表 + FELL_BACK 标记。
- **目录/状态/续期三通道绕过代理出口**（upstream.mjs，P1）：早先只有挑战 GET 被 `challengeFetchFor` 包装，`listCatalogue`/`readStatus`/`refreshSubscriptionToken` 裸用宿主 fetchImpl——代理环境下 chat/挑战走代理、这三条走直连：目录 403 恒走静态表、额度卡片永远「读取失败」、最严重是订阅续期失败把仍有权益的账号标 expired 摘号，且 refresh cookie 从另一 IP 发出本身是风控特征。新增 `plainFetchFor`：设置了代理出口时三条通道走 `cffiFetch` 同一出口，无代理环境保持原 fetchImpl（零行为变化）。
- **`takeChatGap` 三处内联 499**（upstream.mjs，P1）：CHAT_TIMEOUT_MS 预算在排队/间隔等待窗内到期时被记成「用户取消」（499），与已修的 499≠504 规则矛盾——改用 `cancelError(signal)`（TimeoutError → 504）。
- **续期 429/5xx 压成 502**（upstream.mjs，P1）：429 丢限流语义（无 retryHint → 网关指数重试 30–50s 挂死）、5xx 应 503、上游原因不读——改为读 body 走 `classifyUpstream` 同源分类。
- **本地求解失败伪装「上游不可用」**（upstream.mjs，P2）：ChallengeError 的 `challenge_solve_failed/decode_failed/result_invalid/version_*/timeout` 落进 503+upstream 兜底 → 网关无限重试、每次重跑注定失败的 jsdom 求解——现在按 type 分流 fail-fast 500+challengeFailed。
- **降级重试梯两处错位**（upstream.mjs，P2）：独立 400 ERR_BAD_REQUEST（没先吃 418）永不触发降级（门槛 `attempt === 1` → `attempt < 2`）；生图请求降级成 `image:false` → 必然「无图 502」白烧一次挑战（降级保留 image 标志）。
- **`asApiError` 把用户取消记成 504**（errors.mjs，P2）：裸 AbortError → 499 invalidRequest、TimeoutError → 504，与 transport 层同一规则对齐。
- **403 鉴权判据漏 code**（errors.mjs，P2）：`{error:{code:"auth_expired"}}`（无 type 字段）落进 503+kept → 登录失效不被标记；判据并入 `body.code`。
- **SSE 中途错误帧两处缺陷**（bin/transport.py，P1）：① 注入帧缺前导 `\n`——最后写出的 chunk 停在行中间时错误帧拼进残行被 SSE 解析丢弃 → 客户端拿到截断却标记完整的 200；② 读超时恒报 502——按异常类型给 504/ERR_UPSTREAM_TIMEOUT，与 meta.error 路径分类对齐。
- **meta.headers 报告压缩表示**（bin/transport.py，P2）：curl_cffi 已自动解压正文，剔除 `content-encoding`/`content-length` 防止按头处理字节的调用方拿到坏数据。
- **body 类型协议不对称**（bin/transport.py，P2）：对象/数组经 JSON 往返还原后 curl_cffi 会表单编码 dict、list 异常——python 侧统一回 JSON 文本。
- **限流常态丢 TLS 复用**（bin/transport.py，P2）：早先任何异常无条件 `session.close()`——现在仅流阶段（meta 已发出）或连接类错误才丢弃会话，429/DNS 类失败保留连接池。
- **spawn 失败报错退化**（cffi-transport.mjs，P2）：解释器被卸载的 ENOENT 只置 dead 不落 channel → 任务收到 TypeError、探测缓存永不清——现在 `channel.abort(error)` 走正规路径。
- **BMP CORE 头垃圾尺寸**（images.mjs，P2）：12 字节 BITMAPCOREHEADER 的宽高是 2 字节 LE，早先按 4 字节读出 `width|planes<<16` 垃圾值——按 DIB 头长度分型。

# 1.1.9

**第九轮自检**（178 → 188 个离线单测，契约体检 71 项保持全绿）发现的 11 项修复。本轮首次逐行审完 `src/relay.mjs`、`src/challenge.mjs`、`src/state.mjs`、`src/checkin.mjs`、`src/cffi-transport.mjs` 全文（前几轮只抽查过）：

- **签到账本读失败不再伪装成空账本**（state.mjs，P1）：`load()` 对「文件存在但读失败」（Windows AV/索引器独占句柄的 EBUSY/EPERM 是现实场景）早先 `catch { return {} }`，claimToday 会以「单键账本」覆盖落盘——一次瞬时 IO 错误静默抹掉全部账号的 streak 历史，且此时原文件并未损坏、`quarantineCorrupt` 不会留副本，并集补写也救不回（没有任何进程目睹过被抹的键）。现在读失败返回 `null`，写分支跳过本轮（读失败时 `claimToday` 返回 `persisted:false`，绝不虚报）。
- **并集补写不收敛不再静默**（state.mjs，P2）：补写循环 10 轮耗尽仍未收敛时，早先与「已收敛」返回完全相同、零信号；现在 `console.error` 输出缺失键数量与列表（陷阱 #96 的流水不能悄悄缺页）。收敛判据同时升级：除了「键都在」，我们自己的键还必须仍是本轮写的 `day`。
- **注释与实现对齐**（state.mjs，P2）：主循环注释「最多 3 次」实为 8 次，文件头同步更正。
- **`idleMs` 负值不再把看门狗夹成 1ms**（relay.mjs，P2）：早先 `Number(idleMs) || 120_000` 挡不住 truthy 的负数，`Math.max(-5,1)` 夹成 1ms → 实测 `idleMs:-5` 时 11ms 内抛 504「上游流空闲超时」，源每 10ms 出一帧都输给窗口。现在 0/负数/NaN 一律回落默认 120s（`Number.isFinite(n) && n > 0` 才采用调用值）。
- **JSON 帧尾 `[DONE]` 的 terminal 不再丢失**（relay.mjs，P2）：正文非空 + 帧尾带 `[DONE]` 时，裸文本路径给 `terminal:true`、JSON 路径只给 text——同一形态「你好[DONE]」两条路径结论相反，终结只能靠后续裸 `[DONE]` 帧或断流兜底（多等一轮 IO）。现在与裸文本路径同源。
- **帧层认字符串 error 形状**（relay.mjs，P2）：`{"error":"boom"}` 早先 `envelopeOf` 不下潜、`isError` 全假、`role` 空、`textOf` 空 → `kind:"ignored"`，错误被静默吞掉退化成 502 通用空回答。body 层 `parseUpstreamBody` 明确认这种形状（errors.mjs 的 message 候选第一条），帧层现在补齐同源：`isError` 增加 `typeof body.error === "string"` 分支，message 提到顶层让 `errorFromFrame` 分类正确。
- **挑战求解失败保留滚动链**（challenge.mjs，P2）：`_ensureSolvedLocked` 早先在 `await _solveLocked` 之前就清空 `_pending`，求解超时/异常（jsdom 求解确实可能挂）会让下一次 acquire 强制重取 `/status` —— 文件头注释写明「每个请求都重取 /status 会让上游每隔一个请求 418 ERR_CHALLENGE」。现在成功才清、失败回填，与 `init()` 的失败路径对齐。
- **`fetchCapabilitiesWithHeaders` 持锁**（challenge.mjs，P2）：早先裸调 `_ensureVersionLocked`，违反「`_Locked` 方法必须持 mutex」的全类契约，与并发 `acquire()` 竞争会双重 fetch、`_version` 后写覆盖先写。现在整体包进 `this._mutex.run(...)`。
- **非法 base64 的 `challenge_decode_failed` 分类复活**（challenge.mjs，P2）：`Buffer.from(x,'base64')` 对非法字符不抛错、静默解码出垃圾字节，早先的 catch 是死代码。现在解码后做往返校验，不匹配才算非法。
- **jsdom 诊断线索不再丢弃**（challenge.mjs，P2）：`jsdomErrors`（realm 内部异常收集）早先收集了却从不使用；现在附进 `challenge_solve_failed` 的 meta（最多 5 条）。同轮补上「iframe 在但文档不完整」中间态的 `envFallbacks` 计数 + warn（早先静默跳过 layout shim，layout 探针算出全 0 → 418 且日志无降级痕迹）。
- **语义口径固化**（checkin.mjs）：兜底共享键（无凭据 `duckai`、匿名共享哈希）与「429/登录失效当天不落账 → streak 归 1」的「只认实证」口径补注释说明，均为有意设计。

# 1.1.8

**第八轮自检**（172 → 178 个离线单测，契约体检 71 项保持全绿）发现的 6 项修复：

- **双 `Duck.ai:` 前缀清零**：上一轮只修了 chat 未知模型 404 一处，实测网关回包 `Duck.ai: Duck.ai 不提供这个模型：…` —— 宿主会给 provider 错误再拼一层前缀，插件文案自己带 `Duck.ai` 开头就必然双前缀。本轮清掉全部 9 处出口：`classifyUpstream` 的 418 两种成因、ERR_MODEL 404、ERR_COUNTRY、5xx、无法归类兜底（errors.mjs），挑战端点 401/403 与连不上挑战端点/上游（upstream.mjs），生图 404（index.mjs），生图 size 400（images.mjs）。
- **404 空体状态自重复**：`classifyUpstream(404, "")` 实测回 `上游返回 HTTP 404：HTTP 404`（detail 兜底值就是 `HTTP ${status}`，模板又写死一遍；宿主还要追加 `(HTTP 404, model_not_found)` 尾巴 → 状态出现三遍）。400/413、5xx、兜底 502 四个分支同型修复：body 无可读信息时只说一遍状态。
- **错误信封补 `param: null`**：非流式 `errorResponse` 与流式 `errorFrame` 的 error 对象都补上 OpenAI 约定的 `param` 字段；直连 /v1 的严格 SDK 按字段集解析时不再走「未知形状」分支。
- **额度卡片取消不污染缓存**：`cachedStatus` 早先把「调用方取消」（额度卡片关掉、签到面板换页 abort）当真实失败写进 statusCache（失败 TTL 5s），期间同账号 signal 完好的 caller 拿到同一份假失败还多打一次上游；现在 `signal.aborted` 时不写缓存。
- **dispose 与在途目录刷新的世代竞态**：off/on 重构插件时（`resetCatalogue`），老实例在途的 `refreshCatalogue` 落地后会把「旧目录 + 新时间戳」写回模块级缓存（或把失败退避记上），新实例误判「目录还新鲜」跳过首次刷新。给目录加世代计数（与 upstream 挑战链的 challengeGeneration 同型），世代不匹配的落地整份丢弃。
- **第八轮回归测试**（tests/audit-round8.test.mjs，6 条）：信封 param、双前缀清零、状态去重、429 Retry-After / signIn 头 / asApiError 透传、adoptCatalogue 世代守卫、cardActions 门禁（=== true 才给 3 个动作）。
# 1.1.7

第六轮自检批次 C 的第二部分：**契约体检从 5 项扩到 71 项**、**订阅过期闸**、**生图尺寸实测**、**付费档显式 free:false**、**CI 从「只跑单测」扩到「跑体检 + 核包」**。回归 **164 → 172**，`npm run check` **5/5 → 71/71**。

## scripts/check.mjs：5 项 → 71 项契约体检

修前只有 5 项环境探测（插件入口能 import、jsdom、python+curl_cffi、transport.py 在、许可证在），
技能 §8-B step 2 要求的「发布前跑契约断言」实际是空的：manifest 字段、config 幂等、loader 不抛、
cardActions 门禁、指纹同源、编码卫生、密钥泄漏，一项都没人查。现在分 6 组 71 项，全程离线：

| 组 | 项数 | 代表性断言 |
|---|---|---|
| manifest | 15 | 单函数导出无 `export default`、`engines` 与当前 Node 相容、icon 是合法 SVG data URL、依赖只有 jsdom |
| manifest ↔ 仓库 | 7 | CHANGELOG 有当前版本段落、registry-entry 与 package.json 不打架、`.gitignore` 挡住 `__pycache__` |
| 插件契约（行为） | 21 | `await config(cfg)` 返回 **void** 且逐字段回填、已有值不覆盖；`loader.fetch` 未知路径返回 Response（永不抛）；生图端点未知 model 直接 404 不打上游；`cardActions === true` 时 `auth.usage()` 才带 3 个 actions（`id` 为 open-duckai/open-plans/refresh-models） |
| 源码级不变量 | 15 | UA 大版本 == `impersonate` 大版本、`context.ICON` == `package.json` 的 icon、`CHARS_PER_TOKEN === 4`、KEEPALIVE_FRAME 整帧锚定且支持带值标记记、TAIL_MARKERS 的 `\s*` 在重复组里、`api.id` 而非 `apiId`、`toolcall`/`tool_call` 两种拼写都在、transport.py 每请求前清 cookie jar |
| 编码卫生 | 3 | **全仓 0 处 U+FFFD**、源码无字面 BOM（tests/ 除外，那是剥 BOM 的夹具）、测试无 `.only` |
| 密钥扫描 | 1 | 全仓（排除本脚本与测试夹具）扫 OpenAI 风格 key / 硬编码 JWT / 凭据字面量 / 鉴权头 / 私钥 |
| 环境 | 5 | jsdom、python+curl_cffi、**本机 curl_cffi 是否支持当前 impersonate 目标**、transport.py 可编译 |

本轮它当场抓出 3 个真问题：`bin/transport.py` 与 `src/context.mjs` 各有 3 个 U+FFFD（本轮编辑自己带进来的）、
`context.ICON` 与 `package.json` 的 icon 美术不一致（context 多一条白色飘带）。两处乱码已修，icon 以
`context.ICON` 为准同步进 manifest（882 字符），并由体检钉死相等。

## 订阅过期闸：statusOfAuth 从不看 JWT 的 exp

`src/auth.mjs` 里早就有 `subscriptionValid(meta, now)`（`meta.expires < now` 即失效），但 `statusOfAuth`
从不调用它：过期订阅照旧报成已登录、照旧给出全部 `paidIds`。后果是宿主把付费模型列出来，用户一点
就是上游 401，而那个 401 被记成「上游错误」而不是「登录已失效」，账号永远不会被送去刷新。

修后：`subscriptionValid` 不通过就不给 `plan`/`entitlements`/`paidIds`，并新增 `expired: true` +
`signIn: "expired"`；`label` 保留邮箱（还认得出是哪个账号），`now` 可注入（测试能钉住过期判断）。
匿名与空账号路径不受影响。

## 生图：尺寸不再缺席，400 文案不再自相矛盾

- 删掉死代码 `const SIZES = new Set([...])`（4 元素白名单，从未参与判断）。
- 修前 `size` 有两条各自可达的 400，文案互相矛盾：`"1024x1024"` 先过白名单、再撞第二条，
  一条说「只接受 auto，收到 1024x1024」，另一条说「请省略 size 或用 auto」。现在合成一条，
  文案带上实际收到的值。`" AUTO"` / `"auto "` 归一化后放行。
- 新增 `imageSizeOf(base64)`：解 PNG IHDR、GIF 逻辑屏、BMP、WebP（VP8X/VP8L/VP8）、JPEG SOFn
  头部，给出真实宽高与格式；只切前 262144 字符 base64，任何失败返回 `null`（不抛）。
- `imageResponseBody` 在上游没给 `width`/`height` 时用实测值填 `size` 与 `mime_type`
  （jpg → `image/jpeg`），上游给了就以上游为准。`usage` 一律不编造：生图回包里没有 token
  用量就不给这个键（已由新测试钉死）。

## 模型表：付费档显式 free:false

修前 `tier === "free"` 才展开 `{ free: true, rate: 0 }`，付费档（`plus`/`pro`）**一个键都不带** →
宿主拿到 `undefined` 而不是 `false`，「是否免费」的布尔判断全落默认路。现在恒给
`free: <bool>`，`rate`/`cost` 仍按设计省略（订阅制没有可信的每 token 单价，宁可不给也不编）。

`index.mjs` 的额度计数同步修正：`freeCount`/`paidCount` 排除 `IMAGE_MODEL_ID`。修前生图模型
（`tier: "free"`）被算进 `freeCount`，于是卡片报「6 个免费模型」而宿主实际列出 7 条
（实测 `magpie plugin list`：`duckai (Duck.ai, 7 models)`）。

同一口径也修到了「刷新模型目录」这个卡片动作的回执：修前它用 `allModelIds()` 的全量条数（7），
额度卡片用 `freeCount`（修前也是 7），修后两处都是 6 个**对话**模型。离线实测：

```
宿主模型表条数 = 7 → gpt-6-luna, gpt-5.4-mini, claude-haiku-5-5, mistral-small-2603,
                    tinfoil/gpt-oss-120b, tinfoil/gemma4-31b, gpt-image-2-5
修前 freeCount（含生图）= 7   修后 freeCount（排除 gpt-image-2-5）= 6
修前动作回执 =「模型目录已刷新（7 个匿名模型）」
修后动作回执 =「模型目录已刷新（6 个匿名对话模型）」
```

装到宿主后端到端确认：`magpie quota duckai --json` 的额度窗口 `display` 是
`"6 个匿名模型 · 每日 00:00 UTC 重置"`（这段文案由 `usage.mjs` 的 `${modelCount} 个匿名模型`
拼出来，`modelCount` 就是修好的 `freeCount`），三个卡片动作 `open-duckai` / `open-plans` /
`refresh-models` 都在（说明 1.1.5 把门禁收紧成 `cardActions === true` 之后，真实宿主仍然开着这个开关）。

## 空目录也吃退避

`adoptCatalogue` 遇到 HTTP 200 + `models: []` 返回 `false`，但 `refreshCatalogue` 修前直接
`return false`，**不记失败时间戳** → `catalogueStale` 立刻又是 `true`，每次 `provider.models()`
都重打一遍 `/models`，每遍最坏等满 `CATALOGUE_TIMEOUT_MS`。现在与 catch 分支一样调
`markCatalogueFailure()`。离线实测：

```
adopt 空目录 = false
记失败前 stale(1001) = true          ← 修前：下一毫秒就再打一次
记失败后 stale(1001) = false  stale(31000) = true   ← 修后：30s 退避
```

## 错误文案不结巴

宿主会在 provider 错误前再加一层 `Duck.ai: ` 前缀，插件自己的文案又带 `Duck.ai` →
实测网关 404 回包是 `"message":"Duck.ai: Duck.ai 没有这个模型：no-such。…"`。插件侧去掉前缀。

## CI

- 新增 `.github/workflows/ci.yml`：push/PR 都跑，Node **20/22/24** 矩阵（`engines` 下限 + LTS + 开发机版本）、
  `pnpm install --frozen-lockfile`（仓库锁文件是 pnpm 的 `lockfileVersion: '9.0'`）、`npm test`、
  `pip install curl_cffi` 后跑 `npm run check`（不装 curl_cffi 那一项在 CI 里恒红，体检就成了噪音）、
  tarball 内容与 `files` 字段核对（不许混进 tests/scripts/node_modules，必须含 bin/transport.py 与 LICENSES）、
  version 与 CHANGELOG 一致。
- `publish.yml`：`npm install` → `pnpm install --frozen-lockfile`（修前 CI 自己解依赖，装出来的树与本机不是同一棵）、
  加契约体检、加 tag/`package.json`/CHANGELOG 三方一致校验、加 tarball 白/黑名单核对、
  `npm publish --access public --provenance`（`id-token: write` 已在 permissions 里）。
  体检里 `bin/transport.py` 的语法检查从 `py_compile` 改成 `ast.parse`：功能相同，
  但 `py_compile` 每次运行都在仓库里落一个 `bin/__pycache__/`（1.1.6 那次就是被它脏了 `git add -A`），
  `ast.parse` 纯解析零落盘。

## README 事实纠正

- 匿名通道是 **6 个对话模型 + 1 个生图模型**，宿主里共 7 条（修前写「6 个免费模型」，与 `plugin list` 对不上）。
- `magpie accounts checkin` 是 **WorkBuddy 专用**命令（CLI 帮助原文：`WorkBuddy's daily check-in`），
  不会调用插件的 `auth.checkin` 钩子；插件签到走「设置 → 用量 → 插件 → Daily check-in」。修前把它写成手动入口。
- `npm test` / `npm run check` 需要**完整克隆**：npm 包按 `files` 只发运行期文件，装出来的包里没有 tests/ 与 scripts/。
- 新增「请求参数」表：上游只认消息数组 + 模型 + 思考档 + 联网开关，`max_tokens`/`stop`/`temperature`/`top_p`/
  `n`/`logprobs` 一律**诚实忽略**（不报错也不假装生效），`tools`/`tool_choice` 同理（模型表两种拼写都是 false）。
- 单测数 164 → 172。

## 签到账本：并集补写从「单次」改成「循环到收敛」

`claimToday` 的写后复核（⑤）只证明「我们的键在」，证明不了「别人的键没被我们盖掉」。1.1.6 的并集补写
是**单次** `save`，而补写本身也是一轮「重读 → merge → 写」，同样可能被对端紧接着的写入盖掉 ——
实测带 I/O 压力连跑全量测试，`P0-4 两个进程各 claim 150 个 key` 仍偶发 299/300（约每 3 轮 1 次）。
修后补写循环最多 10 轮：每轮以磁盘现状为准做并集（expected 里有而磁盘缺的键补回、磁盘上更新的值保留），
写完复核全部 expected 键都在才算收敛，不收敛让别的进程放手再来。操作幂等且只增不减，双方都在补写时收敛。

验证：`tests/state.test.mjs` 单文件带 I/O 压力连跑 **15 轮全绿**；全量 `tests/*.test.mjs` 带同样压力
连跑 **10 轮全绿**（172/172 × 10）。修前同条件约每 3 轮出现 1 次 `299 !== 300`。
## 测试

164 → **172**：新增 `tests/audit-round7.test.mjs` 8 条（PNG/JPEG/GIF/WebP 尺寸自解、解不出返回 null、
上游宽高优先、生图回包不带 usage、size 400 单条且文案自洽、JWT 过期闸三态、付费档 free:false、
模型 404 文案不结巴）；`tests/models.test.mjs` 3 处 `free === undefined` 断言改成 `free === false`
（那 3 条原本钉的是修前行为，现在钉新契约）。全量 `172/172`，`npm run check` `71/71`。
# 1.1.6

第六轮自检的批次 C 第一部分：**指纹统一**、**传输层账号串号**、**目录刷新孤儿请求**，再加 4 处假绿测试整备。回归 **162 → 164**，`npm run check` 5/5。

## 指纹三方统一（风控特征）

修前同一个插件自述了三个不同的 Chrome 版本：

| 位置 | 修前 | 作用 |
|---|---|---|
| `src/context.mjs` `UA` | Chrome/**141** | 请求头里的 `user-agent`，也是挑战求解的输入（`x-vqd-hash-1` 把 UA 哈希进去） |
| `src/cffi-transport.mjs` 默认 `impersonate` | **chrome136** | curl_cffi 的 TLS/JA3 + HTTP2 指纹 |
| `src/challenge.mjs` `DEFAULT_USER_AGENT` | Chrome/**156** | 求解器兜底 UA（生产路径总是显式传，但忘传就会用 156 求解、拿 141 发请求 → 挑战必败） |
| `bin/transport.py` 默认 | **chrome136** | node 侧没传 `impersonate` 时的兜底 |

UA 是应用层自述、`impersonate` 是传输层指纹，两者大版本对不上是最容易被风控抓的特征；而本机 curl_cffi 0.17.0 根本**没有 chrome141**（实测支持列表：136/142/145/146/150/151/152）。

修后统一到 **142**：`context.UA` → Chrome/142.0.0.0，新增单一来源 `context.IMPERSONATE = "chrome142"`（`cffi-transport` 的两处默认值改成引用它），`bin/transport.py` 默认同步成 `chrome142`，`challenge.DEFAULT_USER_AGENT` 改成 `import { UA } from "./context.mjs"` 复用同一个常量。

- 真上游验证（工作树直连，走 `http://127.0.0.1:7897`）：`GET https://duck.ai/` → **200 · 27305 字节 · 1968ms · 被拦=false**，`<title>Duck.ai by DuckDuckGo. Private AI chat. Free.</title>`；求解器兜底 UA 与 `context.UA` 同源 ✓。
- 新增 2 条回归把这条约束钉死：`UA 大版本 == impersonate 大版本` 且该版本必须在 curl_cffi 支持列表内；`bin/transport.py` 的默认值 / cookie 清理 / 超时元组不许与 node 侧漂移。

## bin/transport.py：同线路多账号不再串号

`Session` 按 `(impersonate, proxy)` 复用，而同一条代理线路上会跑**不同账号**（Authorization 头不同、cookie jar 相同）：上一个账号响应里的 `Set-Cookie` 会被下一个账号的请求原样带上。修后每次请求前 `session.cookies.clear()`——TLS/HTTP2 连接与指纹照旧复用，省下的握手一点没多花。

顺带把 `timeout=timeout` 改成 `timeout=(min(15, timeout), timeout)`：修前只给标量，curl_cffi 把它同时当连接与读超时，代理端口不通时要**干等满 180 秒**才失败；现在连接段 15 秒、读段仍按调用方给的窗口（流式需要长读超时）。

## index.mjs：目录刷新的孤儿请求

`ensureCatalogue` 只等 6.5 秒就放行，但 `listCatalogue` 修前不带任何 `signal` → 底层请求一直挂着：既是白占出口的孤儿请求，又让 `catalogueInFlight` 迟迟不清空，后续所有刷新都被 `if (catalogueInFlight) return` 跳过（目录一次卡住就长期不更新）。现在传 `AbortSignal.timeout(CATALOGUE_TIMEOUT_MS)`（6 秒），超时走既有的 `markCatalogueFailure()` + 30 秒退避。

## state.mjs：并发丢键（300 → 299）

`claimToday` 的自我复核只能证明「我们的键在磁盘上」，证明不了「别人的键没被我们盖掉」。实测两个进程各 claim 150 个不同 key 时偶发只剩 **299**（`AssertionError [ERR_ASSERTION]: 期望 300 个 key 全部落盘，实际 299`）：A 在 `load()` 之后、`rename` 之前，B 写进了自己的键；A 的快照里没有 B 的键，A 覆盖之后 B 的键永久消失，而 A、B 各自的写后复核都已经通过了。锁是 best-effort（`LOCK_ATTEMPTS` 次拿不到就无锁继续，绝不死等），所以不能指望它兜住。

修后在写后复核通过的位置加**并集补写**：再 `load()` 一次，把「快照里有、磁盘上却没有」的键补回去（`save({ ...expected, ...after, [id]: record })`，磁盘上更新的值一律保留）。并集操作幂等且只增不减，两个进程同时补写也会收敛。`tests/state.test.mjs` 连跑 **15/15 全绿**（修前同一轮全量测试里就出现过 299/300）。

## 签到账本：并集补写从「单次」改成「循环到收敛」

`claimToday` 的写后复核（⑤）只证明「我们的键在」，证明不了「别人的键没被我们盖掉」。1.1.6 的并集补写
是**单次** `save`，而补写本身也是一轮「重读 → merge → 写」，同样可能被对端紧接着的写入盖掉 ——
实测带 I/O 压力连跑全量测试，`P0-4 两个进程各 claim 150 个 key` 仍偶发 299/300（约每 3 轮 1 次）。
修后补写循环最多 10 轮：每轮以磁盘现状为准做并集（expected 里有而磁盘缺的键补回、磁盘上更新的值保留），
写完复核全部 expected 键都在才算收敛，不收敛让别的进程放手再来。操作幂等且只增不减，双方都在补写时收敛。

验证：`tests/state.test.mjs` 单文件带 I/O 压力连跑 **15 轮全绿**；全量 `tests/*.test.mjs` 带同样压力
连跑 **10 轮全绿**（172/172 × 10）。修前同条件约每 3 轮出现 1 次 `299 !== 300`。
## 测试整备（4 处假绿）

- `tests/usage.test.mjs`「连续两天累加 streak」：修前依赖上一条测试先给 `uid:"u1"` 写下 12-07 的记录，**单独跑必挂**（实测单跑 `actual: 1, expected: 2`）。改成自带首日种子 + 连三天累加 + 断档归零 + 跨账号隔离。`node --test tests/usage.test.mjs` 单跑 19/19。
- `tests/history.test.mjs`「超预算时丢最早的轮次」：修前只有 `assert.ok(history.length >= 1)`——恒真，哪怕一条轮次都没丢、60000+ 字符整份塞进去也照样绿。改成断言真的丢了最早轮次（`第0轮` 不在、`第29轮` 在、条数 < 输入条数、字符贴着预算）。
- `tests/relay.test.mjs`「消费方背压停顿不误判 504」：修前夹具两帧都是同步 `yield`，`next()` 在微任务里就落定、永远赢过 `setTimeout(0)`，于是「基准被夹成 `now-idleMs`、`delay` 恒 0」的真 bug 测不出来（同一份代码：同步源全绿，源每帧 `await 8ms` 就收完第 1 帧抛 504）。夹具加了真实 `await`，这条现在是真回归锁。
- 删掉死代码 `stripMarkers` 与它专用的全局 `CONTROL_MARKER`（生产路径早已改成「只剥帧尾」的 `splitTailMarkers`，它只剩一条自测在喂自己），对应断言改走生产路径 `readFrame("你好[PING][DONE]").text === "你好"`。

# 1.1.5

第六轮全面自检修复（**162 单测全绿** + `npm run check` 5/5）。本轮聚焦三类：**控制帧误判导致的回答丢失**、**错误帧分类丢失导致的 200 假成功**、**取消/超时/截断的错误归类**。全部离线可复现，新增 `tests/audit-round6.test.mjs` 10 条回归。

## relay：看门狗与帧分类

- **带值控制标记不再续期空闲看门狗（C7）**：`KEEPALIVE_FRAME` 早先只认无值形态，`[CHAT_TITLE:x]` / `[FIXED_COST_WINDOW_USAGE:0.42]` / `[LIMIT_CONVERSATION:reached]` / `[SUMMARY_REFRESH_HINT:x]` 都被当成真实数据帧 → 上游只发标题/计费标记也能把 120s 空闲窗无限续下去，卡死的流永不超时。同时整帧锚定（`^…$`），模型正文里出现字面 `[DONE]` 不再被误判成 keepalive。
- **`TAIL_MARKERS` 把 `\s*` 移进重复组**：修前 `"你好[PING] [DONE]"` 只剥掉最后一个标记（正文残留字面 `[PING]`），`"你好[DONE]\n[PING]"` 拿不到 `terminal`（流不终止，客户端一直等）。
- **空闲看门狗基准重置**：`base = Math.max(lastRealAt, now - idleMs)` 让 `delay` 恒为 0，`setTimeout(0)` 是宏任务、源只要多一次真实 await 就输 → 实测「消费方背压 150ms + 帧需 8ms + idleMs 60」收完第 1 帧就误抛 504、剩余回答全丢；而「帧立即可得」的对照组安然无恙，旧测试因此把这个 bug 钉成了已修。改成一轮内真等满窗口才抛，跨轮的长停顿整段归因给消费方。
- **`idleMs` 夹进 [1ms, 2^31-1]**：超过 2^31-1 时 `setTimeout` 溢出成 1ms（Node `TimeoutOverflowWarning`）→ 立即误杀。
- **看门狗自己观察 `signal`**：修前取消只能靠 `onCancel` 让源自己落定，源不理会取消就要白等满一整窗（实测 40ms 取消 → 1201ms 后才报错，且分类错）。

## relay：错误帧不再泄漏成 200 正文

- `parseJson` 接受数组信封、剥流首 BOM，并按「有无可用内容」在三个修复候选（原文 / 转义换行 / 删换行）之间择优。修前 `[{action:"error",status:429,…}]` 直接出局被当正文回 200；`{"message":"line1\nline2"}` 的真实换行被删成 `line1line2`（旧测试的多行夹具把切断点放在**键名**里，那不是现实形态，却把「删换行」钉成了契约）。
- `readFrame` 向内看嵌套信封（与 `errors.mjs` 的 `envelopeOf` 同源）：`{error:{type:"ERR_USER_LIMIT",status:429}}` / `{data:{type:"ERR_RATE_LIMIT",…}}` 修前判成 `ignored`（429 分类彻底丢失 → 退化成 502 通用空回答 → 网关按文案分类失败 → failRate 指数重试 again=1000/2000/4000 挂死 30–50s）；`{type:"error",message:"boom"}` / `{status:429,message:"limit"}` 更糟：错误文案被当正文 200 返回。`{error:{message:"…"}}` 这种只有内层文案的形状也认，但生图 `ui-component` 的 `data.message` 进度帧不误判。
- 错误 payload 把内层 `type/message/status` 提到顶层，`errorFromFrame` 才分类得对。

## 取消 / 超时 / 截断的正确归类

- 三处消费端（`streamToOpenAI` / `collectFrames` / `collectImages`）统一 `rethrowWithCancel`：循环体抛出时先判取消（宿主 abort 与传输层 `kill(new Error("worker killed"))` 是并发竞态，修前 `signal` 判定写在 `for await` **之后**，一抛就绕过 → 用户取消被报成 502 internal_error）。真上游错误（401/403/429/504）不被取消掩盖。
- `cancelErrorOf(signal)`：`AbortSignal.timeout` → 504 `upstream_timeout`，主动 abort → 499。传输层 catch 里早先一律 `Object.assign(new Error("请求已被取消"), { name: "AbortError" })` → `asApiError` 看到 AbortError 就归成 504「等待上游超时」，用户点停止被记成上游超时。
- `[LIMIT_CONVERSATION:…]` 上报截断：`collectFrames` 返回 `finishReason:"length"`，`completionOf` 与流式尾帧不再写死 `"stop"`（修前该标记被静默剥掉、零信号，截断的回答被当完整回答交付）。
- 全空白思考轨不再算「有内容」：修前同一份上游产出流式回 200 + `reasoning_content:"   \n "`、非流式回 502，两条路径结论相反。

## 流式 usage 尾帧默认开

- `streamToOpenAI` 的 `includeUsage` 默认改 `true`，`index.mjs` 判据改成 `!== false`。duck.ai 不说 OpenAI SSE，chunk 全是插件合成的，usage 帧出不出 100% 由插件决定；修前要求客户端显式声明，而 magpie 网关从不带 `stream_options` → 所有流式请求 token 记账恒为 0（实测 conc3：3 条流式全 `in=0/out=0`，同批 5 条非流式全 `in=126/out=15`；同一条 prompt 只加 `include_usage` → 尾帧立刻出现 usage）。显式传 `false` 的严格客户端仍然收不到（符合 OpenAI 语义）。

## errors：统一出口

- 新增 `unwrapEnvelope`（数组 / 数组套数组 / 数组内 JSON 字符串 / BOM，`parseUpstreamBody` 改为复用它）、`retryAfterOf`、`errorResponseOf`，并导出 `envelopeOf`。
- **429 带 `Retry-After`**：`rate-limited` / `upstream` → 60s，`exhausted` → 到下一个 UTC 午夜的秒数。修前全仓 0 处写这个响应头（只有 `challenge.mjs` 在**读**上游的）。
- **`x-magpie-sign-in` 不再只有一处**：修前四处 catch 各自调三参 `errorResponse`，只有 `relayChat` 握手那一处带 signIn 头 → 同一个「登录已失效」在正文聚合 / 生图 / loader 兜底三个阶段都标不上账号。
- `asApiError` 透传普通对象上的 `signIn`（修前 `{status:403,signIn:"expired"}` 穿过这层就变空串，而它是保住 signIn 的最后关口）。

## index.mjs

- `/images/generations` 校验 `model`：修前 `readImageRequest` 解出 model 却从来不用（硬写 `IMAGE_TURN_MODEL`），任意 model 都照单全收（实测 `no-such-model`、`duckai/gpt-6-luna` 都接受），而 chat 端点对未知 model 回 404 —— 两个端点契约不一致。现在未知模型 404 `model_not_found`，省略 model 仍放行。
- `config(cfg)` 不再返回值（契约是 void；修前 `return cfg.provider[PROVIDER]`，未来宿主若写成 `cfg = await config(cfg)` 会把整个 provider 对象当新配置），并改成逐字段 `??=`：宿主里存在老版本写的残缺条目时（例如只有 website），`name/api/models` 修前永远补不回来。
- `cardActions` 判据 `!== false` → `=== true`（契约 §3.2，同机 `magpie-croli-plus` 同款判据 + 同款测试）。
- `activeAuth(getAuth)` 吞掉 rejection：`getAuth` 会 reject 时修前直接冲出 `loader.fetch`（契约要求 fetch 必须返回 Response、永不抛），网关侧表现为连接被重置、无从分类。整个 `loader.fetch` 也包了兜底 try，任何意外异常都变成 502 JSON。
- `AbortSignal.any` 特性守卫：老宿主没有它时修前 `TypeError: AbortSignal.any is not a function` 冲出 fetch；降级时优先保住调用方的取消信号。
- `cachedStatus` 并发去重：额度卡片、签到面板、模型刷新可能同一瞬间都要 `/status`，修前各打一次上游（实测 3 个并发 → 3 次真实请求），白烧匿名额度还容易撞 429。
- `dispose()` 清目录缓存与状态缓存（修前模块级 catalogue 带着旧时间戳活到下一个实例 → 误判「目录还新鲜」而不刷新）。

## 传输层（curl_cffi worker）

- `proc.on("exit")` 的 `this.dead = true` 加归属判定：重建进程后旧 proc 的 exit 事件仍会异步到达，修前会把健康的新 worker 标成死的（`this.proc` / `this.channel` 的清理早有归属判定，`dead` 这一行漏了）。
- `meta.id` 与请求 `id` 不一致直接失败：`channelOf` 只有一个 wake 槽，串线比失败更糟。
- `meta.error` 分类：修前 `throw new Error(...)` → 502 internal_error「插件内部错误」，把上游/网络问题（超时、代理拒绝、DNS）算成插件自己的 bug；现在超时 → 504 `upstream_timeout` + `retryHint:"upstream"`，其余 → 502 `upstream_error`。
- `meta.error` 不再连坐杀 worker（`keepWorker`）：这类失败发生在 python 侧的「本次请求」上，进程与 curl_cffi 会话都健康；修前每撞一次 429 都要重付 worker 冷启（进程启动 + 会话重建），而限流是 duck.ai 的常态。

## 回归 151 → 162

新增 `tests/audit-round6.test.mjs` 10 条（带值控制标记不续期、背压不误杀、499/504 分流、7 种错误信封分类、真实换行不被删、`LIMIT_CONVERSATION` → `length`、尾标记连剥、usage 尾帧缺省即开、`Retry-After` 与 signIn 头、生图 model 404），并把 `tests/plugin.test.mjs` 里断言非契约返回值的 `config` 用例改成断言「返回 void + 逐字段补齐 + 幂等」（原用例的 `assert.equal(cfg.provider.duckai, provider)` 恒真，等于没测）。`npm test` 162/162。

# 1.1.4

第五轮全面自检：精读 index.mjs 与 src 全部模块（challenge/cffi-transport/relay/upstream/errors/usage/checkin/auth/models/history/state/images/context）+ bin/transport.py。修复 6 组确认 bug，集中在**错误分类与账号保护**；1.1.3 已硬化的并发/SSE/账本/挑战链未发现新功能缺陷。

- **BUG（A5/A6，续期瞬态失败误杀账号）**：`index.mjs` 的 `auth.refresh` 钩子不 catch `refreshSubscriptionToken` 的异常——网络/代理死（fetch 抛 `TypeError`）、超时（`TimeoutError`）、上游 5xx（`ApiError status=502`）全部**裸抛给宿主**，一次代理抖动就把仍有效的订阅账号误判失效或停掉续期调度。实测：`network-throw → THREW TypeError`、`http-500/502 → THREW ApiError 502`、`timeout → THREW TimeoutError`（仅 401 正确标 expired）。**修复**：包 try/catch，`signIn==="expired"` 才重抛，其余 `return undefined` 保留旧 token，宿主下个 `refreshLead`（10 分钟）再试。修后：`network/500/502/timeout → RETURNED undefined`，`401 → THREW expired`。
- **BUG（取消 vs 超时分类，BUG #165 真因）**：`openChatStream` 三处只判 `signal?.aborted` 就报 499「请求已被取消」，把插件自己的预算超时（`AbortSignal.timeout` 的 `TimeoutError`，CHAT_TIMEOUT_MS）也记成取消 → 网关不重试、账本记 canceled。**修复**：新增 `cancelError(signal)`，`reason.name==="TimeoutError"` → 504 upstream_timeout，主动 abort 才 499。
- **BUG（挑战租约失败误摘号）**：`manager.acquire()` 打的是匿名挑战端点 `/duckchat/v1/status`（不带账号 authorization），其 `ChallengeError` 早先在 try 之外裸抛——挑战端点 401 被宿主当成账号失效而摘号，429 退化成无 creditWords 的英文体被网关判 failRate 指数重试挂死 30–50s，418 裸传。**修复**：新增 `challengeLeaseError(error, signal)`，401/403 → 502+kept（绝不摘号），429/418 走 `apiErrorFromUpstream` 同源映射，网络失败 → 503+kept。
- **BUG（retryHint 丢失）**：`openChatStream` 终态 throw 只传 status/code/signIn，把 `classifyUpstream` 算好的 `retryHint` 丢掉 → index.mjs 拿到的永远空串，429 给不出 Retry-After。**修复**：终态与连续拒绝两处 throw 都带 `retryHint`。
- **BUG（refresh 403 泛化正则误杀，skill 铁律 7 / A5）**：`refreshSubscriptionToken` 的 403 分支曾自写正则 `/refresh|token.*(expired|invalid)|sign in/i` 匹配 message，而非 JSON 响应 message 是整段 HTML——CF 拦截页 `<meta http-equiv="refresh">`、"please refresh the page"、ERR_RATE_LIMIT 的 "refresh later"、ERR_COUNTRY_NOT_SUPPORTED 的 "sign in" 全命中，6 种 body 全被误判 401+expired。**修复**：改用 `classifyUpstream(403, text)` 同源判据，仅 `mapped.signIn==="expired"` 才标失效；限流体给 429+kept（网关 fail-fast），其余 503+kept。
- **BUG（签到账本写失败虚报，陷阱 #96）**：`state.mjs` 的 `claimToday` 早先忽略 `save()` 返回值、`checkin.mjs` 不看落盘结果——Windows rename 覆盖正被读取的目标会 EPERM（实测并发读者 0ms 节流失败率 44.7%），写失败仍报「已确认 / 连续 N 天」。另：陈旧锁抢占曾是「statSync 判龄→rmSync→wx」四步非原子（实测两进程 30/30 轮双双持锁），`releaseLock` 无条件删锁会删掉别人刚建的锁，`acquireLock` 400×5ms 同步阻塞宿主实测 2323/2360ms。**修复**：`save` 走 `replaceWithTmp`（rename 短重试→删+改名→原地覆写三级降级）；`claimToday` 写后读回复核（day+streak 双校验）、失败重试 8 次（2ms 退避）、仍失败返回 `persisted:false`；`checkinOf` 消费 `persisted===false` 报 `failed`（30 分钟后重试）绝不虚报；`stealStaleLock` 用 `renameSync` 原子抢占、`releaseLock` 凭 `LOCK_TOKEN` 只删自己的锁、`LOCK_ATTEMPTS` 400→20（~100ms）、去掉满核忙等兜底。
- **回归 134 → 151**：新增 `tests/audit-round5.test.mjs` 13 条 + `tests/audit-round5-state.test.mjs` 4 条（refresh 钩子网络/超时/5xx/WAF 保留旧 token、401 与 403-authish 标 expired、成功合并顶层 key 不带 type:success、无 cookie 不打上游；cancelError 504/499 分流；refresh 403 CF-meta-refresh/ERR_RATE_LIMIT/ERR_COUNTRY 不误杀）。顺带修复 `tests/transport.test.mjs`、`src/upstream.mjs` 各一处注释乱码（U+FFFD）。`npm test` 151/151，`npm run check` 5/5。

# 1.1.3

四轮全面自检修复（**134 单测全绿** + check 5/5 + 真上游 3 条并发 chat 全 200 且正文精确匹配）。本轮 24 项确认 bug，重点是**并发**与**静默数据损坏**两类——单条请求永远是绿的，只有并行/异常退出/背压/畸形输入才暴露。

**传输层（网关并发故障的真因）**

- **P0 并发串线**：`ensureProc()` 重建进程时重置 `busy`，两个请求同时跑在同一条 stdin/stdout 上，而 `channelOf` 只有一个 wake 槽 → 响应互串 + 永久丢唤醒（实测 `reqA` 超时而 `reqB` 拿到 A 的正文；网关侧表现为并行两条必坏一条：120s 挂死或 503「传输层元数据行异常：`data: [DONE]`」）。现在 `busy` 只归 `pump()`/`finishTask()` 管，重建进程绝不清。
- **P0 定时器泄漏误杀下一请求**：`runTask` 内层 `let totalTimer = handshakeTimer` 遮蔽了外层清定时器用的引用，旧握手定时器活下来杀掉**下一个**请求的进程（实测第二个请求 +1055ms 失败）。改为赋值不重声明，`finally` 统一清。
- **P0 截断的 200**：进程崩溃、被 kill 或缺 `__END_<id>__` 标记时，残余 pending 被当成完整正文收尾 → 静默返回被截断的 200。现在按请求跟踪 `sawEndMarker`，非零退出（新增 `proc.on("exit")`）打 502「异常退出」，干净 EOF 缺标记打 502「正文被截断」，`pull` 抛异常走同一条 `failStream()`。
- **P0 错误语义被吞**：`readLine` 一律抛「没有回应（确认已安装：pip install curl_cffi）」，把 504/408 误报成缺依赖。现在 `channel.failure` 存在时原样抛出。
- **P0 kill 崩宿主**：`kill()` 时正在提交的异步写在 stdin 上派发 EOF/ECONNRESET，无监听即冒泡成 `uncaughtException`。现在 stdin/stderr 挂空监听；`kill()` 先摘 `proc/channel` 引用再杀，避免同步 exit 事件用通用原因覆盖掉 499/504 的 `ApiError`。
- **P0 dispose 后偷跑**：`closeTransport()` 只清 Map，排队任务会在未跟踪的新 worker 上跑完（实测 dispose 后仍留 2 个 python 子进程）。新增 `closed` 标志 + `close()`/`drain()`：排队全拒、不再 respawn。
- **P0 一个畸形请求杀整个常驻 worker**：Python 端 `json.loads` 之后无类型校验，`req` 是数组时 `AttributeError` 直接退出（后续所有请求都得重建进程）。现在校验 `isinstance(req, dict)`、`url` 必须是非空字符串，所有 `req.get` 移进 `try`。
- **P1 中文请求体被 gbk 毁掉**：管道 stdin 在无 `PYTHONUTF8` 的 zh-CN 机器上按 gbk 解码 UTF-8 中文（实测中文不完整）。spawn 注入 `PYTHONUTF8=1`/`PYTHONIOENCODING=utf-8`，Python 侧再加 `_force_utf8()` 重配 stdin/stdout/stderr。
- **P1 locked 流释放不掉**：`firstPullTimer` 对已被 `getReader()` 锁住的流调 `stream.cancel()` 会 TypeError 被吞 → `busy` 永挂。改走 `channel.abort` 兜底并补 `kill + finishTask`。

**转发层**

- **P0 帧尾残留不走行解析**：流末尾残留字节直接当正文产出 → 泄漏 `data:` 前缀、多追加一个换行。现在 tail 复用主循环的行解析（`data:` 前缀剥掉、多行拼接、`event|id|retry|:` 忽略、末尾 `dataLines` 收尾）。
- **P0 无锚标记剥离吃正文**：`stripMarkers` 在任意位置匹配，正文里合法出现的字面 `[PING]`/`[CHAT_TITLE:x]`/`[DONE]` 会被吃掉甚至提前终止。新增 `TAIL_MARKERS`/`splitTailMarkers`，**只剥帧尾连续段**；`readFrame` 的 JSON assistant 分支不再对 content/reasoning 做无锚剥离。
- **P0 reasoning-only 被判空回答**：只有思考、无正文时 `empty=true` → 非流式 502、流式却 200，自相矛盾。判据改为 `content` 与 `thought` 都空。
- **P0 背压停顿误抛 504**：看门狗把「已过期」做成粘滞标志，消费方合法停顿后立即可得的帧仍被判上游挂死。重写为 `lastRealAt` 截止期模型 + 每轮局部 `expired` + 每轮 `clearTimeout`。
- **P1 挂死源不释放**：非流式/生图路径没传 `onCancel`，看门狗超时后上游连接不取消。现在 `collectFrames`/`collectImages` 透传 `onCancel`（并支持可选 `idleMs`），超时先 `onCancel?.()` 再抛 504，`finally` 里 `iterator.return()` 用 1s `Promise.race` 兜底。

**上游/错误层**

- **P0 挑战与 chat 出口分裂**：挑战 GET 只看 `DUCKAI_PROXY`，chat 走 `effectiveProxy()`（含 `HTTPS_PROXY`）→ 只设 `HTTPS_PROXY` 时挑战被另一个 IP 消费，418 循环。统一用 `effectiveProxy()`。
- **P1 dispose 竞态留僵尸 manager**：`disposeChallenge()` 与「manager 创建中」竞态：创建完成后仍 `set` 回缓存被后续命中。新增世代计数，作废实例不回写并就地 dispose；`disposeChallenge` 先等在途创建落地再统一 dispose。
- **P1 空白 token 落库**：`refreshSubscriptionToken` 的 `if (!access)` 把 `"   "` 与数字 `12345` 当合法 access_token 落库，账号变成「空白 key 的订阅账号」。现在归一化（剥 `Bearer`/空白）并拒绝空串/非字符串/非三段 JWT（不落库、保留现有登录）。
- **P2 嵌套信封丢类型**：`{error:{type,message}}` 只读顶层 → 误判成 502 通用错误。`parseUpstreamBody` 支持嵌套信封、数组套数组、数组内带 BOM 的 JSON 字符串。
- **P2 流式错误 type 硬编码**：`errorFrame` 固定 `type:"upstream_error"`，429/401 在网关侧看不出是限流还是登录失效。改用 `errorTypeOf(status, code)`，与非流式 `errorResponse` 同源。

**状态层**

- **P0 孤立代理毁请求体**：`clipText` 按 UTF-16 码元切，emoji 长文本切出孤立代理 → `JSON.stringify(history)` 带 lone escape，Python `encode("utf-8")` 必炸。改为代理对安全裁剪（全档 max 验证）。
- **P0 历史预算白丢 41078 字符**：`mergeAdjacent` 把 40×1500 的连续 user 合成 1 条再整体裁到 19000（总预算 60000）。上游实测接受多条独立 user，故不再合并相邻同角色，裁剪改为「整条丢最早轮次」，`characters` 打满 60000。
- **P0 谎报 used:0**：`percentUsed` 为 `null`/`""`/`false`/缺字段时输出 `used:0`。现在厂商未上报就**不给 `used` 键**（真报 0% 时保留），`describeStatus` 给中性文案。
- **P0 签到账本丢数据**：read-modify-write 非原子且无锁 → 两进程各写 150 个 key 只剩 61/300；坏 JSON 被静默当空账本（streak 归 1、无副本）。改 tmp+rename 原子写 + best-effort 文件锁（锁龄 >5s 视为崩溃残留直接抢）+ save 前重读 merge + 坏文件改名 `.corrupt-<ts>-<pid>` 保留原文。实测 300/300 落盘、349ms。
- **P1 目录重复 id**：`adoptCatalogue` 后写覆盖导致 `modelTable` 与 `definitionFor` 不同源 →「列表里有、对话 404」。按 id 去重并统一 tier 推导。
- **P1 live 付费模型不可选**：`paidIdsFor` 只认静态表，上游新上的付费模型订阅账号也选不到。并入 live 目录，静态表仍作兜底。
- **P1 匿名账号误报登录失效**：匿名通道 401 也报「登录已失效」。`checkinOf` 用 `isAnonymous` 区分，只有订阅账号 401+`sign_in_required` 才判失效。
- **P1 签到记录互串**：`checkinKey` 取 JWT 前 24 字符，而 duck.ai 所有 token 同 header（`eyJhbGciOiJSUzI1NiIsInR5`）→ 多账号共用一条签到记录。改取 payload 的 `email`/`sub`，非 JWT 走 sha256 短哈希。

**入口/凭据**

- **P1 status 每卡片打 3 次上游**：`usage()` 与 `checkin()` 各自独立请求 `/status`。新增 `cachedStatus()`（成功 60s / 失败 5s TTL，上限 32 条）共用。
- **P2 token 输入不清理**：粘贴 `Bearer xxx.yyy.zzz` 或带折行空白的 JWT 会原样落库。`validate` 与 `authorize` 统一走 `normalizeToken()`。

**刻意不改**（记录在案）：未知 `field:` 形式的 SSE 行仍按文本产出（duck.ai 只发 `data:`/JSON，忽略 `word:` 行会吃掉合法正文）；裸文本**帧中部**的字面标记不再剥离，只剥帧尾连续段（宁可保留一个罕见的字面 `[PING]`，也不丢正文、不提前终止）；网关 `GET /v1/models` 的 `tool_call:true` 属宿主富化，插件三处（`tool_call`/`toolcall`/`capabilities.toolcall`）已显式 `false` 并加了常驻测试。

**测试**：新增 `tests/transport.test.mjs`（8 条，假进程注入 `spawnImpl`，离线覆盖并发串线/定时器泄漏/截断 200/uncaught/close 语义）、`tests/state.test.mjs`（9 条，跨进程 300 key/原子写/坏账本保留）、`tests/upstream.test.mjs`（4 条）；relay/history/usage/errors/models 各补若干，合计 **134 条**。状态层测试在回退成修前实现的副本上跑出 `pass 39 / fail 25`，证明每条都真咬住对应 bug。

# 1.1.2

三轮全面自检修复（67 单测全绿 + check 5/5 + 源码直连 live 复验）：

- **P0 正文空格丢失**：`stripMarkers().trim()` 把逐 token 的空格/换行全部吞掉，非流式与流式正文粘连（实测 `the quick brown fox…` → `thequickbrownfox…`）；改为只剥控制标记、保留空白。live 复验非流式/流式均完整保留空格。
- **P0 空输入 200 占位**：`messages:[]`、单条空 user 原返回 200 `"Understood."`；现在校验非 system 消息必须有实际内容，否则 400。
- **P0 字面 [DONE] 泄漏**：正文里出现 `[DONE]` 字样会提前终止并把原始 JSON 帧漏进回答；`readFrame` 改为先解析 JSON 再判终止标记。
- **P0 system 被裁剪丢弃**：超预算时 `trimParts` 先跑、system 随后被丢；改为先提取 system、按剩余预算裁剪、再折叠回第一条 user，测试断言 system 必保留。
- **P0 传输失败变截断 200**：cffi `Worker.kill()`/超时原把失败转成干净 EOF；现在 channel 携带 failure，流以错误结束（499/504），不再静默截断。
- **P0 Python 流中异常挂死**：`bin/transport.py` 异常分支缺 `__END_<id>__`；现在补 SSE 错误帧 + END，调用方能正常收尾。
- **P1 并发绕过节流**：并发 `openChatStream` 绕过 1.5s 最小间隔；`takeChatGap` 串行锁保证间隔。
- **P1 挑战 manager 重复创建**：`challengeManagerFor` 并发竞态；pending 去重。代理模式下挑战 GET 也走 cffi（与对话同出口）。
- **P1 目录失败无退避**：模型目录失败后每次请求都打上游；加失败时间戳 + 30s 退避，兜底目录仍打 `magpie.fellBack`。
- **P1 空 efforts 被复活**：上游显式 `supportedReasoningEffort:[]` 被静态兜底覆盖；现在尊重上游空数组。
- **P1 生图 size 空转**：`size` 被接受但从不转发；上游不接受尺寸参数，非 `auto` 明确 400。
- **P1 凭据/签到/用量误判**：`accessOf` 改 `key || access`（空 key 不丢旧凭据）；`checkinKey` 纳入 key；签到无上游发放凭据，不再虚报 `claimed`（首次即 `done`）；`usage` 仅 401+sign_in_required+非匿名才标 expired，`readStatus` 保留原始 HTTP 状态（匿名 WAF 403 不误杀）。
- **P1 stream 默认值**：OpenAI 默认非流式，`wantsStream` 改为 `body.stream === true`。
- **P2 图像/解析健壮性**：partial-image 半成品不再当成功（只收 final）；SSE 多行 data 拼接解析；错误体容忍 BOM 与数组信封；usage/checkin 透传 signal 与注入 fetch；cffi 拿到 Response 后 60s 不读 body 自动释放 worker；chat/image 补 abort 竞态预检。

# 1.1.1

二次自检修复（56 单测全绿 + live 复验）：

- **看门狗 keepalive 误续期**：原实现每帧都重置计时，持续 [PING] 无正文永远不会超时；改为只有真实数据帧续期（兼容剥 data: 与原始 SSE 两种形态），keepalive-only 流正确 504。
- **assistant 前缀越界**：「助手：」前缀在裁剪后追加可能把单条推过 19000；toUpstream 末尾再夹一次保证 ≤19000。
- **传输 worker 加固**：流读取改用局部 channel 引用（避免 kill 后 null 引用）；加 finished 守卫，防止迟到的 cancel 误杀正在服务下一请求的 worker。
- **fellBack 真实接线**：provider.models 在目录刷新失败（仍 stale）时给返回表打 `Symbol.for("magpie.fellBack")`，宿主可识别兜底目录。

# 1.1.0

全面自检修复（实测验证，54 单测全绿 + live 五项通过）：

- **P0 上下文回归**：去掉「压平成单条 user」。上游只拒 assistant role、接受多条独立 user（实测多条 user→200 且答案正确）；现在 assistant 轮转成带「助手：」前缀的 user、保留多条结构，单条 ≤19000 字符、总预算恢复 60000。修复多轮超 ~19k 字符必 400 ERR_INPUT_LIMIT（实测 30037 字符 / 13 条消息→200）。`limit.context` 改声明通道有效上下文 20000 token。
- **P0 凭据形状（BUG#3）**：登录/续期成功项改顶层 `key`（原 `access` 落库为 `type:"oauth"` 导致密钥卡片无「移除」入口）；读取层 `key ?? access` 兼容旧账号。
- **P1 流式空回答**：不再推 200 占位正文，改推错误帧（502），与非流式一致。
- **P1 额度耗尽 429**：硬耗尽类（ERR_CONVERSATION/USER/ACCOUNT/IMAGE_GENERATION_LIMIT）错误体含「余额不足 / credits exhausted」让网关 fail-fast 换号，不再指数重试挂死 30–50s；软限流保留可重试语义。
- **P1 取消贯通**：AbortSignal 传入 openChatStream/cffiFetch，握手与流式阶段取消即断（实测 abort→499 / 19ms）；生图路径同样支持。
- **P1 空闲看门狗**：传输层原始字节空闲 60s 断开 + 应用层真实数据帧空闲 120s 超时（[PING] keepalive 不续期）。
- **效率（实测每请求省 ~0.9–3.4s）**：curl_cffi 改持久 worker + 进程内 Session 连接复用，省掉每请求进程冷启动 + import + TLS 重新握手（实测首请求 4868ms→复用 1450ms）；python 探测改异步 + 永久缓存，不再 spawnSync 阻塞宿主事件循环、不再每 60s 重探。
- **P1 挑战链隔离**：挑战 manager 按 baseUrl|UA|出口代理 隔离，不同出口不混用挑战（多账号多代理场景）。
- **功能/契约**：模型声明补全五模态布尔 + capabilities/modalities + api + variants（思考档）+ toolcall 正确拼写；生图模型 gpt-image-2-5 进目录（output.image=true，magpie 生图 UI 可选）；动态目录失败标记 `magpie.fellBack`；静态表与 live 同步（claude-sonnet-5-5 去 medium）。
- **看图/PDF 诚实声明**：上游模型虽支持上传，但 inline base64 五种形状实测均被上游 400 拒、无独立上传端点，本通道未实现转发，故声明 input.image/pdf=false、attachment=false，并撤掉 README 的「看图 ✅」虚假宣称。
- **P2**：`npm test` 修复（Node 24 下 `node --test tests/` 报 MODULE_NOT_FOUND，改 glob）；publish CI 发布前跑测试；`closeTransport` 真实导出（dispose 不再 no-op）；最小请求间隔 1.5s 降低突发风控。

# 1.0.3

- 空回答不再返回 200 占位文本：非流式改为 502 明确报错（出口风控/额度用尽），流式占位文案也说明原因。
- 400 ERR_BAD_REQUEST 的提示补充风控说明（伴随 418 ERR_BN_LIMIT 时换线路）。
# 1.0.2

- 修复多轮对话 400（ERR_BAD_REQUEST）：上游 chat 端点只接受 user 消息，历史里带 assistant role 会被拒；现在把整段历史压平成一条 user 文本（用「用户：/助手：」保留角色边界）。
- 400 ERR_BAD_REQUEST 时自动降级重试一次（去掉 reasoningEffort 与联网开关）。

# 1.0.1

- 仓库更名为 magpie-duckai，安装地址改为 `github:nircikt/magpie-duckai`。
- 插件选项支持指定 python 解释器与代理；自动探测 Windows 常见 Python 安装目录。

# 1.0.0

- 匿名免登录通道：6 个免费模型（GPT-6 Luna、GPT-5.4 mini、Claude Haiku 5.5、Mistral Small 4、gpt-oss 120B、Gemma 4 31B）。
- 订阅账号登录：access token + refresh cookie 自动续期，解锁 Plus/Pro 付费模型。
- 多匿名账号（多代理分散出口额度）。
- 流式/非流式对话、usage 估算、联网搜索、reasoning 档位夹取。
- 图像生成（/v1/images/generations，base64）。
- 动态模型目录 + 静态兜底。
- 额度窗口、订阅权益、活动赠送余额展示；每日签到（auth.checkin）与连续天数。
- 卡片操作：打开 Duck.ai / 订阅与活动 / 刷新模型目录。
- 修复 502：x-vqd 滚动挑战求解 + Chrome TLS/H2 指纹传输（curl_cffi），418 自动换挑战重试。
- 依赖：jsdom（挑战求解）、python3 + curl_cffi（指纹传输）。
