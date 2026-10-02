# Agent 点评与数据契约（1.6.0）

点评按用户需求生成，不是查询或打开看板的前置条件。

## 工作流

1. 读取本次 `facts.json`，确认范围、样本覆盖、定价覆盖、未知结果及读取异常。
2. 根据标题、聚合指标和抽样摘要分析。用户告知的岗位优先，自动岗位判定仅供参考。
3. 把证据与推断分开；无法确认任务完成、需求质量、人员能力或原因时明确保留判断。不要因字段要求编造三个领域或固定条数的建议。
4. 写 `report.json`，`factsHash` 与数据包一致。记录 `scope`、`generatedAt`；需要固定规则补缺范围时，使用相同快照的 `analysisBase`（由 `insightsFromPayload` 生成的规则结构）。
5. `--check-report` 校验结构；再生成看板。旧范围会提示，不阻止查看。

语气尊重、具体、客观。允许“问题、错误、失败”等中性用词，不贬低用户。不要写未经校准的“前 10%”排名，也不要把缓存重读 Token 比喻成实际阅读书籍数。

## 报告结构

`kind` 必须是 `token-usage-report`。其他分析字段按证据与用户需求提供；省略字段由规则补充。以下是结构示例，并非用户的真实评价：

```json
{
  "kind": "token-usage-report",
  "version": 2,
  "generatedAt": "2026-09-28T12:00:00+08:00",
  "generatedBy": "Agent",
  "factsHash": "从 facts.json 原样复制",
  "factsGeneratedAt": "从 facts.json 原样复制",
  "scope": "明确说明日期、工具与项目范围",
  "role": "技术岗位",
  "score": 83,
  "grade": "A",
  "title": "基于证据的画像",
  "summary": "观察、限制与改进方向。",
  "tags": [],
  "dims": [{"name":"命令稳定性","score":80,"comment":"描述依据"}],
  "highlights": [{"icon":"✓","text":"带有证据的亮点"}],
  "suggestions": [{"level":"推荐","title":"建议","detail":"证据","advice":"具体动作"}],
  "badges": [{"id":"cache_master","tier":3,"comment":"Agent 评语","value":"指标值"}],
  "customBadges": [{"name":"专属徽章","tier":3,"reason":"理由"}],
  "fluency": [{"name":"委派","score":80,"comment":"证据与限制"}],
  "workAreas": [{"name":"工作领域","desc":"从标题和统计观察到的内容"}],
  "projectRules": [{"rule":"可执行规则","why":"适用范围与依据"}]
}
```

可选扩展：`interactionStyle`、`whatWorks`（title/desc）、`horizon`（title/desc/prompt）、`funMoment`、`closing`、`notes`。

## 锐评模式（可选）

用户明确要求“锐评 / 毒舌 / 吐槽”时，先照常写完中性版本，再阅读 [锐评写作指南](roast.md)，在同一份报告里追加：

- `tone`：`neutral`（默认，缺省即中性）或 `roast`。
- `roast`：`tier`、`headline`、`headlineEvidence`、`tags`、`roasts[]`（text / evidence / category / advice）、可选 `praise`、`closing`、`safety`。

`tone=roast` 时 `title`、`summary` 仍必须存在，作为关闭锐评或匿名分享时的中性兜底。`roast` 不含分数，分数只由 `score` 决定。每条锐评的 `evidence.path` 必须能在 `facts.json` 里解析到相同的值，且不能引用 `roastSignals` 中 `sampleOk=false` 的信号；`--check-report` 会逐条对账。

## 覆盖与范围

- score、summary、title、tags、highlights、suggestions 等以 Agent 为准，空数组表示明确不展示该类内容；`0` 是有效分数。
- dims、fluency 按 name 合并；badges 按 id 合并，缺失字段逐项补齐。空数组清空该组。
- badge 支持 name/icon/tier/comment/value/next/progress/unlocked。档位变化但未提供进度或解锁日期时，不沿用规则档位对应的值。
- customBadges 参与 XP 和等级。默认按最终合并徽章重算；若 Agent 提供 level，需完整包含 level/xp/cur/next/progress/rank。
- challenges、weekStart、badgeWindow、facts 可显式覆盖。没有证据不要手填这些数值。
- `analysisBase` 是点评生成时的规则补缺快照；分享、页面、Markdown 使用同一份。不同筛选只影响原始统计，不重写点评范围。
- `factsHash` 校验的是实际数据和范围，不是仅比较生成时间。旧版报告未绑定摘要时保留，提示建议更新；不得只替换 hash 冒充重新分析。

## 评分与建议

规则维度和权重仅供参考。若用户需要分数，解释依据和不确定性；无证据不补精确分数。等级对应 S≥90、A≥80、B≥70、C≥60，其余 D。新增建议不必改变用户已有的 Agent 评分。

不要仅由命令次数、模型种类、会话时长推断人的能力。重点是可验证的工作流建议：已确认的构建命令、读取异常修复、上下文边界和有依据的配置改进。

若用户仅要求改版或主题，不重写既有评分与观点；可以清理已确认没有依据的排名措辞，并记录迁移说明。
