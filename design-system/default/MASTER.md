# Design System Master File —— 科室经营分析取数系统

**Project:** 科室经营分析取数系统（ops-report-fetch）
**Token files:** `tokens.json`（真源，W3C DTCG）/ `tokens.css`（同名同值镜像）
**Category:** 批处理 CLI + 导出包（**无图形界面**）
**Hard constraints:** `uis/UI_BASELINE.md`（冲突时以基线为准）
**Detail doc:** `docs/DESIGN.md`（令牌 → 终端 → 导出包 的落点对照）

> 本轮交付形态是**批处理守护**：一条命令跑完批次计划，产出导出包。
> 因此「界面」= 终端回显 + 底表表格。设计规则只对这两个载体生效。

---

## 1. 三条不可谈判

1. **令牌先行。** 颜色、字号、间距、圆角、阴影、动效时长一律取自 `tokens.json`。
   代码里出现裸色值、裸字号即为不合格（例外只有 `0`、`1px`、`100%`）。
   同步由 `tests/tokens.test.ts` 把关。
2. **一屏一个主角。** 终端回显里只有一个主角：**本批次的判定结果**。
   取数过程是过程行、汇总是辅行，不得与主角同权重。
3. **七态齐备。** 默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错。
   核查类产品跑一次几十秒，没有加载与空错态等于「看起来死了」。

---

## 2. 色彩

| 角色 | 令牌 | 值 |
|------|------|------|
| 主色（机构识别色，深青） | `color.primary` | `#0D6E6E` |
| 主色按下 | `color.primary-strong` | `#0A5454` |
| 主色淡底 | `color.primary-soft` | `#E4F1F0` |
| 页面背景 | `color.background` | `#F7F8F8` |
| 卡片底 | `color.surface` | `#FFFFFF` |
| 主文字 | `color.foreground` | `#1A1F24` |
| 次要文字 | `color.muted-foreground` | `#5B6670` |
| 占位文字 | `color.placeholder` | `#98A2AC` |
| 分隔线 | `color.border` | `#E3E7EA` |
| 成功 | `color.success` | `#067647` |
| 警告 | `color.warning` | `#B54708` |
| 危险 | `color.danger` | `#B42318` |
| 信息 | `color.info` | `#175CD3` |
| 焦点环 | `color.ring` | `#0D6E6E` |

- 语义四色**只表示状态**，不得挪作装饰。
- **不靠颜色单独承载含义**：终端用 `[OK]` / `[!]` / `[X]` / `[SKIP]` 四个 ASCII 标记，
  颜色只是强化（WCAG 1.4.1）。
- 禁止纯黑正文、饱和原色、渐变背景、超过 5 个语义色。

---

## 3. 字体与排版

- 中文系统栈（不联网加载）：`-apple-system, BlinkMacSystemFont, "PingFang SC",
  "HarmonyOS Sans SC", "Source Han Sans SC", "Microsoft YaHei", system-ui, sans-serif`
- 导出包字体：`Microsoft YaHei`（院内 Excel 常见字体）
- 字号阶梯（`font.size.*`）：11 / 12 / 13 / 14 / 16 / 20 / 26 / 32 px，CSS 侧写 rem
- 行高：标题 1.25，正文 1.5，表格 1.35，数字 1.1
- 字重只用 400 / 500 / 600
- **数值列一律等宽对齐**（`font-variant-numeric: tabular-nums`；xlsx 侧靠 `#,##0.00` + 右对齐）
- 时间统一 `YYYY-MM-DD HH:mm`（导出包里保留 ISO8601 原值，便于机器核对）

---

## 4. 间距 · 圆角 · 阴影

- 间距 4 基数、8 主格：`space.1`…`space.10` = 4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 px
- 圆角三级：`radius.sm` 4px / `radius.md` 6px / `radius.lg` 8px / `radius.pill` 999px
- 阴影三级：`shadow.card` / `shadow.popover` / `shadow.modal`；
  分层优先用 hairline（`color.border`）而不是大色块与重阴影

---

## 5. 终端回显规范

- 一行一件事：取数项一行、判定分布一行、导出包一行；细节折行缩进两格。
- 状态行格式固定：`[标记] 文本`（标记取自 `STATUS_MARKERS`，文本不着色）。
- 失败行必须带**稳定错误码 + 行列坐标**，让人能直接回到原始报表定位。
- 金额、坐标、时刻等数字用等宽对齐，列宽按内容最长值推。
- 上色受 `NO_COLOR` / `FORCE_COLOR` / TTY 控制；管道与 CI 里输出纯文本。

---

## 6. 导出包表格规范

- 表头：主色底 + 反白字 + 居中 + 行高 24（`export.row-height.header`）。
- 冻结首行 + 表头自动筛选（`export.layout.freeze-header` / `auto-filter`）。
- 数值列：`#,##0.00` + 右对齐；`script_version` 等计数同样右对齐。
- 偶数行斑马纹（`export.layout.zebra`），行分隔用 hairline。
- 表结构（`BOTTOM_COLUMNS`）属于业务定义，与主题分离；改列要同步 README 与下游复核习惯。

---

## 7. 动效

| 令牌 | 值 | 用处 |
|------|------|------|
| `--motion-dur-1` | 120ms | 状态标记出现、按下位移 |
| `--motion-dur-2` | 180ms | 悬停、提示展开 |
| `--motion-dur-3` | 240ms | 面板 / 抽屉 / 弹窗 |
| `--motion-dur-4` | 320ms | 路由切换、视图过渡 |

- 终端与 xlsx 本轮**不做动画**，动效令牌为将来本机面板保留。
- 降级：`@media (prefers-reduced-motion: reduce)` 四档归零；终端等价做法是 `NO_COLOR=1`
  与收敛重复输出。

---

## 8. 图标

- **禁止 emoji 当图标**：院内机器字体与编码不可控，emoji 会变豆腐块。
- 终端用 ASCII 标记（`[OK]` / `[!]` / `[X]` / `[SKIP]`）。
- 若将来加本机面板，用 Lucide / Phosphor 的 SVG，并与 `font.size.*` 同尺度（14/16/20）。

---

## 9. 验收

```bash
python3 cf_ui_ref.py --audit ops-report-fetch/   # UI 体检：裸色值 / emoji / 焦点态 / 降级 / 令牌
npm test                                          # 令牌同步 + 主题落地回归
```

- [x] 令牌文件存在（`tokens.json` / `tokens.css`）
- [x] 源码中裸色值 0 处（`src/`、`scripts/` 全部走令牌）
- [x] 没有 emoji 充当图标
- [x] 焦点态可见（`:focus-visible` 环 + `outline-offset`）
- [x] 有 `prefers-reduced-motion` 降级块
- [x] 数值列 tabular-nums / 右对齐
- [ ] 真实运行截图齐备 —— 由收尾的截图任务采集（`docs/screenshots/`）
- [ ] README「概念 / 实测对照」引用真实截图 —— 同上
