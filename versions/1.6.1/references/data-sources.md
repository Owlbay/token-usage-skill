# 数据采集与计费口径

## 数据来源与口径

| 工具 | 默认位置（Windows 上 `~` 为 `%USERPROFILE%`） | 读取内容 |
|---|---|---|
| Claude Code | `$CLAUDE_CONFIG_DIR/projects`、`~/.claude/projects`、`~/.config/claude/projects` | assistant 消息的 `usage`，按 `message.id + requestId` 去重；`tool_use` 与 `tool_result`（含 Bash 命令和退出码、MCP、Skill）；用户输入的 `/命令` |
| Codex | `$CODEX_HOME` 或 `~/.codex` 下的 `sessions`、`archived_sessions`；标题取自 `session_index.jsonl` | `token_count` 事件，取相邻两次累计值的差；分叉会话的第一条用 `last_token_usage`；`CommandExecution`（命令与退出码）；`function_call` 和 `McpToolCall`；识别读取 `SKILL.md` 的操作，单独标为读取记录；包装层静态识别标为推断，不当作已确认执行 |
| opencode | `~/.local/share/opencode/opencode.db`，以及 `XDG_DATA_HOME`、`%LOCALAPPDATA%`、`%APPDATA%` 下的同名目录；兼容旧版 JSON | 消息的 `tokens` 和 `cost`；`part` 表中的工具调用（bash 退出码、skill、MCP） |
| ZCode | `~/.zcode/cli/db/db.sqlite` | `model_usage`、`message`、`part` 表；`tool_usage.exit_code` |
| pi / omp | `~/.pi/agent/sessions`、`~/.pi-desktop/sessions`、`~/.omp/agent/sessions`（或 `$PI_CODING_AGENT_DIR` / `$OMP_CODING_AGENT_DIR`） | assistant 消息的 `usage`、`toolCall`、`toolResult` |
| Qoder | `~/.qoder/projects`（含 `transcript/`；或 `$QODER_HOME`） | 格式与 Claude Code 相同。**本地日志不记录 Token，模型统一记为 `smodel`**：只统计模型调用次数、会话、工具、命令，Token 和费用显示为 0，筛选标签上显示调用次数 |
| WorkBuddy / CodeBuddy CLI | `~/.workbuddy/projects`、`~/.codebuddy/projects`（或 `$WORKBUDDY_HOME` / `$CODEBUDDY_HOME`）；标题取自 `~/.workbuddy/workbuddy.db` | `providerData.usage`，按 `messageId` 去重，输入已扣除缓存命中部分；模型取实际路由到的模型（`auto` 会还原成 glm-5.2 等）；`function_call` 与结果里的 `exitCode` |
| Kimi Code | `~/.kimi-code/sessions/*/session_*/agents/*/wire.jsonl`（或 `$KIMI_CODE_HOME`）；标题和目录取自 `state.json` | `usage.record`（未缓存输入、输出、缓存读、缓存写）；`tool.call` / `tool.result`，退出码取自「exit code: N」；`agents/agent-N` 记为子代理会话 |
| OpenClaw | 新版：`~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` 的 `transcript_events` 表；旧版：`~/.openclaw/agents/<agentId>/sessions/*.jsonl`。兼容旧目录 `~/.clawdbot`、`~/.moltbot`（或 `$OPENCLAW_STATE_DIR`） | 基于 pi 内核，每个事件的格式和 pi 的 jsonl 行相同：`message.usage` 的 input、output、cacheRead、cacheWrite 和 `cost.total`，以及 toolCall / toolResult。`event_zstd` 列里 zstd 压缩的事件，在 Node ≥ 22.15 上会自动解压；零用量的记账行（delivery-mirror、gateway-injected）自动跳过；新旧两种存储里重复的事件会去重 |
| Hermes | `~/.hermes/state.db`，以及每个 profile 的 `~/.hermes/profiles/<name>/state.db`（或 `$HERMES_HOME`） | `sessions` 表按会话累计的 Token（`input_tokens` 不含缓存命中）、`cwd` 和美元费用（优先用 actual_cost_usd，其次 estimated_cost_usd）。没有逐次调用的时间，整场会话记在开始时刻；`messages` 表的 `tool_calls` 和工具结果里的 `exit_code` |

Claude Code 还会自动收录 `~/.claude-*/projects`（例如 `~/.claude-work`，多账号时用 `CLAUDE_CONFIG_DIR` 指向的副本）。**只展示本机有数据的工具**：扫描时没有数据的工具不会逐个打印，只在最后汇总成一行「未检测到」；看板的筛选栏、表格和页脚「数据来源」也只列出有数据的工具。

OpenClaw 和 Hermes 是按官方文档和公开数据格式实现的，只用模拟数据验证过；如果用户机器上的字段有出入，采集器会跳过读不到的字段，并在终端打印出错的文件。

几条统一口径：

- **总 Token** = 未缓存输入 + 输出 + 缓存读 + 缓存写，其中输出包含推理。Codex 和 ZCode 的输入原本包含缓存命中部分，统计时已经先扣掉。
- **SQLite 读取**：复制经前后变化检测的稳定文件集并校验完整性后再打开，不会锁住正在运行的工具。优先用 Node 内置的 `node:sqlite`，不可用时退回系统的 `sqlite3` 命令。
- **时间**：按本机时区划分日期和小时。
- **命令名**：取「程序 [子命令]」，比如 `git status`、`mvn test`。命令链取第一个真正执行的命令，跳过 `cd`、`export` 这类。退出码 0 算成功；grep、rg 等的「无匹配」默认也算成功，看板上可以切换成严格口径。

## 计费（人民币，离线）

- **单价**：内置在脚本顶部的 `PRICES` 表里，单位是美元 / 百万 Token，格式为 `[输入, 输出, 缓存读, 缓存写]`。数据是 2026-09-24 从 models.dev 的官方厂商渠道采集的。
- **汇率**：内置汇率为 `USD_CNY = 6.7227`，可以用 `--rate` 覆盖。
- **模型匹配顺序**：先精确匹配，再做名称归一化（去掉前缀和后缀，把 `5-6` 转成 `5.6`），然后按前缀匹配，最后按系列兜底；以 `-free` 结尾的模型记 0。
- **工具自带金额**：opencode、pi、omp 的日志自带美元金额时，优先用它，再按汇率换算。
- **不计入**：上下文超过 200K 时的阶梯加价。
- **覆盖单价**：写 `~/.token-usage/pricing.json`，格式为 `{"usd_cny": 7.2, "models": {"模型ID": [输入, 输出, 缓存读, 缓存写]}}`；或者用 `--pricing FILE` 指定别的文件。


## 1.2.0 补充

- 每次调用先确定日志金额或估算金额，再按小时汇总。明确的零金额不与缺失金额混用；未定价用量单独计数。
- 包装层调用仅作静态推断；不会执行日志代码，结果未知不计入成功率。仅一个可识别命令且对应输出可确定退出码时，才计入命令执行。动态属性、条件和循环不能由静态日志可靠还原，推断次数不是已确认执行次数。
- 用量元组保留费用来源覆盖数；界面页脚展示日志金额、估算及未定价 Token。`currency.pricingHash` 标记价格表配置。
- `--from` 合并同主机同会话的重叠小时桶时采用较新快照，独立小时桶保留；不同计价配置拒绝混合。不同机器复制的同源日志仍需用户选定唯一来源，不能仅凭主机名判定是否重复。
- 缓存只保存聚合数据与文件元信息，不存原始对话或工具参数。源文件集合未变化时复用；变化的来源重扫，JSONL 分块读取。活跃日志在扫描期间变化时，下次继续重扫。首次扫描后的稳定复扫建立缓存。
- 子代理关系优先使用明确的父会话元数据；缺失时不虚构任务归属。worktree 通过 Git commondir 归到仓库；其他别名通过 --project-map 的目录到名称映射显式配置。
