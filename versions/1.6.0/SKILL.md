---
name: token-usage
description: 从本地 AI 编码工具日志统计 Token、预估费用、MCP/Skill 使用和命令结果，生成离线看板、按需 Agent 点评与分享卡片。适用于本地用量查询、趋势比较、点评、报错证据整理和主题定制；不适用于查询在线聊天用量或平台官方账单。
metadata:
  version: "1.6.0"
---

# AI 用量洞察

版本 **1.6.0**。运行环境 Node ≥22.18；无需 npm install。采集不联网。SQLite 来源先复制经变化检测的稳定文件集并校验完整性，再用 Node 内置 SQLite 查询；不支持内置模块时回退系统 sqlite3。

## 按用户目的执行

- **查数字、看趋势或打开看板**：直接运行 `node scripts/token-usage.ts --open`，不要求先生成点评。
- **评分、画像或建议**：扫描后阅读 `facts.json` 与 [评分指南](references/scoring.md)，按数据能支持的范围生成 `report.json`，校验后重新生成看板。
- **锐评 / 毒舌点评**：仅在用户明确要求时，先完成中性点评，再按 [锐评写作指南](references/roast.md) 在 `report.json` 加 `tone: "roast"` 与 `roast` 块；每句引用 `facts.json` 的 `roastSignals` 或其他字段作证据，`--check-report` 逐条对账。
- **主题或分享卡片**：阅读 [主题指南](references/themes.md)。主题变更与打开看板不要求重写点评。
- **分析或修改本 Skill**：检查源码与测试，不触发用户日志扫描或报告改写，除非任务需要。

Codex 日志按文件用 worker 线程并行解析，结果按文件顺序合并，与串行扫描一致；`TOKEN_USAGE_THREADS` 可指定线程数，设为 `1` 时串行。

运行时默认产物目录为 `~/.token-usage`；`TOKEN_USAGE_HOME` 可以指定隔离输出目录，适合测试。

## Agent 优先契约

只要有结构可用的 Agent 报告，评分与建议、成就徽章、导航摘要、分享卡片与 Markdown 都采用 **Agent 优先，规则补缺**：

- Agent 明确给出的字段覆盖规则值，包括 `0`、空字符串和空数组。
- 维度和协作素养按名称合并；徽章按 id 合并。未提供的字段才使用规则数据。
- 徽章的名称、档位、评语、指标值、进度、解锁日期均可由 Agent 提供；专属徽章参与等级计算。Agent 调整档位后，不沿用原规则档位的解锁日期和进度。
- Agent 未提供等级时，从合并后的徽章重新计算；未提供挑战、规则建议等内容时才使用规则结果。
- Agent 点评绑定自己的数据范围，查看其他项目或时间筛选不会改变该点评及其徽章。分享卡片分别标明用量范围与点评范围。
- 规则说明作为辅助参考，不提供会让整页或分享卡片悄悄切回规则优先的持久化开关。
- 旧点评或快照不匹配时提示范围，继续保留可用 Agent 内容；格式损坏才回退规则。不要为了更新时间戳伪装重新分析。

## 常用命令

以下命令在 Skill 目录下执行：

| 目的 | 命令 / 参数 |
|---|---|
| 生成并打开 | `node scripts/token-usage.ts --open` |
| 查询近 7 天 | `node scripts/token-usage.ts --no-html --days 7` |
| 导出数据源 | `--json usage.json` |
| 导入一个或多个快照 | `--from usage.json`（可重复） |
| 指定时间 | `--since 2026-09-01 --until 2026-09-28` |
| 选择工具 | `--tools claude,codex` |
| 追加日志位置 | `--path codex=/backup/sessions` |
| 自定义计价 | `--rate 7.2 --pricing pricing.json` |
| 导出分析数据 | `--facts facts.json` |
| 指定 Agent 报告 | `--report report.json` |
| 校验报告 | `--check-report`（检查结构和数据绑定；锐评另查证据、标签、禁词与隐私） |
| 默认语气 | `--tone neutral` 或 `--tone roast`（只影响看板开关与 Markdown，不改数据） |
| 明确只看规则 | `--no-report` |
| Markdown | `--md report.md` 或 `--md -` |
| 本地 HTTP 服务 | `--serve --host 127.0.0.1 --port 8787` |
| 匿名分享 HTML | `--share-out shared.html`（移除路径、标题、主机、自由文本点评及锐评） |
| 项目别名 | `--project-map projects.json`，格式 `{"/path/to/repo":"项目名"}` |
| 快照差异 | `--compare previous.json`，仅同时间范围、工具和计价配置可比较 |
| 强制扫描 | `--no-cache` |
| 版本与帮助 | `--version`、`--help` |

日常扫描按需生成 facts，内容摘要未变化时不覆盖时间戳。`--open` 不要求报告存在或强制 24 小时更新。`--from` 使用导入数据，不扫描本机。

## 报错证据与交给其他 Agent 的提示词

用户要求查看 MCP、Skill 或命令报错时，按 [报错交接指南](references/diagnostics.md) 扫描错误证据与原文位置。页面不生成或展示预设根因；按类型、工具和退出码列出报错，提供“复制给其他 Agent 分析优化”“复制原文位置”和“查看原文定位”。提示词要求接手 Agent 先读原始记录再独立分析，默认只给方案，不执行修复。

JSONL 保留实际文件路径、物理行号与记录校验值；SQLite 保留数据库路径、表名与主键。没有来源时明确标注，不能猜行号。原文定位页保存在看板旁的 `sources/`，展示脱敏错误摘要并链接原始文件；VS Code 协议用于可选的精确行跳转。匿名导出不包含这些来源与错误摘要。

## 统计边界

费用是日志金额与离线单价估算的汇总，不代表订阅账单或实际支付。总 Token 包含缓存读写及输出中的推理。读取失败、未定价和未知调用状态必须作为未知展示，不可伪装成零使用、免费或成功。

Skill 使用记录区分明确调用、用户命令、读取记录和包装层推断；文件路径被提及不等于使用。MCP 失败率只用已知结果作分母。命令链退出码不能精确归因到每个子命令。

Agent 只依据标题和聚合样本分析；样本不能证明任务完成、需求质量或个人能力排名。不把用量高、工作时间长解释成能力更强。允许如实指出错误或不足，以具体改进建议为主。

锐评只吐槽使用习惯（作息、重试、缓存、模型搭配、Skill/MCP、项目集中度），不评价能力，不做排名与人身评价，不写项目名与会话标题；锐评不改分。匿名分享不含锐评。

完整来源、目录、计费与合并限制见 [数据口径](references/data-sources.md)。徽章 id 与阈值见 [成就指南](references/badges.md)。锐评写法、档位梗名与禁区见 [锐评写作指南](references/roast.md)。

## 看板顺序

概览 → 模型与工具 → MCP 与 Skill → 命令执行 → 项目与会话 → 成就徽章 → 评分与建议。

评分页显示 Agent 点评及缺项的规则补充，规则说明折叠为辅助参考。报告含锐评时，评分页右上角可切换“中性 / 锐评”语气，只改展示。分享卡片与徽章页使用同一合并结果。

## 文件与维护

| 路径 | 用途 |
|---|---|
| `scripts/token-usage.ts` | 采集器、规则引擎、CLI 与离线页面模板 |
| `scripts/lib/report.mjs` | 页面、分享卡片与 Markdown 共用的 Agent 优先合并器 |
| `scripts/lib/diagnostics.mjs` | 错误摘要脱敏、分组与分析优化提示词 |
| `scripts/lib/sources.mjs` | 来源引用、原文定位页与文件/编辑器跳转 |
| `scripts/lib/runtime.mjs` | 流式读取、快照摘要、脱敏、项目/任务归集与比较 |
| `tests/regression.mjs` | 统计边界和跨产物一致性回归测试 |
| `tests/roast.mjs` | 锐评证据对账、语气开关、分享卡片与匿名导出测试 |
| `examples/roast-report.example.json` | 锐评报告示例（已去除项目与会话信息） |
| `VERSION.txt`、`CHANGELOG.md` | 版本与变更记录 |
| `~/.token-usage/index.html` | 自包含个人看板，内嵌项目路径和会话标题 |
| `~/.token-usage/facts.json`、`report.json` | 聚合证据与 Agent 点评 |
| `~/.token-usage/cache/` | 本地聚合缓存，无对话正文；可含限量脱敏错误摘要 |
| `~/.token-usage/themes/`、`pricing.json` | 自定义主题及价格 |

验证：`node --test tests/*.mjs`。修改报告合并规则时同时验证页面、分享卡片和 Markdown；保持源码模块与打包文件一起分发。更新前先备份 Skill 与用户看板目录；不自动提交、推送或发送分享文件。
