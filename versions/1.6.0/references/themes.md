# 主题设计与分享指南

本文件告诉 Agent 怎么按用户的描述设计看板主题、分享卡片主题和卡片模板，以及怎么把它们分享给别人。

## 三种主题

| 类型 | `kind` | 作用 | 出现在看板哪里 |
|---|---|---|---|
| 页面主题 | `page-theme` | 看板本身的配色：背景、卡片、文字、强调色、热力图、圆角 | 右上角调色板 →「外观」 |
| 卡片主题 | `card-theme` | 分享图片的样式：背景（渐变、纹理、光晕）、字体、配色、热力图 | 分享 →「卡片主题」 |
| 卡片模板 | `card-template` | 卡片主题，加上要展示的区块、是否显示费用、副标题 | 分享 →「卡片主题」（带「文件」标记） |

内置主题一共 11 个：
- **页面主题 4 个**：默认深色、默认浅色、GitHub 深色、GitHub 浅色。
- **卡片主题 7 个**：`midnight`（暗夜）、`github`、`github-light`、`aurora`（极光）、`paper`（纸感）、`terminal`（终端）、`neon`（霓虹）。

## 用户说「帮我设计一个 xx 风格的主题」时

1. **弄清需求**：用户要的是看板配色，还是分享图片的样式？没说清时，两种都做，写进同一个文件，用数组存放。
2. **选定配色**：先确定基调（深色还是浅色），再确定一个主色。其余颜色从主色派生，具体方法见下文「设计原则」。
3. **写文件**：写到 `~/.token-usage/themes/<英文id>.json`。一个文件里可以放单个对象、一个数组，或 `{"themes": [...]}`。
4. **生成看板**：运行 `node scripts/token-usage.ts --open`。终端会打印「已加载 N 个自定义主题 / 模板」；格式有误时，会打印出错的文件名和原因。
5. **告诉用户去哪里选用**：页面主题在「外观」里，卡片主题在「分享卡片」里，都会带「文件」标记。

用户也可以在界面里自己调。「外观 → 自定义当前主题」和「分享 → 自定义卡片主题」都有颜色选择器，改动实时预览，点「保存为我的主题」即可保存；已保存的主题再次编辑时，按钮会变成「保存修改」，并出现「删除」（需要再点一次确认）。

## 设计原则

- **对比度**：正文与背景的对比度至少 4.5:1，也就是浅色背景配深色文字、深色背景配浅色文字；次要文字至少 3:1。拿不准时，用主色的深色版做文字色。
- **颜色层级**：
  - `text`：主文字。
  - `muted`：次要文字，约为 `text` 与背景按 65% : 35% 混合的颜色。
  - `dim`：更弱的说明文字。
  - `accent`：强调色，同时用于按钮、选中状态和圆环。
- **热力图**：
  - `heat` 按用量从少到多排列 2–4 个颜色；空格子的颜色单独设置，页面主题用 `vars.cell`，卡片主题用 `colors.empty`。
  - 想要 GitHub 那种分档效果，就用 4 个颜色并设置 `"heatMode": "steps"`；想要连续渐变，就用 `smooth`。
  - 最浅的一档也要和空格子区分得开。
- **卡片背景**：
  - 渐变用 2–3 个相近的颜色。
  - 光晕（`glows`）透明度控制在 0.1–0.35，放在角落。
  - 纹理（`pattern`）要轻，`patternColor` 的透明度控制在 0.03–0.08。
- **面板**：
  - 深色卡片上，`panel` 用 `rgba(255,255,255,0.04–0.1)`。
  - 浅色卡片上，`panel` 用接近白色的实色，再配一条淡描边（`stroke`）。
- **字体**：
  - 取值为 `sans`、`serif` 或 `mono`，也可以直接写 CSS 字体栈。
  - 标题用衬线体（`titleFont: "serif"`）会显得文艺。
  - 等宽体适合极客风格；终端风格可以把 `labelPrefix` 设为 `"# "`，把 `kicker` 设为 `"$ ..."`。
- **配色表**：`palette` 放 6 个颜色，用于列表进度条。第一个用主色，其余用色相拉开的颜色。

## 页面主题 `page-theme`

```json
{
  "kind": "page-theme", "id": "sakura-page", "name": "樱花", "scheme": "light",
  "vars": { "bg": "#fff5f8", "card": "#ffffff", "line": "#f6d3df", "text": "#3b1424", "muted": "#7d4a5e", "accent": "#e0467c" },
  "heat": ["#fde2ea", "#f9a8c4", "#ec5f93", "#be185d"], "heatMode": "steps", "radius": 22, "default": false
}
```

- `vars` 里只有 `bg`、`card`、`text`、`accent` 四个是必填的，其余颜色会自动推导。
- 需要精细控制时，还可以写以下变量：
  - `card2`：次级卡片底色。
  - `line2`：较淡的分隔线。
  - `dim`：更弱的说明文字。
  - `accent2`：强调色的亮色版，用于悬停。
  - `cell`：热力图空格子。
  - `cellFuture`：未来日期的格子。
  - `seg`、`segOn`：分段按钮的底色和选中色。
  - `grid`：图表网格线。
  - `tip`：浮动提示的背景。
  - `danger`：少量警示色。
- `scheme`：取 `dark` 或 `light`。
- `radius`：卡片圆角，取 0–32。
- `"default": true`：用户还没有选过主题时，默认使用这个主题。

## 卡片主题 `card-theme`

```json
{
  "kind": "card-theme", "id": "sakura", "name": "樱花", "extends": "paper",
  "font": "sans", "titleFont": "serif",
  "colors": { "text": "#4a1d2e", "muted": "#8a4b62", "dim": "#c08aa0", "accent": "#e0467c",
              "panel": "rgba(255,255,255,0.72)", "stroke": "#f6c9d8", "track": "#fbe3ec", "empty": "#fbe3ec" },
  "heat": ["#fde2ea", "#f9a8c4", "#ec5f93", "#be185d"], "heatMode": "steps",
  "palette": ["#e0467c", "#f59e0b", "#8b5cf6", "#10b981", "#3b82f6", "#f43f5e"],
  "background": { "type": "linear", "angle": 160, "colors": ["#fff1f5", "#ffe4ec", "#fdf2f8"],
                  "glows": [{ "x": 0.9, "y": 0.05, "r": 520, "color": "rgba(236,72,153,0.18)" }],
                  "pattern": "dots", "patternColor": "rgba(224,70,124,0.06)" },
  "labelPrefix": "", "kicker": "AI CODING REPORT"
}
```

- `extends`：继承一个内置卡片主题，没写的字段都从它那里取。
- `colors`：
  - `panel`：区块面板底色。
  - `stroke`：描边。
  - `track`：进度条底色。
  - `empty`：热力图空格子。
- `background`：
  - `type`：取 `solid`、`linear`（配合 `angle`）或 `radial`。
  - `glows[]`：光晕。`x`、`y` 是占画布宽高的比例，取 0–1；`r` 是像素半径。
  - `pattern`：取 `none`、`grain`、`scanline`、`dots` 或 `grid`。
- 卡片宽 1080 像素，高度随勾选的区块变化。每张卡片底部固定写着「通过 AI 用量洞察 Skill 生成」和「数据为大概统计」的声明，主题无法修改这两行。

## 卡片模板 `card-template`

模板 = 卡片主题 + 展示内容 + 副标题。别人导入模板后，会一次性还原成相同的卡片。

```json
{
  "kind": "card-template", "name": "极简周报",
  "theme": { "kind": "card-theme", "name": "极简", "extends": "github-light" },
  "sections": { "hero": true, "score": true, "badges": true, "stats": true, "heat": true, "tools": false,
                "models": true, "projects": false, "mcp": false, "skills": false, "cmds": true },
  "showCost": false, "subtitle": "本周 AI 编码小结"
}
```

`sections` 各键对应的区块：

| 键 | 区块 |
|---|---|
| `hero` | Token 与费用 |
| `score` | 评分与画像 |
| `roast` | 锐评一句话（默认关闭；只画 headline、最多 4 个标签与档位梗名，需报告含锐评） |
| `badges` | 成就徽章 |
| `stats` | 核心指标 |
| `heat` | 用量天际线 |
| `tools` | 工具占比 |
| `models` | 常用模型 |
| `projects` | 项目排行（默认建议关闭，避免泄露项目名） |
| `mcp` | MCP 排行 |
| `skills` | Skill 排行 |
| `cmds` | 命令成功率 |

## 分享给别人

### 方式一：分享 JSON 文件

最适合在团队里传播，也适合放进仓库统一管理。

1. 把主题文件发给对方，比如 `sakura.json`，或者 skill 目录里 `examples/themes/` 下的示例。
2. 对方任选一种方式导入：
   - 放进自己的 `~/.token-usage/themes/`，重新生成看板。
   - 运行 `node scripts/token-usage.ts --theme 文件路径 --open`。
   - 在看板里点「导入」（输入框留空时会弹出文件选择）：页面主题在「外观」面板导入，卡片主题和模板在「分享卡片」面板导入。
3. 想一次分享一整套，把多个主题放进同一个数组文件，或写成 `{"themes": [...]}`。

### 方式二：分享主题代码

适合在聊天里直接粘贴。

- **导出**：
  - 页面主题：在「外观」里点「复制主题代码」，得到一段以 `TKU-PAGE:` 开头的代码。
  - 卡片主题加展示内容：在「分享卡片」里点「复制模板代码」，得到一段以 `TKU-TPL:` 开头的代码。
- **导入**：对方把代码粘贴到对应面板的输入框，点「导入」即可。代码其实是 JSON 的 base64 编码，直接粘贴 JSON 也能识别。
- **Agent 帮用户生成代码**：先写好 JSON，再用 Node 生成：
  ```bash
  node -e "const j=require('fs').readFileSync(process.argv[1],'utf8');console.log('TKU-TPL:'+Buffer.from(JSON.stringify(JSON.parse(j))).toString('base64'))" theme.json
  ```
  页面主题把前缀换成 `TKU-PAGE:`。

## 示例主题

`examples/themes/` 目录下有几份示例，可以直接拿来用或参考：

| 文件 | 内容 |
|---|---|
| `sakura.json` | 樱花：浅粉页面主题 + 纸感衬线卡片主题 |
| `ink.json` | 水墨：宣纸底 + 墨色热力图的卡片主题 |
| `cyberpunk.json` | 赛博朋克：深紫霓虹页面主题 + 网格卡片主题 |
| `weekly-template.json` | 极简周报：基于 GitHub 浅色卡片主题的模板 |

试用方法：

```bash
node scripts/token-usage.ts --theme examples/themes/sakura.json --open
```

## 写完后自检

- [ ] 文件是合法的 JSON，每个对象都写了 `kind`。
- [ ] `id` 是英文加连字符，并且不和内置主题重名。
- [ ] 文字与背景的对比度足够；热力图的最浅一档能和空格子区分开。
- [ ] 生成看板时，终端提示「已加载 N 个自定义主题 / 模板」，没有报错。
