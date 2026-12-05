# 科室经营分析取数系统（ops-report-fetch）开发技术底稿

> 本文是交接用的开发技术底稿，面向接手改代码的工程师。内容只写可据以核对与实现的约定：数据流、模块职责、状态机、幂等、审计链、失败语义、人工责任边界与模型降级路径。
> 产品用法见 README.md；规则与金标准依据见上层 spec.md。本文不复述需求故事，也不引用任何外部实现细节。

---

## 1. 总体架构与数据流

### 1.1 ASCII 数据流图

```
inbox/<period>/plan.json          批次计划：谁、哪张报表、哪种取数形态、什么筛选条件
        |
        v  src/core/plan.ts  校验字段与 adapter 白名单
+------------------------------------------------------------------+
| 取数适配层  src/runtime/dispatch.ts -> src/adapters/*              |
|   S1 http-report   S2 sql-view   S3 xlsx-drop   S4 cdp-snapshot    |
|   四条读形态统一产出 NormalizedRow                                 |
+------------------------------------------------------------------+
        |  NormalizedRow{period, system_id, report_id, dept_code,
        |      metric, value, unit, filter,
        |      provenance{adapter, source_system, report_name,
        |          filter_desc, row_ref, col_ref, fetched_at,
        |          script_id, script_version}}
        v
+------------------------------------------------------------------+
| 归并判定  src/mapping/*                                            |
|   normalize -> candidates -> decide -> ai-judge（可选）             |
|   -> pending 待确认 -> reconcile 勾稽 -> drift 漂移                 |
|   四值互斥：same / different / reject / undecidable                 |
+------------------------------------------------------------------+
        |  CellJudgment{row, result}
        v
+------------------------------------------------------------------+
| 审计门禁  src/provenance/*                                         |
|   stamp 盖章 -> trace 留痕 -> verify 齐备度门禁（R4 / R5）          |
|   留痕行数 = 底表行数；患者可识别字段按字段名扫描                   |
+------------------------------------------------------------------+
        |
        v
+------------------------------------------------------------------+
| 导出包  src/export/*  原子落盘：临时目录 -> 改名                    |
|   底表.xlsx · 口径来源表.csv · 取数留痕.json · 异常清单.csv          |
+------------------------------------------------------------------+
        |
        |  三处人工确认（见第 6 章）；批次 done 前齐备度确认
        v
+------------------------------------------------------------------+
| 台账登记  src/export/ledger.ts                                     |
|   POST /api/v1/ops-collections   Bearer + Idempotency-Key           |
|   唯一真实写路径；同键重投见 src/batch/idempotency.ts               |
+------------------------------------------------------------------+
```

读形态只有四种，写路径只有一条。任何新增取数形态都必须在 src/runtime/dispatch.ts 增加分支并产出同一种 NormalizedRow，不得让 src/cli/ 感知形态差异。

### 1.2 模块职责表

| 层 | 模块路径 | 职责 |
|---|---|---|
| 核心 | src/core/types.ts | 共享类型：NormalizedRow、Provenance、BatchState、Verdict、BatchPlan、CellJudgment、RejectedCell |
| 核心 | src/core/errors.ts | 稳定错误码全表与 OpsError；调用方一律按 code 分支，文案只给人看 |
| 核心 | src/core/plan.ts | 批次计划读取、必填字段校验与 adapter 白名单校验 |
| 核心 | src/core/http-client.ts | 出站 HTTP 统一客户端，默认 20 秒超时，非 2xx 显式抛错，抹除 URL 凭据 |
| 核心 | src/core/ports.ts | 跨模块端口接口，承载 ModelGatewayPort 与 AliasStorePort，避免实现耦合 |
| 核心 | src/core/state-skin.ts | 七态皮肤表，终端回显与导出包共用同一套状态外观 |
| 核心 | src/core/tokens.ts | 设计令牌唯一装载入口，机器可读文件是真源 |
| 取数 | src/adapters/http-report.ts | S1 报表查询接口，Basic 认证、按 total 分页取全、金额解析 |
| 取数 | src/adapters/sql-view.ts | S2 只读视图，仅参数化 SELECT，字段改名、权限、编码与超时均显式报错 |
| 取数 | src/adapters/xlsx-drop.ts | S3 文件投递，双表头、合并单元格、编码归一、合计行剔除与单元格坐标 |
| 取数 | src/adapters/cdp-snapshot.ts | S4 页面快照（可选），DOM 改版报失效定位点，零匹配不静默取空 |
| 取数 | src/adapters/conformance.ts | 三形态一致性比对，剔除运行期字段后逐字段相等 |
| 判定 | src/mapping/normalize.ts | 列名归一律等，拆主干、修饰语与单位 |
| 判定 | src/mapping/aliases.ts | 经管办已确认的口径基线，逐条带依据 |
| 判定 | src/mapping/candidates.ts | 归并候选对生成；修饰语冲突不出归并候选 |
| 判定 | src/mapping/decide.ts | 四值互斥判定内核，纯规则路径，不依赖模型 |
| 判定 | src/mapping/ai-judge.ts | 唯一模型调用点，仅对 undecidable 生效，输出只进待确认队列 |
| 判定 | src/mapping/pending.ts | 待确认队列，口径归并第一处人工确认点 |
| 判定 | src/mapping/reconcile.ts | 14 类费用落位与金额合计恒等式勾稽 |
| 判定 | src/mapping/drift.ts | 口径漂移四类检测，口径变更时跳过数值跳变告警 |
| 判定 | src/mapping/drift-report.ts | 给经管办与财务科看的漂移业务报告渲染 |
| 来源 | src/provenance/stamp.ts | 来源戳生成、内容哈希、批次时刻冻结与坐标降级盖章 |
| 来源 | src/provenance/trace.ts | 取数留痕构建，按底表顺序逐行写行序号、来源戳与内容哈希 |
| 来源 | src/provenance/verify.ts | R4 / R5 齐备度门禁、留痕行数核对与患者可识别字段扫描 |
| 批次 | src/batch/state-machine.ts | TRANSITIONS、ResumePoint、assertTransition 与 applyTransition 留痕 |
| 批次 | src/batch/store.ts | 状态库，持久化批次、格级进度、续跑点、确认与台账登记，写操作走 FIFO 队列 |
| 批次 | src/batch/idempotency.ts | 幂等键计算与 registerOnce 同键重投 |
| 批次 | src/batch/resume.ts | 续跑点规划，哈希一致跳过，续跑不改变批次、期间与口径版本 |
| 批次 | src/batch/atomic.ts | 原子落盘与同批次串行门，只有 done 才发布到 out/ |
| 口径 | src/glossary/manifest.ts | 口径清单 schema、严格读校验、原子写与版本单调性 |
| 口径 | src/glossary/validate.ts | 清单治理校验：凭据、残留定位点、adapter 白名单、重复报表与脚本签名 |
| 口径 | src/glossary/check.ts | 失效探测，只读取数；探测失败时保留上次成功时刻 |
| 口径 | src/glossary/explain.ts | 从清单生成《口径清单.md》与脚本签名速查表 |
| 主数据 | src/master-data/dept-map.ts | 科室主数据绑定，dept_code 是唯一连接键，歧义报 ERR_AMBIGUOUS_DEPT |
| 模型 | src/gateway/model-gateway.ts | 业务层唯一模型接入面，OpenAI-compatible 协议，结构化输出严格校验 |
| 模型 | src/gateway/errors.ts | 模型失败分类映射：超时、HTTP、限流、解析、schema、不可达 |
| 模型 | src/gateway/degrade.ts | 模型降级路径：批次 partial 带 degraded，解释草稿留空，台账不自动推进 |
| 导出 | src/export/workbook.ts | 导出包生成与原子落盘：底表、口径来源表、取数留痕与异常清单 |
| 导出 | src/export/ledger.ts | 台账写回唯一路径：确认闸门、Bearer、Idempotency-Key 与重试策略 |
| 导出 | src/export/skeleton.ts | 导出包表头骨架预览，不接业务数据 |
| 导出 | src/export/xlsx-theme.ts | 底表主题与业务表结构，与终端回显共用同一批令牌 |
| 运行 | src/runtime/dispatch.ts | 取数形态分发，CLI 只拿到统一形状的结果 |
| CLI | src/cli/main.ts | CLI 入口与 run 主流程编排，退出码 0、2、3 对应全成功、部分失败、全失败 |
| CLI | src/cli/commands.ts | COMMANDS 命令表，帮助、参数校验与退出码约定的唯一真源 |
| CLI | src/cli/args.ts | 参数解析，支持 --key value、--key=value、--flag 与可重复开关 |
| CLI | src/cli/layout.ts | 终端回显版式原语，ASCII 边框与中文两格宽 |
| CLI | src/cli/progress.ts | 阶段进度行，超过 2 秒补耗时、超过 10 秒分步 |
| CLI | src/cli/skeleton.ts | 骨架预览命令，不接取数、不写正式产物 |
| CLI | src/cli/summary.ts | 运行摘要与空态、错态回显，状态用文字标签承载 |
| CLI | src/cli/tokens.ts | 终端语义色与状态标记，颜色只取自令牌 |

CLI 子命令共六个，定义在 src/cli/commands.ts 的 COMMANDS 中：run、scripts、check、verify、explain、confirm，另有 help 从同一张表生成说明。新增子命令只改这张表。

---

## 2. 批次状态机

状态集合定义在 src/core/types.ts，迁移规则与校验集中在 src/batch/state-machine.ts。状态只能按规则推进，不允许被静默改写。

### 2.1 合法迁移表

| 当前态 | 允许的目标态 | 前置条件 |
|---|---|---|
| planned | running | 无额外条件 |
| running | partial | 必须携带 resume_from，且 reports 为非空数组 |
| running | done | 必须 checksPassed 为 true |
| partial | running | 无额外条件 |
| partial | done | 必须 checksPassed 为 true |
| done | 无 | 终态，不再迁出 |

### 2.2 非法迁移处理

assertTransition 先查 TRANSITIONS 关系，再查目标态的前置条件。任一不满足即抛 ERR_INVALID_TRANSITION，detail 携带 from、to 与 allowed（当前态允许的迁移列表），消息写明当前态与目标态。三种非法情形：

1. 迁移关系不在合法迁移表中，包括从 done 迁出。
2. 目标态为 partial 但没有 resume_from，或 resume_from.reports 不是非空数组。
3. 目标态为 done 但 checksPassed 不为 true。

applyTransition 不改动入参，返回新的 BatchRecord，并在每次迁移时追加一条 TransitionEvent。调用方不得绕过 assertTransition 直接改 state 字段。

### 2.3 续跑点语义

ResumePoint 的含义是下次从哪里接上：reports 是未完成的 report 列表，cells 是每个未完成 report 的格子范围，note 是一句可选说明。单个 ResumeCellRange 包含 report、dept_codes、metrics、from_seq、to_seq，后四项缺省表示不限定。

进入 partial 时续跑点是必填项，applyTransition 会结构化复制一份写进事件的 resume_from 字段和记录的 resume_from 字段；进入 done 时清空 resume_from 并写 end_at；首次进入 running 时写 start_at。

src/batch/resume.ts 的续跑纪律：已成功格凭格级内容哈希比对跳过，哈希不一致说明内容变了必须重取；中断时临时目录被清掉，只有批次 done 才允许发布到 out/。续跑不改变批次号、期间与口径版本，因此第 3 章的幂等键与首次跑批完全一致。

### 2.4 状态留痕

BatchRecord.history 是按发生顺序保留的全部迁移事件。每条 TransitionEvent 含 from、to、at（ISO8601）、who（操作者或子系统标识）、reason（可读原因），进入 partial 时另带 resume_from。src/batch/store.ts 把批次主记录与迁移历史分别持久化，并保留格级进度、续跑点、人工确认与台账登记记录。库损坏时抛 ERR_STATE_DB_CORRUPT 且保留现场文件，绝不静默重建丢历史。

---

## 3. 幂等与同键重投

幂等逻辑集中在 src/batch/idempotency.ts，是台账真实写路径前的唯一安全闸门。

### 3.1 键的组成

idempotencyKey(batch, period, glossaryVersion) 的规范拼接顺序固定为：批次号、口径清单版本、期间。以竖线连接后取 sha256 十六进制摘要，即 sha256(`${batch}|${glossaryVersion}|${period}`)。任一分量变化都产生不同的键。

入参先校验：batch 与 period 必须是非空字符串，glossaryVersion 必须是非负整数，否则抛 ERR_PLAN_INVALID。规范顺序固定是为了事后能逐段解释这个键是怎么算出来的。

### 3.2 口径变更导致键变化

口径清单版本 +1 即换键，口径变了就是新的一笔，绝不覆盖旧登记。台账写在请求头带 Idempotency-Key，使用同一个键，由服务端配合去重。续跑沿用原批次号、期间与口径版本，所以键不变，重投仍然命中原登记。

### 3.3 同键重投语义

registerOnce 先按键回查登记：命中则直接返回原 receipt_no，created 为 false，不产生第二份登记。未命中则写入一条 state 为 registered 的登记，返回入参 receipt_no，created 为 true。

并发写入触发唯一约束冲突时，回读胜出方的 receipt_no 并返回，created 为 false。src/batch/store.ts 的进程内 FIFO 写队列保证同一时刻只有一个真实写入。状态为 false 意味着这一笔不是本次新建，而不是失败。

---

## 4. 审计链与来源戳

审计链由 src/provenance/stamp.ts、src/provenance/trace.ts 与 src/provenance/verify.ts 三段组成：盖章、留痕、门禁。

### 4.1 来源戳字段含义

| 字段 | 含义 | 取值约定 |
|---|---|---|
| adapter | 产生该行的取数形态 | http-report、sql-view、xlsx-drop、cdp-snapshot 四值之一 |
| source_system | 来源系统中文名 | 例如 HIS 运营模块 |
| report_name | 报表中文名 | 例如科室收入表 |
| filter_desc | 本次取数筛选条件的可读描述 | 例如期间等于 2026-10、科室级别为全部科室 |
| row_ref | 原始行坐标 | R 加 1 基行号，例如 R17，合计行也在内 |
| col_ref | 原始列坐标 | 列字母加列名所在行的 1 基行号，例如 C3 |
| fetched_at | 抓取时刻 | ISO8601 带时区，同一批次内取同一起跑时刻，不许同批内漂移 |
| script_id | 取数脚本标识 | 例如 his-ops.dept-income |
| script_version | 取数脚本版本 | 非负整数；口径未变则版本不动 |

row_ref 与 col_ref 合起来定位到原始表里的一个具体格子。src/provenance/stamp.ts 的 batchFetchedAt 在批次入口冻结一次起跑时刻并传给每次盖章，避免逐格取当前时刻造成漂移。

缺坐标的形态（不支持坐标的响应、页面快照等）走 stampRowDegraded：row_ref 用占位符 R?、col_ref 用占位符 C?，并把缺失字段名列在 degraded_fields 中。provenance 恒定完整，但占位符意味着不可回指，必须计入齐备度报告供人工判断。

### 4.2 留痕与底表行数一致

src/provenance/verify.ts 的 verifyProvenance 是硬门禁，三项检查任一不过即抛 ERR_PROVENANCE_INCOMPLETE，detail 携带完整结果、不齐备格清单与 blocks_done 为 true，批次不得标 done：

1. 来源戳逐字段非空率必须等于 100%，九个字段按 PROVENANCE_FIELDS 逐个检查，undefined、null、空白串与非有限数字都算不齐备，0 是合法版本值。
2. 留痕行数等于底表行数，且按 system_id 加 report_id 分组逐组相等。送入校验的行数也必须等于底表行数。
3. 导出包（底表行加留痕行）不含患者可识别字段。按字段名精确命中与长片段命中扫描，短名只按全等匹配以免误伤 dept_name_raw 与 script_id，只扫键名不扫值以免 basis 长文本误伤。

collectProvenanceResult 只收集结论不抛错，供报告生成与预检使用；canMarkDone 只有在结果 ok 且 can_mark_done 同时为真时才返回真。

内容哈希 contentHash 对期间、系统 id、报表 id、科室编码、指标、金额取 sha256，只落留痕，不参与金额计算，用于重复导入比对与续跑时判断某格是否已取过。

### 4.3 依据文件与文号

本文依据的文号与条款为：国家医疗保障局令第 2 号第二十一条 / 第二十五条；医保办发〔2021〕34 号 §1。下表按规则逐条落点，不引用其他条款。

| 规则 | 依据文号与条款 | 落点 |
|---|---|---|
| R4 底表须可被外部复查 | 国家医疗保障局令第 2 号第二十五条 | 每格 provenance 非空率等于 100%，留痕 json 行数等于底表行数 |
| R5 底表数据真实性由机构承担 | 国家医疗保障局令第 2 号第二十一条 | 留痕齐备度与底表行数一致性，同 R4 |
| R1 收入列落到 14 类费用分区 | 医保办发〔2021〕34 号 §1 | 集合包含判定，未映射报 ERR_UNMAPPED_CLASS |
| R2 14 类费用之和等于金额合计 | 医保办发〔2021〕34 号 §1 | 数值求和等式，容差 0.01 元，不平报错且不强行归平 |

本文只引用上述文号与条款，不引用其他条款。科室编码归属规则属经验推断，待经管办确认映射表，无对应条款可引。

---

## 5. 失败语义与错误码全表

src/core/errors.ts 的稳定错误码全表共 67 个码。码是契约，文案可随构建漂移；调用方分支只看 code，不看 message。OpsError 统一形状为 code、message、detail；detail 只留可定位字段，绝不回显凭据值。非 OpsError 一律按未知错误处理，不猜码。

下表与源码全表逐码一致，按来源分类，每码附一句处置建议。

| 来源分类 | 错误码 | 处置建议 |
|---|---|---|
| 批次计划 | ERR_PLAN_INVALID | 批次号、期间或口径版本字段不合法，补齐 plan.json 对应字段后重跑。 |
| 批次计划 | ERR_PLAN_ITEM_MISSING_FIELD | 计划项缺必填字段，按 src/core/plan.ts 的字段清单补全该项。 |
| 批次计划 | ERR_FILE_NOT_FOUND | 文件投递路径不存在，核对 inbox 目录下文件名与计划里的 file 字段。 |
| 批次计划 | ERR_SHEET_NOT_FOUND | 工作簿找不到指定 sheet，核对 sheet 名或改回取第一个 sheet。 |
| 取数 | ERR_ENCODING | xlsx 内 XML 编码与声明不符，按 GB18030 或 UTF-8 归一后重投，不把乱码当数据。 |
| 取数 | ERR_MISSING_COLUMN | 表头找不到科室编码列或科室名称列，按提示的已见列名修正模板表头。 |
| 取数 | ERR_EMPTY_CELL | 金额格为空，留定位点并标待确认，绝不按 0 填数。 |
| 取数 | ERR_PARSE_AMOUNT | 金额含不可解析字符，核对千分位、货币符号与单位后缀后重投。 |
| 取数 | ERR_BAD_PERIOD | 文件内期间与批次计划不一致，确认取对了当期文件再重跑。 |
| 归一判定 | ERR_MISSING_PERIOD | 行缺期间，回填期间后重新归一，缺期间的行不进底表。 |
| 归一判定 | ERR_MISSING_DEPT_CODE | 缺科室编码无法绑定主数据，标待确认并留定位点，不按 0 填数。 |
| 归一判定 | ERR_MISSING_UNIT | 表头与分组表头都没有单位，补单位或绑定分组表头后重取。 |
| 归一判定 | ERR_AMBIGUOUS_COLUMN | 列名命中多个候选列，列出全部候选交人工挑选，不静默取第一列。 |
| 归一判定 | ERR_UNMAPPED_CLASS | 收入列未落到 14 类分区，进待确认队列，经管办确认后再入合计。 |
| 批次计划 | ERR_EMPTY_REPORT | 计划项为空或取数结果为空，确认该报表本期是否应跑，空报表不落底表。 |
| 出站 HTTP | ERR_HTTP_TIMEOUT | 出站超过默认 20 秒，先重试一次，仍超时则查网络与端点负载。 |
| 出站 HTTP | ERR_HTTP_401 | 凭据无效或过期，检查环境变量里的账号密码或令牌，只改环境不写码。 |
| 出站 HTTP | ERR_HTTP_403 | 凭据无权限，向系统管理员申请对应报表的读取或台账的写入权限。 |
| 出站 HTTP | ERR_HTTP_404 | 端点路径不存在，核对端点地址与接口版本后再跑。 |
| 出站 HTTP | ERR_HTTP_5XX | 服务端错误或响应不可解析，按退避重试，仍失败则联系上游系统值班。 |
| 出站 HTTP | ERR_MISSING_CREDENTIAL | 环境变量缺凭据键，按错误 detail 的键名列表补环境，不回显值。 |
| S2 视图 | ERR_VIEW_COLUMN_RENAMED | 视图字段改名，按探测报告的新旧列名对照更新清单并升版。 |
| S2 视图 | ERR_VIEW_NOT_FOUND | 视图不存在，确认视图名与环境后重跑，探测失败不覆盖上次成功时刻。 |
| S2 视图 | ERR_NO_PERMISSION | 视图查询权限不足，向数据库管理员申请只读授权。 |
| S2 视图 | ERR_ENCODING_NOT_UTF8 | 环境编码非 UTF-8 导致乱码，设为 UTF-8 后重取。 |
| S2 视图 | ERR_DB_CONNECT | 数据库连接失败，核对连接串与网络连通性后重试。 |
| S2 视图 | ERR_DB_AUTH | 数据库认证失败，核对环境变量里的数据库账号密码。 |
| S2 视图 | ERR_DB_PERMISSION | 数据库权限不足，申请只读视图的 SELECT 授权。 |
| S2 视图 | ERR_DB_TIMEOUT | 数据库查询超时，缩小科室范围分批取或延长只读超时。 |
| S4 快照 | ERR_ELEMENT_NOT_FOUND | 页面元素零匹配或多匹配，记失效定位点并转 S1 或 S2，不静默取空。 |
| S4 快照 | ERR_SNAPSHOT_STALE | 页面结构改版或报表 id 变更，按定位点更新快照解析规则并升版。 |
| S4 快照 | ERR_CDP_SESSION_EXPIRED | 会话过期，重新建立会话后重取该页。 |
| S4 快照 | ERR_CDP_TIMEOUT | 快照拉取超时，检查取数专机与端点连通性后重试。 |
| S4 快照 | ERR_CDP_HANDSHAKE | 握手失败，核对浏览器调试端点与端口配置。 |
| 口径清单 | ERR_MANIFEST_INVALID | 清单 JSON 语法或字段类型不符，按 detail.path 修正对应字段。 |
| 口径清单 | ERR_MANIFEST_MISSING_FIELD | 清单缺必填字段，按 detail.path 补齐后重新校验。 |
| 口径清单 | ERR_MANIFEST_VERSION_NOT_MONOTONIC | 清单或脚本版本回退，改回不小于上一版的版本号。 |
| 口径清单 | ERR_MANIFEST_CONTAINS_CREDENTIAL | 清单里出现凭据，删除凭据并按只给行号的提示改用环境变量。 |
| 口径清单 | ERR_MANIFEST_STALE_REF | 清单残留一次性定位点，清掉该定位点并重新确认口径。 |
| 口径清单 | ERR_MANIFEST_UNKNOWN_ADAPTER | 清单里的取数形态未注册，改为四种已注册形态之一。 |
| 口径清单 | ERR_MANIFEST_DUPLICATE_REPORT | 系统内报表 id 重复，合并或重命名其中一条。 |
| 口径清单 | ERR_MANIFEST_TOOL_INCOMPLETE | 脚本签名缺入参或返回字段声明，补齐使其可自描述。 |
| 失效探测 | ERR_REPORT_RENAMED | 报表 id 已变更，更新清单里的报表 id 并保留旧 id 的对应说明。 |
| 失效探测 | ERR_COLUMN_MISSING | 探测发现列名消失，对照报告里的缺失列名与已见列名修正清单。 |
| 失效探测 | ERR_REPORT_GONE | 接口已下线，确认报表是否停用，停用则走下线提示，不自动删清单。 |
| 科室主数据 | ERR_AMBIGUOUS_DEPT | 科室编码命中多个主数据候选，列出全部候选交经管办确认，不猜第一条。 |
| 来源戳齐备度 | ERR_PROVENANCE_INCOMPLETE | 来源戳不齐备、行数不一致或扫到患者可识别字段，按审计报告逐项修正后方可标 done。 |
| 状态机与状态库 | ERR_INVALID_TRANSITION | 非法迁移或前置条件不足，按迁移表与 resume_from、checksPassed 的要求修正后重试。 |
| 状态机与状态库 | ERR_STATE_DB_CORRUPT | 状态库损坏，保留现场文件并联系维护人员，绝不静默重建丢历史。 |
| 台账写回 | ERR_LEDGER_NO_RECEIPT | 成功响应缺回执号，按同键重投语义回读原回执，不重复登记。 |
| 台账写回 | ERR_LEDGER_TIMEOUT | 台账请求超时，用同一幂等键重试，仍超时则查台账系统状态。 |
| 台账写回 | ERR_LEDGER_401 | 台账令牌无效，更新对应环境变量后人工重试。 |
| 台账写回 | ERR_LEDGER_403 | 台账令牌权限不足，申请写台账授权。 |
| 台账写回 | ERR_LEDGER_404 | 台账端点不存在，核对台账地址与接口路径。 |
| 台账写回 | ERR_LEDGER_409 | 同键已登记，回读原回执号，不发起新登记。 |
| 台账写回 | ERR_LEDGER_5XX | 台账服务端或网络错误，按指数退避重试，超过预算停止并人工介入。 |
| 台账写回 | ERR_LEDGER_PARSE | 台账响应不可解析，保留请求定位信息并人工查询台账，不猜测登记结果。 |
| 台账写回 | ERR_CONFIRM_REQUIRED | 登记前缺人工确认，先在 confirm 子命令确认该批次或报表范围，再手动登记。 |
| ModelGateway | ERR_MODEL_CONFIG_MISSING | 模型配置缺环境变量键，按缺键名补地址、密钥与模型名。 |
| ModelGateway | ERR_MODEL_TIMEOUT | 模型调用超时，走降级路径，批次 partial 带 degraded，不硬判同口径。 |
| ModelGateway | ERR_MODEL_HTTP | 模型端点返回非 2xx，按状态码分类处置，必要时走降级。 |
| ModelGateway | ERR_MODEL_PARSE | 模型响应体不是合法 JSON，走降级并保留输入输出哈希供排查。 |
| ModelGateway | ERR_MODEL_SCHEMA | 模型输出字段不符约定，不宽松解析，走降级并记审计。 |
| ModelGateway | ERR_MODEL_UNREACHABLE | 模型服务不可达，直接走降级路径，规则候选照常产出。 |
| ModelGateway | ERR_MODEL_RATE_LIMIT | 模型限流，退避后重试一次，仍限流则走降级。 |
| 导出 | ERR_EXPORT_WRITE | 导出包写盘或改名失败，清临时目录后重跑，非 done 不发布半份产物。 |
| 设计令牌 | ERR_TOKEN_MISSING | 设计令牌键缺失，回到令牌真源补键并同步 CSS 镜像。 |

---

## 6. 人工责任边界与确认点

系统只把候选与证据送到人面前，不替人做口径决定，也不替人推进状态。三处确认点缺一不可。

### 6.1 三处确认点

| 确认点 | 落点 | 通过条件与纪律 |
|---|---|---|
| 口径归并确认 | src/mapping/pending.ts | 候选对入队后状态为 pending；只有 confirm 且 verdict 为 same 才通过 AliasStorePort.appendAlias 写别名表并让版本加一；未确认项不进口径清单、不进底表合计，只在异常清单单列。 |
| 台账登记确认闸门 | src/export/ledger.ts 的 assertConfirmed | 无对应确认记录直接抛 ERR_CONFIRM_REQUIRED；每次调用重新查 hasConfirmation，撤回后立即失效；未确认不发任何 HTTP 请求，登记须人工手动触发。 |
| 批次 done 前齐备度确认 | src/provenance/verify.ts | R4 与 R5 三项检查全过、canMarkDone 为真，才允许以 checksPassed 为 true 迁移到 done；不齐备恒不得标 done。 |

补充纪律：口径归并的 reject 必须写明理由，被拒项保留并标 rejected，同一对可再次提出但新条目要带上一轮拒绝理由；同一对重复确认不产生重复条目。台账侧本模块绝不修改传入的批次状态，确认记录的存在性查询端口由调用方实现。

### 6.2 模型只出候选绝不推进状态

src/mapping/ai-judge.ts 是唯一的模型调用点，约束如下：

1. 只在规则判 undecidable 时调用，same 与 different 是规则直判，绝不走模型。
2. 送进模型的输入只有两个列名、各三个取值样例与系统名，不含患者可识别明细。
3. 输出只接受 same、reason、confidence 三个字段并严格校验，一律 need_human 为 true，只进待确认队列。
4. 若调用方传入状态读取函数，则在调用前后各读一次批次状态与台账登记状态，发生变化即视为模型越权，按 ERR_INVALID_TRANSITION 降级。
5. 模型不改口径、不写台账、不推进批次状态；台账登记绝不自动推进，须人工确认后手动登记。

---

## 7. 模型降级路径

降级实现在 src/gateway/degrade.ts。触发条件包括模型配置缺失、超时、HTTP 失败、限流、响应不可解析、schema 不过、服务不可达，以及判定结果置信度偏低。

degradeOnModelFailure 返回三件事：degraded 为 true、explanationDraft 为空串、batchState 为 partial。解释草稿留空表示不编造，主路径照常出规则候选对。降级结果的 same 恒为 false、confidence 恒为 0，绝不给同口径硬判定。

批次侧按第 2 章规则进入 partial 且带 degraded 标记，进入 partial 时必须携带 resume_from。台账不自动推进，须人工确认后手动登记。后续由 partial 转 running 或 done 仍按合法迁移表执行，进入 done 仍须 checksPassed 为 true 且齐备度门禁通过。

withAudit 把每次模型调用的审计元数据逐条追加到取数留痕：request_id、model、elapsed_ms、token_usage、usage_missing、degraded、input_hash、output_hash、verdict、same、confidence、reason。缺 usage 或 usage 畸形时 token_usage 记 0 并标 usage_missing 为 true，不猜数；判定字段缺失或类型错时记为 null，不伪造判定。留痕行不含患者明细。
