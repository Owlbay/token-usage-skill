# 锐评模式写作指南（1.6.0）

锐评是点评的另一种语气：同一份数据、同一个分数，换成带梗的说法。它是 `report.json` 里的一个附加文案层，不替代中性点评，也不改变评分。

## 适用前提

- **只有用户明确要求“锐评 / 毒舌 / 吐槽 / roast”时才写**。默认生成中性点评，不要主动切换语气。
- 先按 [评分指南](scoring.md) 完成中性版本：`title`、`summary`、`score`、`suggestions` 都要照常写好。锐评关闭或匿名分享时，页面直接回到中性版本。
- 锐评一律用“你”称呼用户，不生成任何第三人称、性别化或身份类称呼。

## 数据从哪来

1. 读 `facts.json` 的 `roastSignals`：脚本确定性算好的梗点，每项带 `value` 和 `sampleOk`。
2. 读 `facts.json` 的 `contextNotes`：口径说明。写之前逐条过一遍，违反任何一条的句子都不能写。
3. 也可以引用 `facts.json` 里的其他字段（`tools[0].cacheHit`、`ruleEngine.badges[id=night_owl].value` 等）。趣味徽章已经表达了同一事实时，优先引用徽章值，避免两套数字。

| 信号 | 含义 | 可用的梗方向 |
|---|---|---|
| `nightShare` | 0–5 点 Token 占比 | 作息、熬夜 |
| `nightSessions30d` | 近 30 天在 0–5 点新开本人会话的夜晚数 | 作息 |
| `weekendShare` | 周六日 Token 占比 | 周末加班 |
| `retryLoops` | 同会话同命令同一小时失败 ≥5 且没成功的次数，`top` 为前 3 条命令 | 原地打转 |
| `repeatFailAcrossSessions` | 同项目同命令在 ≥5 个会话都失败过的条数（不含项目名） | 项目说明缺命令 |
| `cacheHitByTool` / `worstCacheCombo` | 各工具缓存命中率；花费 ≥200 元的工具×模型组合里命中率最低的一组 | 上下文漏水 |
| `skillAbandon` | 调用 ≤2 次且 30 天以上没再用的 Skill 数 | 技能图鉴吃灰 |
| `mcpFailTop` | 失败率最高的 MCP 服务（已知结果为分母） | 插头接触不良 |
| `singleProjectShare` | 第一项目 Token 占比 | 专注、一井到底 |
| `longestSessionMinutes` / `marathonCount` | 最长会话分钟数；≥180 分钟的会话数（超过 24 小时的续用会话不计） | 马拉松 |
| `expensiveModelShare` | 单价最高模型的 Token 占比 | 顶配模型 |
| `peakDay` | 单日最高 Token 与日期 | 火力全开 |

**`sampleOk=false` 的信号一律不能引用**，`--check-report` 会直接报错。样本不足时宁可少写一条。

## 档位梗名

档位跟随中性评分的等级（S ≥ 90、A ≥ 80、B ≥ 70、C ≥ 60、其余 D），只换名字，不另算分。火力随档位变化，但永远只打习惯。

| 等级 | `roast.tier` | 火力 |
|---|---|---|
| S | 无懈可击·只能挑刺 | 嘴硬式认可为主，只挑最小的毛病 |
| A | 能打但漏电 | 先认可再补刀，吐槽集中在一两个明显漏洞 |
| B | 半夸半捅 | 夸和吐槽各占一半 |
| C | 数据有点辣眼 | 吐槽为主，每条都配可执行的台阶 |
| D | 火力全开·只打习惯 | 火力最大，但只针对数据里的习惯，不针对人 |

## 每条怎么写：先事实，再补刀，最后给台阶

1. **先落事实**：句子里要有具体数字，来自 `evidence` 指向的字段。
2. **再补一刀**：一句短促的比喻或反差，点到为止。
3. **最后给台阶**：`advice` 写一个明天就能做的动作。锐评只是建议的另一种外壳。

自写示例（结构演示，数字需换成真实 facts）：

- “凌晨 0–5 点烧掉 23% 的 Token，屏幕的作息比你规律。” → 台阶：“深夜想到的任务先记下来，第二天再派给 Agent。”
- “`pnpm test` 在同一小时里连续失败 6 次，Agent 和测试在比耐心。” → 台阶：“在 AGENTS.md 写一条能单独跑通的最小测试命令。”

`headline` 是全篇火力最集中的一句（≤60 字），清单里的句子不要比它更狠，也不要和它重复。`closing` 可选，用来收个温和的尾。`praise` 可选，写“嘴硬式认可”，同样需要证据。

## 禁区

只能吐槽：作息节奏、重试与失败模式、缓存与模型搭配、Skill / MCP 使用、项目集中度、会话长度。

不能涉及：

- 能力高低、水平、智商；“不会写测试”这类结论（可以说“重试了 17 次”，不能说“不会”）。
- 与他人比较、排名、“前 x%”、碾压、吊打。
- 岗位、薪资、职业前景；性别、年龄、长相、地域等人身属性。
- 对话内容的猜测；项目名、目录名、路径、会话标题原文（隐私与匿名）。
- 把缓存读 Token 换算成“阅读量”或读了多少本书。
- 把费用说成账单、把样本说成“全部任务”、把命令链退出码归到某个子命令、把 Codex 未知状态写成失败。
- 用量高就等于厉害、用量低就等于不行——两种说法都不成立。

`--check-report` 会对排名、能力、人身类词汇给出软警告（如“碾压、吊打、菜、不会、水平、智商、能力”），对项目路径、目录名、会话标题直接报错。

## report.json 写法

```json
{
  "tone": "roast",
  "roast": {
    "tier": "能打但漏电",
    "headline": "一句话顶部锐评（≤60 字）",
    "headlineEvidence": [{ "path": "roastSignals.nightSessions30d.value", "value": 21 }],
    "tags": ["夜猫子", "周末战士"],
    "roasts": [
      {
        "text": "≤80 字，先数字后补刀",
        "evidence": [{ "path": "roastSignals.nightShare.value", "value": "33.1%" }],
        "category": "作息",
        "advice": "一个具体动作"
      }
    ],
    "praise": [{ "text": "嘴硬式认可", "evidence": [{ "path": "tools[0].cacheHit", "value": 0.987 }] }],
    "closing": "可选收尾（≤80 字）",
    "safety": { "noPersonalAttack": true, "dataOnly": true }
  }
}
```

- `roast` 里不能有 `score`、`grade` 等分数字段：锐评不改分。
- `tags` 最多 5 个，每个不超过 6 个字，不含 `#`、`@`。
- `category` 取 作息 / 成本 / 重试 / 生态 / 专注 / 其他。
- 完整示例见 `examples/roast-report.example.json`（已去除项目与会话信息）。

### evidence 写法

- `path` 相对 `facts.json` 根，支持 `a.b[0].c` 与按字段选数组元素 `arr[key=value]`，例如 `roastSignals.cacheHitByTool.value[tool=Codex].cacheHit`、`ruleEngine.badges[id=night_owl].value`。
- `value` 写读到的值：数字原样写，也可以写成百分数（`"33.1%"` 对应 `0.331`）或带 万 / 亿 / k / M / B 单位；允许 ±1% 或按书写精度四舍五入的差。字符串需与原值相等或互相包含。
- 尽量指向具体数值。指向数组或对象时无法逐值对账，只给警告。
- facts 刷新后旧点评不会被重新对账，只提示范围；需要时重新分析，不要只替换 `factsHash`。

## 与看板、分享的关系

- 看板评分页右上角有“语气：中性 / 锐评”开关，只切换展示，不改报告。`--tone neutral|roast` 指定默认语气，同时决定 Markdown 是否包含“锐评”小节。
- 分享卡片的“锐评一句话”区块默认关闭；打开后只画 `headline`、最多 4 个标签与档位梗名，不画清单正文。
- 匿名分享 `--share-out` 删除整个报告，锐评不会进入匿名 HTML。

## 自检清单

写完运行 `--check-report` 之前，逐条确认：

1. 用户确实要求了锐评。
2. 中性 `title` / `summary` / `suggestions` 完整。
3. 每句都有数字，并且 `evidence` 能在 facts 中找到同样的值。
4. 没有引用 `sampleOk=false` 的信号。
5. 没有项目名、路径、会话标题、他人比较、能力或人身评价。
6. 每条 `roasts[]` 都有 `advice`。
7. `tier` 与中性评分的等级对应，`roast` 里没有分数。
8. 读一遍：被吐槽的人看完会笑，而不是被冒犯。

---

致谢：设计思路参考 ghfind（AGPL-3.0）的“确定性数据 + 写手”模式；本文的档位名、禁词、示例与模板均为本 Skill 自写。
