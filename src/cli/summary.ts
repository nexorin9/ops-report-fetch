/**
 * 运行摘要与终端回显状态（T44 / T46）。
 *
 * 摘要要能一眼回答两件事：**跑成了没有、哪里要人看**。
 * 所以摘要里既有「各形态行数 / 失败格数 / 待确认数 / 降级标记 / 齐备结论」这些数字，
 * 也有空态 / 错态下一步动作。状态一律用**文字标签**承载（通过 / 待确认 / 失败 / 跳过），
 * 颜色只作强化 —— 色盲用户与不上色的终端（管道、日志）读同一份文字也能懂（WCAG 1.4.1）。
 */

import {
  renderEmptyState,
  renderErrorState,
  renderKeyValues,
  renderNote,
  renderSection,
  renderStateLine,
  renderTable,
  type TableColumn,
} from "./layout.ts";
import { STATUS_MARKERS, statusLine } from "./tokens.ts";

/** 可读状态标签：颜色只作辅助，语义由文字承载。 */
export type RunStatus = "通过" | "待确认" | "失败" | "跳过";

export const STATUS_LABELS = {
  ok: "通过",
  pending: "待确认",
  error: "失败",
  skip: "跳过",
} as const;

/** 一个 report 的结果行。 */
export type ReportLine = {
  system_id: string;
  report_id: string;
  adapter: string;
  rows: number;
  failed: number;
  elapsed_ms: number;
  status: RunStatus;
};

/** 运行摘要的全部数字。 */
export type RunSummary = {
  batch: string;
  period: string;
  /** 各形态行数 */
  rowsByAdapter: Record<string, number>;
  /** 总行数 */
  totalRows: number;
  /** 失败格数 */
  failedCells: number;
  /** 待确认候选数 */
  pendingCount: number;
  /** 歧义条数 */
  ambiguousCount: number;
  /** 未绑定条数 */
  unboundCount: number;
  /** 是否降级 */
  degraded: boolean;
  /** 来源戳是否齐备 */
  provenanceComplete: boolean;
  /** 退出码：0 全成功 / 2 部分失败 / 3 全失败 */
  exitCode: 0 | 2 | 3;
  /** 本次实跑格数 / 续跑跳过格数（T32） */
  ranCells?: number;
  skippedCells?: number;
  /** 部分失败时的续跑点（T32）：从哪些报表接上 */
  resumePoint?: { reports: string[]; failedCells: number };
};

/** 按行数与失败格算出退出码：全成功 0 / 部分失败 2 / 全失败 3。 */
export function exitCodeOf(totalRows: number, failedCells: number): 0 | 2 | 3 {
  if (failedCells === 0) return 0;
  if (totalRows === 0) return 3;
  return 2;
}

/** 结果表格：各 report 一行，形态 / 取数行数 / 失败格 / 耗时 / 状态。 */
export function renderReportTable(lines: ReportLine[]): string[] {
  const columns: TableColumn[] = [
    { header: "形态", minWidth: 12 },
    { header: "系统", minWidth: 10 },
    { header: "报表", minWidth: 14 },
    { header: "取数行数", align: "right" },
    { header: "失败格", align: "right" },
    { header: "耗时", align: "right" },
    { header: "状态" },
  ];
  const rows = lines.map((line) => [
    line.adapter,
    line.system_id,
    line.report_id,
    String(line.rows),
    String(line.failed),
    `${(line.elapsed_ms / 1000).toFixed(1)}s`,
    line.status,
  ]);
  return renderTable(columns, rows);
}

/** 运行摘要行：一屏回答「跑成没有、哪里要人看」。 */
export function renderRunSummary(summary: RunSummary): string[] {
  const byAdapter = Object.entries(summary.rowsByAdapter)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([adapter, count]) => `${adapter} ${count}`)
    .join(" · ") || "(无)";

  const pairs: Array<[string, string]> = [
    ["批次", `${summary.batch} · ${summary.period}`],
    ["形态行数", byAdapter],
    ["总行数", String(summary.totalRows)],
    ["失败格", String(summary.failedCells)],
    ["待确认", String(summary.pendingCount)],
    ["歧义", String(summary.ambiguousCount)],
    ["未绑定", String(summary.unboundCount)],
    ["降级", summary.degraded ? STATUS_LABELS.pending + "（模型不可达，只出规则候选）" : "否"],
    ["齐备", summary.provenanceComplete ? STATUS_LABELS.ok : STATUS_LABELS.error],
  ];
  if (summary.ranCells !== undefined || summary.skippedCells !== undefined) {
    pairs.push([
      "本次执行",
      `实跑 ${summary.ranCells ?? 0} 格 · 续跑跳过 ${summary.skippedCells ?? 0} 格`,
    ]);
  }
  if (summary.resumePoint) {
    pairs.push([
      "续跑点",
      `未完成报表 ${summary.resumePoint.reports.join("、") || "(无)"} · 失败格 ${summary.resumePoint.failedCells}（下次从此处接上）`,
    ]);
  }
  const lines = [renderSection("运行摘要"), ...renderKeyValues(pairs)];
  lines.push("");
  lines.push(
    statusLine(
      summary.exitCode === 0 ? "ok" : summary.exitCode === 2 ? "warn" : "error",
      `结论：${summary.exitCode === 0 ? "全成功" : summary.exitCode === 2 ? "部分失败" : "全失败"}（退出码 ${summary.exitCode}）`,
    ),
  );
  return lines;
}

/** 空态回显：区分「本期无数据」（正常）与「未取到」（异常）。 */
export function renderEmptyRun(kind: "empty-report" | "not-fetched", detail: {
  system?: string;
  report?: string;
  code?: string;
}): string[] {
  if (kind === "empty-report") {
    return renderEmptyState(
      `本期无可取数据：报表 ${detail.report ?? "(未知)"} 返回 0 行（${detail.code ?? "ERR_EMPTY_REPORT"}）`,
      ["确认报表在本期是否确无数据；若应有数据，改用文件投递形态重跑"],
    );
  }
  return renderErrorState(
    detail.code ?? "ERR_UNKNOWN",
    "本期未取到数据（不是空报表，而是取数失败）",
    [
      ["系统", detail.system ?? "(未知)"],
      ["报表", detail.report ?? "(未知)"],
      ["下一步", "换形态 / 补参数 / 联系信息科"],
    ],
  );
}

/** 错态回显：稳定错误码 + 定位 + 下一步动作。 */
export function renderFailure(params: {
  code: string;
  system: string;
  report: string;
  filter: string;
  advice: string;
}): string[] {
  return renderErrorState(params.code, "取数失败", [
    ["系统", params.system],
    ["报表", params.report],
    ["筛选", params.filter],
    ["下一步", params.advice],
  ]);
}

/** 加载态：进行中 / 完成两行，状态由文字承载。 */
export function renderLoadingLine(what: string): string {
  return renderStateLine("loading", `进行中：${what}`);
}
export function renderDoneLine(what: string, rows: number, seconds: number): string {
  return renderStateLine("default", `完成：${what} · ${rows} 行 · 用时 ${seconds.toFixed(1)} 秒`);
}

/** 状态标记图例（含文字标签，五个可读状态）。 */
export function renderStatusLegend(): string[] {
  return [
    renderNote(
      `标记 ${STATUS_MARKERS.ok} 通过 · ${STATUS_MARKERS.warn} 待确认 · ${STATUS_MARKERS.error} 失败 · ${STATUS_MARKERS.skip} 跳过（含义由文字承载，颜色仅强化）`,
    ),
  ];
}

/** 终端宽度适配：80 / 120 / 160 三档下结果表格不串行。 */
export function tableFitsWidth(lines: string[], width: 80 | 120 | 160): boolean {
  return lines.every((line) => line.length <= width);
}
