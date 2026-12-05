/**
 * 共享类型：统一内部行结构 NormalizedRow、来源戳 Provenance、批次状态机状态。
 *
 * 改写自源产品 `src/helpers.ts` 导出的 `snapshot` / `snapshotText` 面 —— 那套快照输出
 * 的关键不是「打印给人看」，而是**每个片段都带一个可回指的稳定 ref**（`[ref=N]`）。
 * 本产品把同一件事下沉到「每一个金额格」：每个格子都必须能回答
 * 「这个数是从哪个系统的哪张报表、哪一行哪一列、什么时刻、用哪个版本的脚本取来的」。
 */

/** 取数形态。四种读形态必须产出同一套 NormalizedRow。 */
export type AdapterName = "http-report" | "sql-view" | "xlsx-drop" | "cdp-snapshot";

/** 来源戳：财务科按它逐格回指原始行列。 */
export type Provenance = {
  /** 产生该行的取数形态 */
  adapter: AdapterName;
  /** 来源系统中文名，如「HIS 运营模块」 */
  source_system: string;
  /** 报表中文名，如「科室收入表」 */
  report_name: string;
  /** 本次取数所用筛选条件的可读描述，如「期间=2026-10；科室级别=全部科室」 */
  filter_desc: string;
  /** 原始行坐标，如 R17（Excel 行号，1 基） */
  row_ref: string;
  /** 原始列坐标，如 C3（列字母 + 表头行号） */
  col_ref: string;
  /** 抓取时刻，ISO8601 带时区；同一批次内取同一起跑时刻 */
  fetched_at: string;
  /** 取数脚本标识，如 his-ops.dept-income */
  script_id: string;
  /** 取数脚本版本；口径未变则版本不动 */
  script_version: number;
};

/** 统一内部行结构：四种取数形态的唯一出口。 */
export type NormalizedRow = {
  /** 期间，必填，格式 YYYY-MM */
  period: string;
  /** 来源系统 id，必填 */
  system_id: string;
  /** 报表 id，必填 */
  report_id: string;
  /** HIS 科室编码，必填；权威标识，唯一连接键 */
  dept_code: string;
  /** 科室名称原始值，仅作展示与匹配辅助，永不作连接键 */
  dept_name_raw: string;
  /** 指标名（原始表头） */
  metric: string;
  /** 数值 */
  value: number;
  /** 单位，如 CNY / 次 */
  unit: string;
  /** 本次查询的筛选条件 */
  filter: Record<string, string>;
  /** 来源戳 */
  provenance: Provenance;
};

/** 批次状态机的状态集合（迁移规则见 src/batch/state-machine.ts）。 */
export type BatchState = "planned" | "running" | "partial" | "done";

/** 口径判定的四个互斥结论。 */
export type Verdict = "same" | "different" | "reject" | "undecidable";

export const VERDICT_LABELS: Record<Verdict, string> = {
  same: "同口径",
  different: "不同口径",
  reject: "应拒",
  undecidable: "不可判定",
};

/** 一条判定结果。basis 必须是能被人看懂、且引用原始内容的一句话。 */
export type VerdictResult = {
  verdict: Verdict;
  /** 命中理由（一句可读依据，引用原始列名 / 原始行内容） */
  basis: string;
  /** 命中路径：alias_exact / normalize_equal / modifier_conflict / rule_miss / missing_field */
  matched_by: string;
  /** 判定分数 0–1；规则直判为 1 */
  score: number;
  /** 是否需要人工确认（口径归并候选一律为 true） */
  need_human: boolean;
};

/** 批次计划里的一项取数任务。 */
export type BatchPlanItem = {
  system_id: string;
  report_id: string;
  report_name: string;
  source_system: string;
  adapter: AdapterName;
  script_id: string;
  script_version: number;
  /** 文件投递形态下的文件路径（相对批次计划所在的项目根目录） */
  file?: string;
  /** 文件投递形态下的 sheet 名；缺省取第一个 sheet */
  sheet?: string;
  filter: Record<string, string>;
  filter_desc: string;
};

export type BatchPlan = {
  batch: string;
  period: string;
  created_at?: string;
  items: BatchPlanItem[];
};

/** 一次单元格级判定：判定 + 依据 + 该格的来源戳。 */
export type CellJudgment = {
  /** 判定对象（源格） */
  row: NormalizedRow;
  /** 判定结果 */
  result: VerdictResult;
};

/**
 * 取数阶段就被拒的格子：缺关键字段、金额不可解析、空值等。
 * 关键纪律：**拒绝不等于按 0 填数**，这些格子不进底表，但必须留下定位点。
 */
export type RejectedCell = {
  /** 稳定错误码 */
  code: string;
  /** 一句可读原因 */
  reason: string;
  /** 原始行坐标，如 R17 */
  row_ref: string;
  /** 原始列坐标，如 C3 */
  col_ref: string;
  /** 该格所在的指标列名（原始表头） */
  metric: string;
  /** 科室编码（能取到时） */
  dept_code: string;
  /** 科室名称（能取到时） */
  dept_name_raw: string;
};
