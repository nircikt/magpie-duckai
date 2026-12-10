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

- **P0 上下文回归**：去掉「压平成单条 user」。上游只拒 assistant role、接受多条独立 user（实测多条 user→200 且答案正确）；现在 assistant 轮转成带「助手：」前缀的 user、保留多条结构，单条 ≤19000 字符、总预算恢复 60000。修复多轮超 ~19k 字符必 400 ERR_INPUT_LIMIT（实测 30037 ��符 / 13 条消息→200）。`limit.context` 改声明通道有效上下文 20000 token。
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

