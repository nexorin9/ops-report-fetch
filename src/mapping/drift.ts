/**
 * 口径漂移检测（任务 24）：在改口径的当期就发现，而不是年底对账时才知道。
 *
 * 四类检测：
 *   1. value_jump              同 report 同 metric 本期 vs 上期变动超阈（默认 30%）
 *   2. caliber_shift_same_rows 科室数、指标数不变但列名归一结果变了
 *   3. column_removed          上期有本期无的列
 *   4. column_added            上期无本期有的列
 *
 * 误报控制（关键）：只有本期与上期口径清单版本相同、且列名归一结果相同才比数值。
 * 口径已经变更时跳过数值跳变告警 —— 否则「改了口径」会被误报成「数据异常」。
 *
 * 上期数据由调用方从状态库历史导出包提供；本函数只读入参，不读磁盘、不重新取数。
 */

export type DriftType = "value_jump" | "caliber_shift_same_rows" | "column_removed" | "column_added";

/** 疑似原因三类：报告据此标注，且与「金额不平」的异常清单分开。 */
export type DriftReason = "口径变更" | "列缺失" | "数据异常";

/** 与 NormalizedRow 的结构子集兼容：调用方可直接传 NormalizedRow[]。 */
export type DriftRow = {
  period: string;
  report_id: string;
  metric: string;
  dept_code: string;
  value: number;
};

export type DriftSnapshot = {
  rows: DriftRow[];
  /** 口径清单版本，按 report_id 索引；未列出的 report 视为 0 */
  versions: Record<string, number>;
  /** 列名归一结果（主干），不是原始表头 */
  columns: string[];
};

export type DriftItem = {
  type: DriftType;
  reason: DriftReason;
  report: string;
  column: string;
  period: string;
  previousValue?: number;
  currentValue?: number;
  changeRate?: number;
  previousVersion?: number;
  currentVersion?: number;
  detail: string;
};

const DEFAULT_THRESHOLD = 0.30;

function unique(values: string[]): Set<string> {
  return new Set(values);
}

/** 同一 report 同一 metric 同一科室多项时按求和比较（防御性聚合）。 */
function aggregate(rows: DriftRow[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.report_id}\u0001${row.metric}\u0001${row.dept_code}`;
    result.set(key, (result.get(key) ?? 0) + row.value);
  }
  return result;
}

export function detectDrift(
  current: DriftSnapshot,
  previous: DriftSnapshot | null,
  threshold = DEFAULT_THRESHOLD,
): DriftItem[] {
  // 上期无数据：不做环比，由调用方决定是否在报告里提示「首期无对照」。
  if (!previous) return [];

  const items: DriftItem[] = [];
  const period = current.rows[0]?.period ?? previous.rows[0]?.period ?? "";
  const reportOf = (): string => current.rows[0]?.report_id ?? previous.rows[0]?.report_id ?? "";
  const prevColumns = unique(previous.columns);
  const curColumns = unique(current.columns);

  // 3) 上期有本期无的列。
  for (const column of previous.columns) {
    if (curColumns.has(column)) continue;
    items.push({
      type: "column_removed",
      reason: "列缺失",
      report: reportOf(),
      column,
      period,
      detail: `上期有列「${column}」，本期没有这一列`,
    });
  }
  // 4) 上期无本期有的列。
  for (const column of current.columns) {
    if (prevColumns.has(column)) continue;
    items.push({
      type: "column_added",
      reason: "口径变更",
      report: reportOf(),
      column,
      period,
      detail: `本期多出列「${column}」，上期没有这一列`,
    });
  }

  const columnsChanged = items.some((item) => item.type === "column_removed" || item.type === "column_added");

  // 版本差异：任一 report 的版本号不同即视为口径已变更。
  const versionKeys = unique([...Object.keys(previous.versions), ...Object.keys(current.versions)]);
  let versionChanged = false;
  let changedReport = "";
  for (const key of versionKeys) {
    const before = previous.versions[key] ?? 0;
    const after = current.versions[key] ?? 0;
    if (before !== after) {
      versionChanged = true;
      changedReport = key;
      break;
    }
  }

  // 2) 行数不变而口径跳变：科室数与指标数相同，但列名归一结果变了。
  const prevDeptCount = unique(previous.rows.map((row) => row.dept_code)).size;
  const curDeptCount = unique(current.rows.map((row) => row.dept_code)).size;
  const prevMetricCount = unique(previous.rows.map((row) => row.metric)).size;
  const curMetricCount = unique(current.rows.map((row) => row.metric)).size;
  if (curDeptCount === prevDeptCount && curMetricCount === prevMetricCount && columnsChanged) {
    items.push({
      type: "caliber_shift_same_rows",
      reason: "口径变更",
      report: reportOf(),
      column: current.columns.join("、"),
      period,
      previousVersion: versionChanged ? (previous.versions[changedReport] ?? 0) : undefined,
      currentVersion: versionChanged ? (current.versions[changedReport] ?? 0) : undefined,
      detail: `科室数 ${prevDeptCount}、指标数 ${prevMetricCount} 都没变，但列名归一结果变了，判为口径变更而不是数据变化`,
    });
  }

  // 1) 数值环比跳变：仅当版本相同且列名归一结果相同时才比。
  if (!columnsChanged && !versionChanged) {
    const prevValues = aggregate(previous.rows);
    const curValues = aggregate(current.rows);
    for (const [key, currentValue] of curValues) {
      const previousValue = prevValues.get(key);
      if (previousValue === undefined) continue;
      // 上期为 0 无法算百分比，跳过（不制造 Infinity 或假跳变）。
      if (previousValue === 0) continue;
      const changeRate = (currentValue - previousValue) / Math.abs(previousValue);
      if (Math.abs(changeRate) <= threshold) continue;
      const [report, metric, dept] = key.split("\u0001");
      items.push({
        type: "value_jump",
        reason: "数据异常",
        report: report ?? "",
        column: metric ?? "",
        period,
        previousValue,
        currentValue,
        changeRate,
        detail: `${dept ?? ""} 的「${metric ?? ""}」由上期 ${previousValue} 变为本期 ${currentValue}，环比 ${(changeRate * 100).toFixed(1)}%`,
      });
    }
  }

  return items;
}
