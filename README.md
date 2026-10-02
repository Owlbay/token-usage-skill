# token-usage skill

`token-usage` Skill 的版本归档：从本地 AI 编码工具日志统计 Token、预估费用、MCP/Skill 使用与命令结果，生成离线看板。

## 结构

```text
versions/
├── 1.4.0/        # 原始发布包
└── 1.5.0/        # 当前版本：扫描性能修复 + Codex 并行解析
```

每个版本独立成目录，发布后不再修改，新改动开新版本目录；各版本差异见目录内 `CHANGELOG.md`。`RELEASE.json` 记录该版本各文件的 SHA-256。

## 使用

需要 Node ≥ 22.18，无需安装依赖。

```bash
cd versions/1.5.0
node scripts/token-usage.ts --open
```

安装为用户级 Skill：

```bash
cp -R versions/1.5.0 ~/.claude/skills/token-usage
```

## 新增版本

1. 解压到 `versions/<版本号>/`，目录内直接是 `SKILL.md`。
2. 按 `RELEASE.json` 校验文件哈希，运行 `node --test tests/*.mjs`。
3. 检查无密钥、内部地址等敏感内容后提交。
