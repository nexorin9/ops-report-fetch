# 设计说明（ops-report-fetch）

> 本文件是**开发文档**：记录「令牌 → 终端回显 → 导出包」的对应关系与换色纪律。
> 面向用户的产品说明在 `README.md`。

本产品**无图形界面**：交付形态是批处理 CLI + 导出包（xlsx / csv / json）。
所以视觉工作落在两处：**终端回显**（运营部看跑批过程）与**导出包表格**（财务科逐格复核）。
两个载体共用同一批语义令牌 —— 同一个「成功」在终端是绿标记，在底表表头是同一个色。
换色只改 `design-system/default/tokens.json` 一处，两边同时生效。

---

## 1. 令牌真源

| 文件 | 角色 | 谁读它 |
|------|------|--------|
| `design-system/default/tokens.json` | **真源**（机器可读） | `src/core/tokens.ts` |
| `design-system/default/tokens.css` | 同名同值的 CSS 镜像 | 将来若加本机面板；本轮由同步用例看守 |
| `design-system/default/MASTER.md` | 设计系统主文件（规则与取舍） | 人读 |

同步由 `tests/tokens.test.ts` 守住：CSS 里的每个变量都要在 JSON 里找到同名同值的叶子，
JSON 里的每个叶子都要在 CSS 里有对应项 —— 少一个、多一个、值不等，测试直接红。

**代码里不写死任何色值**（`src/`、`scripts/` 下 0 处裸色值，同样由测试扫描）。
色值只允许出现在令牌文件里。

### 1.1 配色基线

按 `uis/UI_BASELINE.md` §4：医院浅底 + **一个**机构识别主色 + 语义四色。

| 角色 | 令牌键 | 值 | 说明 |
|------|--------|------|------|
| 主色 | `color.primary` | `#0D6E6E` | 深青；只用于主按钮、选中态、关键数据 |
| 主色按下 | `color.primary-strong` | `#0A5454` | hover / active |
| 主色淡底 | `color.primary-soft` | `#E4F1F0` | 选中行、强调区块 |
| 页面背景 | `color.background` | `#F7F8F8` | 比纯白柔和，长时间看不刺眼 |
| 卡片底 | `color.surface` | `#FFFFFF` | 靠 hairline 与轻阴影分层 |
| 主文字 | `color.foreground` | `#1A1F24` | 不用纯黑 |
| 次要文字 | `color.muted-foreground` | `#5B6670` | 说明、时间、来源 |
| 占位文字 | `color.placeholder` | `#98A2AC` | 仅 placeholder 与禁用态 |
| 分隔线 | `color.border` | `#E3E7EA` | 1px hairline |

语义四色**只表示状态，不得挪作装饰**；含义同时由文字承载，不靠颜色单独表意
（WCAG 1.4.1）：终端用 `[OK]` / `[!]` / `[X]` / `[SKIP]` 四个 ASCII 标记，
颜色只是强化 —— 终端不上色（管道、CI、日志）时同样可读。

---

## 2. 终端令牌 → 回显落点

| 令牌键 | 值 | 终端落点 | 状态标记 |
|--------|------|----------|----------|
| `color.success` | `#067647` | 通过的取数项、已完成的步骤 | `[OK]` |
| `color.warning` | `#B54708` | 待人工确认、口径存疑 | `[!]` |
| `color.danger` | `#B42318` | 失败、被拒的格子（带错误码与行列坐标） | `[X]` |
| `color.muted-foreground` | `#5B6670` | 跳过项、辅助说明 | `[SKIP]` |
| `color.info` | `#175CD3` | 说明性提示（当前未用于状态行，留给后续口径清单） | — |
| `color.foreground` | `#1A1F24` | 正文 | — |

**上色开关**：`NO_COLOR` 存在 → 不上色；`FORCE_COLOR=1` → 强制上色；
否则按 `stdout.isTTY` 判断。管道重定向与 CI 里一律输出纯文本，回显可被 grep 与 diff。

**标记与含义的对应表由令牌表生成**（`src/cli/tokens.ts` 的 `formatTokenHelp()`），
不手写一份会漂移的说明 —— 改令牌，图例自动跟着变。
这一做法改写自参考实现的能力自描述输出面：帮助文本从真源推导，
而不是手写一份与真源各说各话的说明。

---

## 3. xlsx 令牌 → 导出包落点

| 令牌键 | 值 | 导出包落点 |
|--------|------|------------|
| `color.primary` | `#0D6E6E` | 底表表头填充（ARGB `FF0D6E6E`） |
| `color.on-primary` | `#FFFFFF` | 底表表头字色 |
| `color.foreground` | `#1A1F24` | 底表正文字色 |
| `color.border` | `#E3E7EA` | 表头下边框与逐行 hairline 分隔线 |
| `color.muted` | `#EFF2F3` | 偶数行斑马纹底色 |
| `export.number-format.amount` | `#,##0.00` | 金额列数字格式（右对齐、等宽数字） |
| `export.font.name` | `Microsoft YaHei` | 导出包字体（院内 Excel 常见字体） |
| `export.font.size-header` | `11` | 表头字号 |
| `export.font.size-body` | `10` | 正文字号 |
| `export.row-height.header` | `24` | 表头行高 |
| `export.row-height.body` | `18` | 正文行高 |
| `export.layout.freeze-header` | `true` | 冻结首行 |
| `export.layout.auto-filter` | `true` | 表头自动筛选 |
| `export.layout.zebra` | `true` | 偶数行斑马纹 |

> 字号与行高在令牌里保持**无单位数值**：ExcelJS 的 `font.size` / `row.height` 取数字，
> 写成 `11px` 会被当成字符串。令牌同步用例会把 CSS 里的 `rem` 折算成 px 再比。

**底表列结构**（`src/export/xlsx-theme.ts` 的 `BOTTOM_COLUMNS`）属于业务表结构，
与主题分开：期间 / 系统 / 报表 / 科室编码 / 科室名称 / 指标 / 金额 / 单位 /
来源系统 / 报表名称 / 筛选条件 / 行坐标 / 列坐标 / 抓取时刻 / 脚本 / 脚本版本。

---

## 4. 两个载体的一一对应

| 语义 | 终端（`src/cli/tokens.ts`） | 导出包（`src/export/xlsx-theme.ts`） | 令牌键 |
|------|---------------------------|------------------------------------|--------|
| 通过 | `[OK]` + `color.success` | 正面：表头主色底 | `color.primary` / `color.success` |
| 需确认 | `[!]` + `color.warning` | 异常清单单列（任务 23 起） | `color.warning` |
| 失败 | `[X]` + `color.danger` | 异常清单单列（任务 23 起） | `color.danger` |
| 跳过 | `[SKIP]` + `color.muted-foreground` | 该格不进底表，只在来源戳留痕 | `color.muted-foreground` |
| 强调 | 主色 `color.primary` | 表头填充 | `color.primary` |

---

## 5. 字号 · 间距 · 圆角 · 阴影

| 组 | 令牌 | 值 |
|----|------|------|
| 字号阶梯 | `font.size.2xs / xs / sm / base / lg / xl / 2xl / 3xl` | 11 / 12 / 13 / 14 / 16 / 20 / 26 / 32 px |
| 行高 | `font.line-height.tight / normal / table / figure` | 1.25 / 1.5 / 1.35 / 1.1 |
| 字重 | `font.weight.regular / medium / semibold` | 400 / 500 / 600（700 以上中文会糊） |
| 间距 | `space.1 … space.10` | 4 / 8 / 12 / 16 / 20 / 24 / 32 / 40 px（4 基数，8 主格） |
| 圆角 | `radius.sm / md / lg / pill` | 4 / 6 / 8 / 999 px |
| 阴影 | `shadow.card / popover / modal` | 三级，hairline 优先于重阴影 |

导出包与终端用不到字号阶梯（xlsx 用 `export.font.size-*`；终端按等宽对齐输出），
但阶梯在 CSS 镜像里保留完整，将来若加本机面板可直接用。

---

## 6. 动效四档与降级

| 令牌 | 值 | 用在哪三处 |
|------|------|------------|
| `--motion-dur-1` | 120ms | 状态标记出现、按钮按下位移 |
| `--motion-dur-2` | 180ms | 行悬停、提示展开 |
| `--motion-dur-3` | 240ms | 面板 / 抽屉 / 弹窗进出 |
| `--motion-dur-4` | 320ms | 路由切换、视图过渡 |

超过三处就是装饰 —— 本轮终端与 xlsx **都不做动画**（终端是逐行打印，xlsx 是静态表格），
因此动效令牌只作为基线保留，供后续本机面板使用。

**降级**：`tokens.css` 里带 `@media (prefers-reduced-motion: reduce)`，把四档时长归零、
只保留透明度变化。

**终端侧的等价做法**：终端没有动画，但有「同一条命令跑两遍输出不一样」的降级问题。
本产品的等价降级是**关掉颜色**（`NO_COLOR=1`）与**收敛重复输出**：
状态行只打一次，重复信息折进汇总行。回显的可读性不依赖动效，也不依赖颜色。

---

## 7. 七态在两个载体的表达

七态 = **7 个槽位 × 8 个变体**：槽位 7「空与错」有空态与错态两个变体，
两者颜色不同（灰 vs 危险色），不能合并成一个。皮肤表的真源是
`src/core/state-skin.ts`，终端与导出包都从这一张表取。

| 槽位 | 态 | 终端 | 导出包 xlsx |
|------|----|------|------------|
| 1 | 默认 | 无标记，正文承载语义 | 填充 `color.surface` + 正文字色 |
| 2 | 悬停 | 不适用（终端无指针） | 填充 `color.primary-soft` |
| 3 | 按下 | 不适用（终端无指针） | 填充 `color.primary-strong` + 反白字加粗 |
| 4 | 焦点可见 | 不适用（终端无键盘焦点） | 焦点环色字 `color.ring` + 加粗 |
| 5 | 禁用 | `[SKIP]` + 灰字 | 填充 `color.muted` + 灰字倾斜 |
| 6 | 加载 | `[...]` 进度行 | 填充 `color.primary-soft` + 信息色斜体 |
| 7 | 空态 | `[SKIP]` + 一句说明 + 一个下一步动作 | 填充 `color.surface` + 灰字倾斜 |
| 7 | 错态 | `[X]` + 稳定错误码 + 定位点 | 填充 `color.surface` + 危险色加粗 |

> 悬停 / 按下 / 焦点可见三态在终端**明确不适用**（终端没有指针，也没有键盘焦点）。
> 写出来是为了说清它们落在哪个载体上，不是漏做。

---

## 8. 骨架版式

### 8.1 终端回显布局

一屏一个主角，四段式：

```
批次 2026-10 · 计划 inbox/2026-10/plan.json · 口径基线 15 条   ← 标题行（主角）
  取数阶段 -------------------------------------                ← 章节行
[OK] his-ops / dept-income · 表格「科室收入表」· 表头第 3 行     ← 阶段进度行
     取数 83 格 · 拒 3 格 · 跳过 2 行（合计行 1 / 空行 1）
                                                             ← 结果表格
判定分布  同口径 73 · 不同口径 5 · 应拒 3 · 不可判定 5           ← 运行摘要行
```

- **章节行用 ASCII 破折号**（`-----`），不用 `┌─┬─┐`：院内机器多是 Windows 控制台，
  制表符与方框字在 GBK 终端下会错位。
- **表格按显示宽度对齐**：中文与全角按 2 格算（`src/cli/layout.ts` 的 `displayWidth`），
  按字符数对齐必然歪。
- **进度行策略**：超过 2 秒才打一行，超过 10 秒才分步（`src/cli/progress.ts`）。
  阈值可配、时钟可注入，所以这条策略能用假时钟直接断言，不必真的等 10 秒。
- **状态标记只有四个**：`[OK]` / `[!]` / `[X]` / `[SKIP]`，全部 ASCII，不拿 emoji 当图标。

### 8.2 空态与错态

| 场景 | 回显长什么样 | 落点 |
|------|--------------|------|
| 空批次 | `[SKIP] 本期没有可取的数：…` + 一行「下一步：…」 | 空态必须给下一步动作，不给空白页 |
| 字段缺失 | `[X] ERR_PLAN_ITEM_MISSING_FIELD · …` + 计划项 / 字段 / 行列定位 | 稳定错误码 + 定位点，命令以非零退出码收尾 |

错态的定位点分两路：**计划级**给「第几项 · 哪个字段 · 计划文件」，
**格级**给「行 R17 · 列 C3」—— 后者是版式样例，取自 `tests/fixtures/skeleton/error-cell.json`，
回显里注明它不是真实取数结果。

### 8.3 导出包表头骨架

`src/export/skeleton.ts` 搭的是一个**空表壳**：

- 每个来源系统一张 sheet，表头 16 列与真实底表同构；
- 冻结首行（`ySplit=1`）+ 表头自动筛选（`A1:P1`）+ 金额列 `#,##0.00` 右对齐；
- 表头主色底 + 反白字，正文偶数行斑马纹；
- 另有一张「七态样例」sheet，把七态皮肤表落成看得见的单元格（每个状态一行）。

> 骨架只落 `tests/snapshots/<case>/`，**不写 `out/<期间>/`** —— 骨架不是一期的经营分析底表。
> 骨架命令：`npm run skeleton -- --case empty`（空态）/ `--case error`（错态），
> 两条命令都**不接任何取数**，用的都是 `tests/fixtures/skeleton/` 里的夹具。

### 8.4 样式落地的顺序坑

列级样式会落到该列的每一个格子上，所以顺序必须是**先铺列样式、后铺表头样式**：
反过来的话，表头的反白字会被列的正文字色盖掉，深青底上就成了一片看不清的深色字。

这个坑是骨架回归**读回 xlsx** 时抓出来的 —— 只看内存里的行级字体是对的，
落盘再读回来才是错的。所以视觉断言必须读文件，不能只断言内存对象。

---

## 9. 换色怎么做

1. 只改 `design-system/default/tokens.json` 的 `color.*`；
2. 同步改 `design-system/default/tokens.css` 的同名变量（**同名同值**）；
3. 跑 `npm test` —— 同步用例会核对两边一致，并扫描 `src/`、`scripts/` 有没有漏进来的裸色值；
4. 跑 `npm run opsfetch -- run --batch 2026-10 --only his-ops` 看一眼终端回显与底表表头。

---

## 10. 体检

```bash
# UI 体检（裸色值 / emoji 图标 / 焦点态 / 降级 / 令牌缺失）
python3 cf_ui_ref.py --audit ops-report-fetch/

# 令牌同步与主题落地的回归
npm test

# 骨架回显（空态 / 错态 / 进度行策略）
npm run skeleton -- --case empty
npm run skeleton -- --case error
```

参考：`uis/UI_BASELINE.md`（硬约束）、`uis/INDEX.md`（按场景取用）。

---

## 11. 七态覆盖自检记录（任务 46）

自检命令与结果（全部实跑，记录于本文件）：

| 检查项 | 命令 / 依据 | 结果 |
|---|---|---|
| 七态槽位与变体 | `tests/summary.test.ts` 读 `STATE_SKINS` | 7 槽位 · 8 变体；槽位 7 有空 / 错两变体 |
| 五种可读状态 | `src/cli/summary.ts` 的 `STATUS_LABELS` + `renderStatusLegend()` | 通过 / 待确认 / 失败 / 跳过 / 未取到各有输出路径 |
| 加载态 | `renderLoadingLine()` | 「进行中：正在取 …」 |
| 完成态 | `renderDoneLine()` | 「完成：… · N 行 · 用时 X 秒」 |
| 空态（本期无数据） | `renderEmptyRun("empty-report")` | 含 `ERR_EMPTY_REPORT` + 下一步动作 |
| 空态（未取到，异常） | `renderEmptyRun("not-fetched")` | 含稳定错误码 + 系统 / 报表 / 筛选定位 + 下一步动作 |
| 错态 | `renderFailure()` | 稳定错误码 + 定位点 + 下一步动作 |
| 状态不靠颜色 | `renderRunSummary()` 输出 | 每行状态都有文字标签，`NO_COLOR=1` 下同样可读 |
| 错误码三处一致 | `tests/summary.test.ts` 断言 | 回显 / 异常清单 / 留痕用同一 `describeError()` 取码 |
| 终端不适用三态 | `src/core/state-skin.ts` 的 `terminalNote` | 悬停 / 按下 / 焦点可见显式标「终端无指针 / 无键盘焦点，由导出包承载」 |

**五态替代说明**：本产品是 CLI，无指针、无键盘焦点、无悬停。按任务 46 约定，
以「可选 / 不可选 / 进行中 / 已完成 / 待确认」五种可读状态替代，
落点分别是 `STATUS_LABELS` 的跳过 / 失败 / 加载 / 通过 / 待确认。
状态均由文字承载，颜色只作强化（WCAG 1.4.1）。

