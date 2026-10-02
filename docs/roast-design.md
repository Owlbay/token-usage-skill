# token-usage 锐评模式设计（调研与方案）

## 1. 来源

| 来源 | 链接 | 说明 |
|---|---|---|
| ghfind 方法论页 | https://ghfind.com/methodology | 六维确定性评分、风险惩罚；"可选的吐槽文案是唯一由 LLM 生成的部分，绝不改变分数" |
| ghfind 首页/关于 | https://ghfind.com/ 、https://ghfind.com/about | 产品定位"毒舌 GitHub 评分"，免责声明 |
| ghfind 博客 | https://ghfind.com/blog/how-we-score-github-accounts | 分档文案：90–100 夯、70–89 人上人、40–69 NPC、0–39 拉完了（源码里另有"顶级"档） |
| GitHub 仓库 | https://github.com/hikariming/ghfind | 调研时 HEAD `2c4457a`（2026-10-02），约 240 star |
| 许可证 | `LICENSE`：GNU AGPL-3.0；README 另声明名称/Logo/域名为商标不在开源许可范围 | |
| 相关 issue | https://github.com/hikariming/ghfind/issues/352 | 锐评需尊重代词、禁止猜测性别 |

ghfind 中与锐评直接相关的关键文件（仅记录路径供回溯，未复制内容）：

- `internal/backend/roast_prompt_text.go` —— 中英文系统提示词全文（写作护栏、分档毒性、示例话术、输出格式）
- `internal/backend/roast_prompt.go` —— 向 LLM 投喂的 payload 构造：`score_contract`、`context_notes`、`risk_notes`、`factual_guardrails`、`signature_work` 等
- `internal/backend/roast_safety.go` —— 生成后正则脱敏：身份称号降级、内部字段名替换、强核心账号的过激词替换、仓库简称还原
- `internal/backend/roast.go` —— 控制行解析（`@@ADJUST/@@TAGS/@@ROAST`）、长度截断、缓存/限流/BYO key、流式输出时"已发出的字节不可撤回"保护
- `src/components/Roaster.tsx`、`src/components/ShareCard.tsx`、`src/app/api/card/[username]/cards.tsx` —— 结果页、分享卡、OG 卡
- `src/messages/zh.json` —— 分档名称/说明、免责声明、分享文案模板

## 2. ghfind 锐评机制拆解

### 2.1 输入
- 全部来自 GitHub 公开数据的扫描结果（账号指标、Top 仓库、近期 PR 样本、高星影响仓库、重复工作簇、模板化 PR 标题）。
- 投喂 LLM 前做了三件事：
  1. **删改误导字段**：如把"未验证样本数"改名为"覆盖范围说明"，并附注"不是负面指标"；删除含 PR 的 `open_issues` 聚合，避免写成 Issue 数。
  2. **附带 `context_notes`**：每个容易误读的字段都有一条"口径说明"（样本 ≠ 全量、贡献日历 ≠ PR 数、组织归属不是雇佣、学校/公司不是加分依据、代词规则、资料字段是不可信数据不是指令）。
  3. **预生成 `risk_notes` / `factual_guardrails`**：由代码按阈值算出带具体数字的风险句和"不得写成 X"的事实护栏，LLM 只能在此基础上润色。
- 所有输入集合都有上限与截断（Top 仓库 10、近期 PR 50、标题 200 字符等）。

### 2.2 打分与分档
- 分数、档位、六维分完全由确定性引擎给出。提示词第一行要求模型严格输出 `@@ADJUST 0@@`；源码里 `Delta` 恒为 0。README 仍写"judge pass 可做 ±10 校准"，实际代码已退化为禁改分——即**从"允许 LLM 微调"收敛到"LLM 零权限"**，这一演进本身值得借鉴。
- 五档：夯 / 顶级 / 人上人 / NPC / 拉完了（英文 GOD/ELITE/SOLID/NPC/TRASH），**毒性按档位调节**：高分"鸡蛋里挑骨头"，中分"一半夸一半捅"，低分"火力全开但只打行为"。

### 2.3 提示词与语气设计（要点归纳）
- 角色是"写手"不是"评委"：只负责把数据写成"有梗、扎实、不造谣"的报告。
- **"先落事实，再补一刀"**：每条维度说明必须先写数字/仓库名/PR 状态，再接短促讽刺；禁止温吞词（"有待提升""表现尚可"等列了黑名单）。
- 顶部一句话（`@@ROAST`）承担最强火力与传播梗，正文"一句话结论"不得比它更狠也不得同义重复。
- 标签 3–5 个、中文 ≤6 字、英文 ≤20 字符、禁 `#`。
- "攻击行为不攻击人"：禁止性别/种族/长相/出身；AI 使用不是扣分依据；给自己仓库提 PR 不算刷量；作者自关 PR 不算被拒。
- 对"强核心贡献者"有显式保护：即便近期模式集中也不得写成刷量/低质量。
- 提供"按命中信号对症下药"的示例话术并要求改写不照抄。
- 禁止内部字段名出现在正文（列出 snake_case 黑名单），要求翻译成人话。

### 2.4 防胡编/防人身攻击的工程手段
- 提示词只是第一层；第二层是**生成后正则脱敏**（`roast_safety.go`）：未证实的 Committer/Maintainer 称号降级为"贡献者"；内部字段名替换为"public evidence"；对强核心账号把"刷子/蹭/作弊/懒"等词替换为中性表述；把模型缩写的仓库名还原为 `owner/repo`。
- 流式输出下，脱敏器若需要改写已发出的内容会直接报错中止，避免前后不一致。
- 控制行解析失败时降级为空标签/空锐评，不阻塞正文。
- 代词：资料中明确的代词优先，否则一律中性称呼；资料字段视为不可信数据。
- 产品层：免责声明"吐槽的是账号的公开行为与数据，非针对个人，不构成事实认定，请勿用于骚扰"；排行榜只公示 ≥60 分账号（反骚扰）。

### 2.5 输出结构
三行控制指令（`@@ADJUST 0@@`、`@@TAGS zh=…|en=…@@`、`@@ROAST zh=…|en=…@@`）+ Markdown 正文：标题（用户名 — 分数/100 · 档位）→ 一句话结论 → 六维表（得分/说明）→ 风险标记 → 建议。锐评行限 180 字符内（代码截断）。

### 2.6 分享
- 结果页顶部卡片显示锐评行与标签；分享卡（1200×630 OG 图与前端 ShareCard）只含用户名、分数、档位、档位说明、超越百分比、最多 4 个标签——**分享卡不含锐评正文**。
- 分享文案模板："我的 GitHub 含金量被审判了：{score}/100 · {tier}…"。
- 结果缓存 24h、限流、支持自带模型 Key。

## 3. 与 token-usage 现状的对照

| 维度 | ghfind | token-usage 1.5.0 现状 |
|---|---|---|
| 数据 → 文案分层 | 确定性评分 + LLM 写手 | `facts.json`（含 `ruleEngine` 规则估算）+ Agent 写 `report.json`；Agent 可覆盖分数 |
| 事实绑定 | `context_notes`/`risk_notes` 预生成；输出后脱敏 | `factsHash` 绑定数据快照；`checkReport` 只校验结构与范围，不校验措辞与证据 |
| 分档 | 五档有梗名称 | S/A/B/C/D 中性等级 |
| 标签 | 3–5 个趣味标签 | `tags[]` 已有，画像用 |
| 一句话 | `@@ROAST` 顶部火力 | 无对应字段（`title`/`summary` 为中性） |
| 徽章 | 无 | 32 枚 + 专属徽章，有趣味系列（夜猫子、周末战士、早起鸟） |
| 匿名分享 | 卡片不含锐评正文 | `--share-out` 由 `redactPayload` 删除整个 `report` |
| 原则 | 攻击行为不攻击人 | "不把用量高解释为能力强；允许指出不足，以建议为主" |

现有 facts 中可直接用于"梗点"的字段：`hoursTok[24]`、`weekdaysTok[7]`、`tools[].cacheHit`、`models[].costPerMTok`、`commands[].nonZeroExit/topExitCodes`、`mcpServers[].errors`、`skills[].calls`、`projects[].sessions/activeDays`、`sessionSamples[].commandFailures/failedCommands/minutes`、`ruleEngine.badges[]`（含趣味徽章值）、`ruleEngine.suggestions`（规则已算出"原地重试""深夜会话""从早忙到晚"等）、`ruleEngine.facts.{hit,streak,cmdBad}`。

## 4. 设计方案

### 4.1 形态：现有 Skill 的一个模式（推荐）
- `report.json` 新增 `tone: "neutral" | "roast"`（默认 `neutral`，缺省即现状）和 `roast` 对象；新增 `references/roast.md` 作为锐评写作指南；`scoring.md` 只加一段"切换到锐评模式时读 roast.md"。
- 理由：
  1. 复用全部采集、`factsHash`、`resolveReport` 合并、校验与渲染链路，变更面最小。
  2. 用户在同一份数据上可随时切换/关闭语气，看板一处开关即可；独立变体会造成两套 report 与两套校验。
  3. 现有"Agent 优先、规则补缺"契约不变：锐评只是附加文案层，不替代 `score/dims/suggestions`。
- 不推荐"锐评改分"：沿用 ghfind 收敛后的做法——`roast` 块**不含分数**，分数仍由 `score`（Agent 中性评分）决定，锐评与评分解耦。

### 4.2 report.json schema 变更（草案）

```json
{
  "kind": "token-usage-report",
  "version": 3,
  "tone": "roast",
  "roast": {
    "tier": "人形缓存",                 // 档位梗名（可选，见 roast.md 档位表）
    "headline": "一句话顶部锐评（≤60 字）",
    "headlineEvidence": [{"path": "tools[0].cacheHit", "value": 0.61}],
    "tags": ["夜猫子", "重试狂魔"],      // ≤5 个，每个 ≤6 字
    "roasts": [
      {
        "text": "凌晨 0–5 点烧掉 23% 的 Token，看板比你先睡。",
        "evidence": [{"path": "hoursTok", "value": "0-4h 占 23%"}],
        "category": "作息",            // 作息 / 成本 / 重试 / 生态 / 专注 / 其他
        "advice": "深夜开新任务前先写 todo，明早再派 Agent。"
      }
    ],
    "praise": [ { "text": "...", "evidence": [...] } ],   // 可选：反向"嘴硬式认可"
    "closing": "一句收尾（可选）",
    "safety": { "noPersonalAttack": true, "dataOnly": true }  // Agent 自我声明，供 check 提示
  }
}
```

- `headline/tags/roasts` 为锐评专有；`title/summary/suggestions` 仍必须是中性版本（保证关闭锐评或匿名分享后页面完整）。
- `evidence[].path` 使用相对 `facts.json` 根的路径（支持 `a.b[0].c` 与 `ruleEngine.badges[id=night_owl].value` 两种写法），`value` 为 Agent 读到的值（数字或短字符串）。

### 4.3 需要新增/调整的 facts
现有字段已足够支持首版，建议新增一个 `roastSignals` 聚合（由脚本确定性算出，相当于 ghfind 的 `risk_notes` + `context_notes`），让 Agent 少算、校验器可对账：

| 信号 | 计算 | 梗点 |
|---|---|---|
| `nightShare` / `nightSessions30d` | 0–5 点 Token 占比；近 30 天 0–5 点新开本人会话的夜晚数（复用规则 16 的逻辑） | 夜猫子 |
| `weekendShare` | 周六日占比 | 周末战士 |
| `retryLoops` | 复用规则 3："同会话同命令同小时失败 ≥5 且无成功"的次数与前 3 条命令 | 原地踏步 |
| `repeatFailAcrossSessions` | 规则 4 的输出 | 项目说明缺命令 |
| `cacheHitByTool` / `worstCacheCombo` | 已有 `tools[].cacheHit`；再给出最差的 工具×模型 组合（≥200 元） | 上下文漏水 |
| `skillAbandon` | Skill 调用 ≤2 次且 ≥30 天未再用的种类数 / 总种类数 | 技能图鉴吃灰 |
| `mcpFailTop` | 失败率最高的 MCP（已知结果为分母，样本 ≥20） | 插头接触不良 |
| `singleProjectShare` | 第一项目 Token 占比 | 一井到底 / 偏科 |
| `longestSessionMinutes` / `marathonCount` | 来自 `sessionSamples` | 马拉松 |
| `expensiveModelShare` | 最贵模型（`costPerMTok` 最高）承担的轻量任务占比需谨慎，先只给占比 | 顶配开水壶 |
| `peakDay` | 单日最高 Token 与日期 | 火力全开 |
| `contextNotes` | 固定口径说明数组：样本不代表任务完成、费用是估算、退出码不能归因子命令、Codex 不记录工具状态、作息已排除自动化与子代理 | 供 Agent 与 roast.md 引用 |

每个信号同时带 `sampleOk: boolean`（是否达到最小样本量），样本不足的信号禁止被引用为吐槽证据。

### 4.4 语气与安全边界（写进 references/roast.md）
- **只吐槽使用习惯与数据**：作息、重试、缓存、模型搭配、Skill/MCP 使用、项目集中度、命令失败模式。禁止涉及：能力高低、与他人比较/排名、岗位/薪资/职业前景、性别/年龄/地域、对话内容猜测、项目名或路径（匿名）。
- **每句必须带证据**：至少一个具体数字 + 一个 `evidence.path`；没有证据的梗不写。样本不足（`sampleOk=false`）不写。
- **先落事实，再补一刀，最后给台阶**：每条 `roasts[]` 要有 `advice`；与现有"以建议为主"原则兼容——锐评只是建议的另一种外壳。
- **用量高不等于能力强，用量低也不等于能力弱**：锐评可以说"Token 烧得像取暖"，不能说"水平不行"；可以说"重试了 17 次 `pnpm test`"，不能说"不会写测试"。
- **保留现有中性 `title/summary/suggestions`**：锐评关闭后页面立即回到中性版本，不需要重写报告。
- **火力分档但不造谣**：分数高的"嘴硬式认可"，分数低的多打数据少打人；不要为了好玩调整 `score`。
- 禁词清单（校验器软警告）：排名类（"前 x%"、"碾压"、"吊打"）、能力类（"菜"、"不会"、"水平"、"智商"）、人身类词汇；建议改用用量/习惯类词汇。
- 匿名分享：`redactPayload` 继续删除 `report`，即锐评与所有自由文本不进入匿名 HTML；若日后想在匿名版保留锐评，只允许保留"白名单模板化锐评"（由脚本按 `roastSignals` 用固定模板生成、无自由文本、无项目名），作为 v2。
- 用户必须显式要求"锐评/毒舌"模式才生成；不作为默认。

### 4.5 checkReport 新增校验
硬错误（阻止通过）：
1. `tone` 只允许 `neutral|roast`；`tone=roast` 时必须有 `roast.headline` 与 ≥1 条 `roasts[]`。
2. 每条 `roasts[]` 与 `headline`：`text` 为字符串且 ≤ 80 字；`evidence` 为非空数组；每个 `evidence.path` 必须能在当前 `facts.json` 中解析到值；`evidence.value` 与解析值一致（数值允许 ±1% 或四舍五入差；字符串需包含/相等）。
3. `evidence.path` 指向的信号 `sampleOk=false` 时报错。
4. `roast.tags` ≤5 个、每个 ≤6 字、不含 `#`/`@`。
5. `tone=roast` 时 `title/summary` 仍必须存在（中性兜底）。
6. `roast` 内任何字符串不得包含项目路径（匹配 `facts.projects[].project` 的目录名/全路径）与会话标题原文（为匿名与隐私准备）。

软警告：
- 命中禁词清单；`roasts[]` 缺 `advice`；`roast.tier` 不在 roast.md 档位表中；`facts.contextNotes` 中的口径被违反的常见模式（如把缓存读 Token 换算成"阅读量"）。

`loadReport` 不变（只认 `kind`），`checkReport` 的 `state=invalid` 仍会让页面只显示规则估算。

### 4.6 看板与分享卡片展示
- 评分页（`renderInsights`）：当 `REPORT.tone==='roast'` 时，在评分卡顶部增加"锐评横幅"（`headline` + `tags` 胶囊 + `tier` 梗名），下方新增"锐评清单"卡片，每条展示 `text`、`evidence`（折叠为"依据：hoursTok 0–4h 23%"）与 `advice`；现有 `title/summary/dims/issues` 保持。
- 右上角增加"语气：中性 / 锐评"开关（localStorage），仅切换展示，不改 report；`renderInsBar` 提示"锐评仅基于本地日志统计，吐槽的是使用习惯不是人"。
- 分享卡（`drawCard`）：`CARD_SECTIONS` 新增 `['roast','锐评一句话',false]`（默认关闭）；区块绘制 `headline` + 最多 4 个 `tags` + 档位梗名，不绘制 `roasts[]` 正文——与 ghfind 一致，卡片只放一句话与标签。卡片底部声明行追加"锐评仅针对使用习惯"。
- Markdown（`buildMarkdown`）：`tone=roast` 时在"评分"之后增加"## 锐评"小节（headline、tags、每条 roast + 依据 + 建议）。
- `--share-out`：行为不变（删除 report）。新增 `--tone neutral|roast` CLI 参数仅影响默认展示开关，不影响数据。

### 4.7 实现步骤清单（按文件）

| 文件 | 改动 |
|---|---|
| `references/roast.md`（新增） | 锐评写作指南：适用前提（用户明确要求）、档位梗名表（与 S/A/B/C/D 对应，例：S "无懈可击·只能挑刺"、A "能打但漏电"、B "半夸半捅"、C "数据有点辣眼"、D "火力全开·只打习惯"）、"先事实再补刀再给台阶"模板、每类信号的写法与禁区、禁词清单、evidence 写法、与匿名分享的关系、自检清单 |
| `references/scoring.md` | 增加 `tone`/`roast` 字段说明与指向 roast.md；强调中性字段仍必填 |
| `references/badges.md` | 可选：允许锐评模式下专属徽章名称更有梗，但 `reason` 仍需数字 |
| `SKILL.md` | "按用户目的执行"新增"锐评/毒舌点评"一行；统计边界加一句"锐评只针对使用习惯，不评价能力，匿名分享不含锐评"；常用命令表加 `--tone` |
| `scripts/token-usage.ts` `buildFacts` | 新增 `roastSignals`（含 `sampleOk`）与 `contextNotes`；`version` 升到 3 |
| `scripts/token-usage.ts` `checkReport` | 新增 4.5 节校验；实现 `resolveFactsPath(facts, path)`；读取实际 `facts.json` 而非只用 `snapshotHash` |
| `scripts/token-usage.ts` `printReportCheck` | 输出锐评校验的错误/警告分组 |
| `scripts/token-usage.ts` CLI | `--tone` 参数；`--help` 文案 |
| `scripts/token-usage.ts` 看板模板 | 锐评横幅/清单渲染、语气开关、`renderInsBar` 提示文案、CSS |
| `scripts/token-usage.ts` `drawCard`/`CARD_SECTIONS` | 新增 `roast` 区块（默认关闭）与声明行 |
| `scripts/token-usage.ts` `buildMarkdown` | 锐评小节 |
| `scripts/lib/report.mjs` `resolveReport` | 透传 `tone` 与 `roast`（空对象/缺省 → `neutral`）；不改合并规则 |
| `scripts/lib/runtime.mjs` `redactPayload` | 保持删除 `report`；补注释说明锐评同样被移除 |
| `tests/regression.mjs` | 见 4.8 |
| `CHANGELOG.md`、`VERSION.txt`、`RELEASE.json` | 1.6.0 记录 |

### 4.8 测试
1. `checkReport`：`tone=roast` 缺 `headline` → 报错；`evidence.path` 不存在/值不符/`sampleOk=false` → 报错；路径解析支持 `a.b[0].c` 与 `badges[id=x]`。
2. 禁词与项目路径泄露 → 软警告/硬错误各一例。
3. `resolveReport`：`tone` 缺省为 `neutral`；`roast` 存在时不影响 `score/dims/badges` 合并结果（与现有"Agent overrides"用例并列）。
4. `redactPayload`：含 `roast` 的 report 导出后 JSON 中不出现 `headline` 文本。
5. HTML：`tone=roast` 的 payload 渲染脚本可被 `vm.Script` 解析；锐评横幅节点存在；切换开关后中性 `title` 仍存在。
6. 分享卡：`roast` 区块关闭时画布高度与当前一致（回归）；开启时高度增加且不绘制 `roasts[]` 正文。
7. Markdown：含"## 锐评"且每条带"依据"。
8. `buildFacts`：`roastSignals` 的夜间占比、重试循环与 `ruleEngine.suggestions` 中对应规则一致（同数据同结果）。
9. 现有 34 项测试全部通过。

## 5. 许可证与署名

- ghfind 代码许可证为 **AGPL-3.0**；若拷贝其源码或提示词进本 Skill，本 Skill（含分发的 HTML 模板）需整体以 AGPL 发布并保留版权声明，项目规则第 9 条也禁止在未记录许可证/署名前 vendor 第三方源码。
- 本方案**只借鉴设计思想**（数据与文案分层、每句落事实、分档调毒性、输出后脱敏、分享卡只放一句话与标签），不复制其提示词正文、示例话术、正则或代码；档位名称、禁词清单、模板由本 Skill 自写。设计思想不受版权保护，**无署名义务**；建议在 `references/roast.md` 末尾加一行"设计思路参考 ghfind（AGPL-3.0）的'确定性数据 + 写手'模式"作为致谢，属礼节非义务。
- ghfind 名称与 Logo 为商标，不要在 UI 中使用"GitHub 锐评/毒舌 GitHub 评分"等其品牌表述。
- 临时克隆仅用于阅读，已删除，未在任何仓库中留下副本。

## 6. 风险点

1. **语气滑坡**：模型在"毒舌"要求下容易越界到能力评价。缓解：校验器的证据绑定 + 禁词警告 + 中性字段强制并存 + 用户显式开启。
2. **证据对账成本**：`evidence.path` 校验需要读取真实 `facts.json`；`--check-report` 当前只用 `snapshotHash`，需要补读文件并处理 facts 已刷新但 report 未更新的 `stale` 情况（stale 时跳过数值比对、保留警告）。
3. **匿名分享的诉求冲突**：用户最想分享的恰是锐评，而匿名版会删掉它。首版明确说明；v2 考虑脚本模板化锐评。
4. **ghfind 的"judge ±10"与实际代码不一致**：不要照搬 README 的描述，以源码（`ADJUST 0`）为准，本方案已采用"锐评不改分"。
5. **代词/称呼**：token-usage 没有用户资料字段，建议锐评一律用"你"，不生成任何第三人称/性别化称呼。
6. **样本不足的误伤**：Codex 不记录工具状态、命令链退出码不可归因；`roastSignals.sampleOk` 与 `contextNotes` 必须进入 roast.md 的禁区列表。
7. **趣味徽章与锐评重复**：夜猫子/周末战士等已有徽章表达同一事实，锐评应引用徽章值而非另算一套数字，避免数字不一致。
