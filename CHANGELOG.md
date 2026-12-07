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

