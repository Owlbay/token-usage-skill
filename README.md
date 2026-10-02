# token-usage skill

`token-usage` Skill 的版本归档：从本地 AI 编码工具日志统计 Token、预估费用、MCP/Skill 使用与命令结果，生成离线看板。

## 结构

```text
versions/
├── 1.4.0/        # 原始发布包
├── 1.5.0/        # 扫描性能修复 + Codex 并行解析
├── 1.6.0/        # 锐评（roast）模式
└── 1.6.1/        # 当前版本：锐评调优（毒舌技法、放宽长度、修正禁词误伤）
docs/
└── roast-design.md  # 锐评模式的调研与设计方案
```

每个版本独立成目录，发布后不再修改，新改动开新版本目录；各版本差异见目录内 `CHANGELOG.md`。`RELEASE.json` 记录该版本各文件的 SHA-256。

## 使用

需要 Node ≥ 22.18，无需安装依赖。

```bash
cd versions/1.6.1
node scripts/token-usage.ts --open
```

安装为用户级 Skill：

```bash
cp -R versions/1.6.1 ~/.claude/skills/token-usage
```

锐评模式（1.6.0 起）：对 Agent 说“锐评一下我的 AI 用量”，它会先写中性点评，再按 `references/roast.md` 追加只针对使用习惯、每句带数据证据的锐评，并用 `--check-report` 对账。看板评分页可切换“中性 / 锐评”语气；`--tone roast` 指定默认语气；匿名分享不含锐评。设计与取舍见 [docs/roast-design.md](docs/roast-design.md)。

```bash
node scripts/token-usage.ts --check-report    # 校验报告与锐评证据
node scripts/token-usage.ts --tone roast --open
```

## 新增版本

1. 解压到 `versions/<版本号>/`，目录内直接是 `SKILL.md`。
2. 按 `RELEASE.json` 校验文件哈希，运行 `node --test tests/*.mjs`。
3. 检查无密钥、内部地址等敏感内容后提交。
