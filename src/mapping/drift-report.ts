/**
 * 漂移报告（任务 25）：给经管办与财务科看的业务材料，不是技术日志。
 *
 * 用词是院内口语：「口径变了」「少了一列」「这格涨了 42%」。
 * 疑似原因只分三类：口径变更 / 列缺失 / 数据异常。
 *
 * 边界：漂移是口径层问题，进本报告；金额不平是勾稽层问题，进《勾稽异常清单》。
 * 两张表不混 —— 报告结尾固定声明这一点，且渲染函数只接受 DriftItem[]。
 */

import type { DriftItem, DriftReason } from "./drift.ts";

const REASON_LABEL: Record<DriftReason, string> = {
  口径变更: "口径变更",
  列缺失: "列缺失",
  数据异常: "数据异常",
};

function plain(item: DriftItem): string {
  switch (item.type) {
    case "column_removed":
      return `少了一列「${item.column}」`;
    case "column_added":
      return `多了一列「${item.column}」`;
    case "caliber_shift_same_rows":
      return "口径变了：科室数、指标数没变，列名归一结果却变了";
    case "value_jump": {
      const rate = item.changeRate ?? 0;
      const pct = Math.round(Math.abs(rate) * 100);
      return rate >= 0 ? `这格涨了${pct}%` : `这格跌了${pct}%`;
    }
  }
}

function valueText(value: number | undefined): string {
  return value === undefined ? "—" : String(value);
}

function rateText(item: DriftItem): string {
  if (item.changeRate === undefined) return "—";
  const pct = (item.changeRate * 100).toFixed(1);
  return `${item.changeRate >= 0 ? "+" : ""}${pct}%`;
}

export function renderDriftReport(items: DriftItem[], period: string): string {
  const lines: string[] = [
    `# 口径漂移报告（期间 ${period}）`,
    "",
    `共 ${items.length} 条漂移，月底对账前请先过一遍。`,
    "",
    "| 报表 | 列名 | 期间 | 上期值 | 本期值 | 变动幅度 | 疑似原因 | 大白话 |",
    "|---|---|---|---:|---:|---:|---|---|",
  ];
  for (const item of items) {
    lines.push(
      `| ${item.report || "—"} | ${item.column || "—"} | ${item.period || period} | ${valueText(item.previousValue)} | ${valueText(item.currentValue)} | ${rateText(item)} | ${REASON_LABEL[item.reason]} | ${plain(item)} |`,
    );
  }

  lines.push("", "## 按疑似原因归类", "");
  for (const reason of Object.keys(REASON_LABEL) as DriftReason[]) {
    const subset = items.filter((item) => item.reason === reason);
    lines.push(`- ${reason}：${subset.length} 条`);
  }

  lines.push(
    "",
    "> 本报告只记口径漂移；金额不平请见《勾稽异常清单》，两表不混。",
    "",
  );
  return lines.join("\n");
}
