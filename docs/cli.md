# opsfetch 命令行参考

本文描述 `opsfetch` 的全部子命令、参数、退出码与环境变量。内容以 `src/cli/commands.ts` 中的 `COMMANDS` 为唯一真源，帮助文本也由该表生成，新增或改动子命令时应先改该表再同步本文。真实终端回显见 `docs/examples.md`。

## 总览

用法：`opsfetch <子命令> [参数]`

| 子命令 | 用途摘要 |
| --- | --- |
| `run` | 一条命令跑完取数矩阵并落导出包 |
| `scripts` | 列出各系统清单版本、报表数、工具版本与最后成功抓取时刻 |
| `check` | 失效探测：谁 / 哪张表 / 哪个定位点 / 上次成功时刻 |
| `verify` | 齐备度校验 + 勾稽预检 + 漂移预检 |
| `explain` | 口径自描述：脚本签名表 + 《口径清单.md》 |
| `confirm` | 人工确认：列出待确认项，逐条确认 / 拒绝或批量导入 |
| `help` | 从命令表生成用法说明 |

参数写法遵循 `src/cli/args.ts`：键值型写成双横线加键名再加值，也支持双横线加键名、等号、值；开关型只写双横线加开关名。三种写法都识别。可重复参数以多次出现收集，当前可重复的是 `--only`。`--root` 默认当前目录，`--out` 默认 `out`。

无子命令或显式 `help` 时打印总览。`opsfetch help <子命令>` 用于查看单个子命令的用法；当前主入口对首个位置参数的处理与帮助目标并不完全打通，`opsfetch help run` 回显的是总览，参数口径以本文及 `COMMANDS` 为准。

退出码总约定：`run` 为 `0` 全成功、`2` 部分失败、`3` 全失败、`1` 参数或计划错误；`check` 与 `verify` 用 `2` 表示存在不通过项；其余子命令用 `1` 表示错误。单格失败不中断同批，失败格进异常清单，批次按状态机推进到 `partial` 并带续跑点。

## 子命令

### run

用途：读批次计划，按清单串行取数，完成口径判定、勾稽、来源戳、齐备度与留痕，最后原子落导出包并打印运行摘要。

用法：`opsfetch run --batch <期间> [--only <系统id>] [--report <报表id>] [--only ...] [--dry-run]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--batch` | string | 是 | 无 | 本期批次，格式 YYYY-MM |
| `--only` | repeat | 否 | 无 | 只跑指定来源系统，可重复 |
| `--report` | string | 否 | 无 | 只跑指定报表 |
| `--period` | string | 否 | 无 | 覆盖期间，缺省取 batch |
| `--plan` | string | 否 | 无 | 批次计划路径，默认 inbox/<期间>/plan.json |
| `--out` | string | 否 | out | 导出包根目录 |
| `--root` | string | 否 | (当前目录) | 工作根目录 |
| `--dry-run` | flag | 否 | 无 | 只跑探测不落盘不写状态库 |

退出码：`0` 全成功 / `2` 部分失败 / `3` 全失败 / `1` 参数或计划错误。

常见错误码：`ERR_PLAN_INVALID`、`ERR_PLAN_ITEM_MISSING_FIELD`、`ERR_EMPTY_REPORT`、`ERR_HTTP_TIMEOUT`。

示例：

```bash
opsfetch run --batch 2026-10
opsfetch run --batch 2026-10 --only his-ops
opsfetch run --batch 2026-10 --report dept-income --dry-run
opsfetch run --batch 2026-10 --plan /tmp/plan.json --root /tmp/work --out /tmp/out
```

说明：`--batch` 为空返回 `1`；计划文件缺失、非法 JSON、字段缺失或过滤后没有可跑项返回 `1`；取数阶段单格失败继续跑，最终按全成功、部分失败、全失败分别返回 `0`、`2`、`3`。`--dry-run` 只列将跑的格，不取数、不落盘、不写状态库，返回 `0`。

### scripts

用途：列出各系统清单版本、报表数、工具版本与最后成功抓取时刻。

用法：`opsfetch scripts [--system <系统id>]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--system` | string | 否 | 无 | 只列指定系统 |
| `--root` | string | 否 | (当前目录) | 工作根目录 |

退出码：`0` 成功 / `1` 错误。

常见错误码：`ERR_MANIFEST_MISSING_FIELD`、`ERR_MANIFEST_INVALID`。

示例：

```bash
opsfetch scripts
opsfetch scripts --system his-ops
```

### check

用途：失效探测，回答谁、哪张表、哪个定位点、上次成功时刻。探测以只读方式进行，不落产物。

用法：`opsfetch check [--system <系统id>]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--system` | string | 否 | 无 | 只探测指定系统 |
| `--root` | string | 否 | (当前目录) | 工作根目录 |

退出码：`0` 全部有效 / `2` 部分失效 / `1` 错误。

常见错误码：`ERR_REPORT_RENAMED`、`ERR_COLUMN_MISSING`、`ERR_REPORT_GONE`、`ERR_VIEW_COLUMN_RENAMED`。

示例：

```bash
opsfetch check
opsfetch check --system his-ops
```

### verify

用途：齐备度校验、勾稽预检与漂移预检。清单校验不通过时逐条打印错误码与路径。

用法：`opsfetch verify [--batch <期间>] [--drift]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--batch` | string | 否 | 无 | 要校验的批次 |
| `--drift` | flag | 否 | 无 | 输出漂移预检结果 |
| `--root` | string | 否 | (当前目录) | 工作根目录 |

退出码：`0` 通过 / `2` 有不通过项 / `1` 错误。

常见错误码：`ERR_PROVENANCE_INCOMPLETE`、`ERR_UNMAPPED_CLASS`。

示例：

```bash
opsfetch verify
opsfetch verify --batch 2026-10 --drift
```

### explain

用途：口径自描述，输出脚本签名表与《口径清单.md》。命令表的用法也允许从 `scripts` 带解释开关进入，两种形式都指向同一份自描述。

用法：`opsfetch scripts --explain  或  opsfetch explain [--system <系统id>]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--system` | string | 否 | 无 | 只解释指定系统 |
| `--root` | string | 否 | (当前目录) | 工作根目录 |

退出码：`0` 成功 / `1` 错误。

常见错误码：`ERR_MANIFEST_MISSING_FIELD`。

示例：

```bash
opsfetch explain
opsfetch explain --system his-ops
```

### confirm

用途：人工确认，列出待确认项，逐条确认、拒绝或批量导入线下确认结果。拒绝必须给出理由。

用法：`opsfetch confirm [--from-csv <路径>] [--id <条目id>] [--decision same|different|reject] [--opinion <意见>]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `--from-csv` | string | 否 | 无 | 从 CSV 批量导入线下确认结果 |
| `--id` | string | 否 | 无 | 要确认的条目 id |
| `--decision` | string | 否 | 无 | 确认结论：same / different / reject |
| `--opinion` | string | 否 | 无 | 确认意见（拒绝必填理由） |
| `--root` | string | 否 | (当前目录) | 工作根目录 |

退出码：`0` 成功 / `1` 错误。

常见错误码：`ERR_CONFIRM_REQUIRED`。

示例：

```bash
opsfetch confirm
opsfetch confirm --from-csv pending.csv
opsfetch confirm --id p-001 --decision same --opinion 经管办复核通过
opsfetch confirm --id p-002 --decision reject --opinion 口径修饰语未获确认
```

说明：待确认队列在进程内维护。单独执行 `confirm` 时新建队列，队列为空则回显跳过；批量导入用于把线下确认结果带回队列。

### help

用途：从命令表生成用法说明。

用法：`opsfetch help [子命令]`

| 参数名 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| 子命令 | string | 否 | 无 | 要看的具体子命令，位置参数 |

退出码：`0` 成功。

常见错误码：无。

示例：

```bash
opsfetch help
opsfetch help run
```

## 环境变量

凭据由信息科按院内密钥管理流程下发到进程环境，不写入代码、不入库、不进日志。下表按约定列 12 项。

| 变量名 | 用途 | 是否必填 |
| --- | --- | --- |
| `$REPORT_BASE_URL` | 院内运营报表查询服务根地址，供 http-report 形态读取 | 使用 http-report 形态时必填 |
| `$REPORT_SYS_USER` | 报表查询服务账号，Basic 认证用户名，供 http-report 形态读取 | 使用 http-report 形态时必填 |
| `$REPORT_SYS_PASSWORD` | 报表查询服务口令，Basic 认证密码，供 http-report 形态读取 | 使用 http-report 形态时必填 |
| `$HIS_DB_DSN` | Oracle 只读连接串，供 sql-view 形态读取 | 使用 sql-view 形态时必填 |
| `$HIS_DB_USER` | 只读账号，不得具备写入权限，供 sql-view 形态读取 | 使用 sql-view 形态时必填 |
| `$HIS_DB_PASSWORD` | 只读账号口令，供 sql-view 形态读取 | 使用 sql-view 形态时必填 |
| `$BROWSER_CDP_ENDPOINT` | Chrome DevTools Protocol 的 WebSocket 端点，供 cdp-snapshot 形态读取 | 否，仅 cdp-snapshot 形态需要 |
| `$OPS_LEDGER_TOKEN` | 台账登记接口的 Bearer 令牌，仅登记台账时读取 | 登记台账时必填 |
| `$MODEL_BASE_URL` | 模型接口根地址，OpenAI-compatible 协议 | 否，启用模型语义判定时必填 |
| `$MODEL_API_KEY` | 模型接口密钥 | 否，启用模型语义判定时必填 |
| `$MODEL_NAME` | 模型名称 | 否，启用模型语义判定时必填 |
| `$MODEL_TIMEOUT_MS` | 模型调用超时毫秒数，缺省使用保守值 20000 | 否 |

模型配置缺失或非法时只列键名，不回显值；模型不可达时主路径仍出规则候选，批次标为 partial 并带降级标记，台账不自动推进。缺少某一取数形态所需变量时，该取数项记失败格并进异常清单，同批其余项继续。

## 回显约定

状态由文字承载，颜色只作强化。状态标签为通过、待确认、失败、跳过，对应 ASCII 标记 `[OK]`、`[!]`、`[X]`、`[SKIP]`，不使用 emoji。管道、日志与设置 `NO_COLOR` 的终端一律不上色，回显文本可被 grep 与 diff 直接读取。

Node 22 会在 stderr 打印 SQLite 实验特性提示，该提示与本产品的退出码无关。
