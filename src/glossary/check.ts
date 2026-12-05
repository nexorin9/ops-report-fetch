/**
 * 口径清单失效探测（opsfetch scripts check）。
 *
 * 月底对不上才发现口径失效，代价太高。这里是主动体检：对清单里每张报表跑一次
 * 轻量探测（取首页或前若干行，不落正式底表），把「哪个系统 / 哪张报表 /
 * 哪个定位点失效 / 上次成功抓取时刻」逐条写清楚，供信息科照单排查。
 *
 * 两条硬纪律：
 *   1. 探测请求恒带 dry_run 标记，只读；本模块自身不写状态库、不写台账、不产生导出包；
 *   2. 探测失败时 last_success_at 保持旧值，绝不被本次失败覆盖 —— 那是「上次真正取到数」的证据。
 */

import { isOpsError } from "../core/errors.ts";
import type { ErrCode } from "../core/errors.ts";
import type { Manifest, ManifestReport } from "./manifest.ts";

/** 交给适配器的探测请求。dry_run 为字面量 true，编译期就拦住「探测写成正式取数」。 */
export type ProbeRequest = {
  systemId: string;
  report: ManifestReport;
  dry_run: true;
};

/** 探测回执：失败分类码 + 定位信息，成功时可带本次成功时刻。 */
export type ProbeResult = {
  ok: boolean;
  code?: ErrCode;
  /** 期望但消失的列名（ERR_COLUMN_MISSING） */
  missing?: string[];
  /** 实际看到的列名（ERR_COLUMN_MISSING，便于人工对照） */
  seen?: string[];
  /** 视图名（ERR_VIEW_COLUMN_RENAMED） */
  view?: string;
  /** 原始定位点：报表 id / 接口路径 / 视图字段等 */
  location?: string;
  /** 成功时刻；仅成功时可用来刷新 last_success_at */
  success_at?: string;
  /** 补充说明（可读，不放凭据） */
  detail?: string;
};

export type ProbeImpl = (request: ProbeRequest) => Promise<ProbeResult> | ProbeResult;

/** 逐条探测结论。 */
export type CheckItem = {
  system: string;
  report_id: string;
  report_name: string;
  adapter: string;
  ok: boolean;
  code?: ErrCode;
  /** 失效定位点 */
  location: string;
  /** 上次成功时刻；失败时保持清单里的旧值 */
  last_success_at: string;
  /** 人可读结论，带缺失列名/已见列名/视图名等线索 */
  detail: string;
  missing_columns?: string[];
  seen_columns?: string[];
  view_name?: string;
};

/** 长期未引用脚本的下线提示：只提示，绝不自动删清单。 */
export type RetireHint = {
  system: string;
  report_id: string;
  report_name: string;
  unreferenced_periods: number;
  threshold: number;
  hint: string;
};

export type CheckReport = {
  systemId: string;
  items: CheckItem[];
  retire_hints: RetireHint[];
  summary: { total: number; healthy: number; failed: number; retire_hints: number };
  /** 人可读报告，逐条含系统 / 报表 / 定位点 / 上次成功时刻 */
  text: string;
};

export type CheckOptions = {
  /** 连续多少期未引用给下线提示，默认 3 */
  staleAfterPeriods?: number;
};

function joined(values: string[] | undefined): string {
  return values && values.length > 0 ? values.join("、") : "（无）";
}

/** 按失败码拼人可读结论：关键信息都在，且不含任何凭据。 */
function composeDetail(result: ProbeResult, location: string): string {
  const extra = result.detail ? `；${result.detail}` : "";
  switch (result.code) {
    case "ERR_COLUMN_MISSING":
      return `列名消失：缺失列名 ${joined(result.missing)}；已见列名 ${joined(result.seen)}；定位点 ${location}${extra}`;
    case "ERR_VIEW_COLUMN_RENAMED":
      return `视图字段改名：视图 ${result.view ?? "（未标注）"}；定位点 ${location}${extra}`;
    case "ERR_REPORT_RENAMED":
      return `报表 id 变更：定位点 ${location}${extra}`;
    case "ERR_REPORT_GONE":
      return `接口已下线（404）：定位点 ${location}${extra}`;
    default:
      return `探测失败：定位点 ${location}${extra}`;
  }
}

/** 把探测报告渲染成可照单排查的文本。 */
function render(report: Omit<CheckReport, "text">): string {
  const parts: string[] = [
    `# 口径清单失效探测报告（${report.systemId}）`,
    "",
    `- 报表总数：${report.summary.total}`,
    `- 探测通过：${report.summary.healthy}`,
    `- 探测失败：${report.summary.failed}`,
    "",
    "| 系统 | 报表 | 定位点 | 上次成功时刻 | 结论 |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const item of report.items) {
    parts.push(
      `| ${item.system} | ${item.report_id} / ${item.report_name} | ${item.location} | ${item.last_success_at} | ${item.ok ? "探测通过" : item.code ?? "探测失败"} |`,
    );
  }

  parts.push("", "## 失效明细");
  const failed = report.items.filter((item) => !item.ok);
  if (failed.length === 0) parts.push("- 无失效项。");
  for (const item of failed) {
    parts.push(`- [${item.code ?? "探测失败"}] ${item.system} / ${item.report_id}：${item.detail}；上次成功时刻 ${item.last_success_at}`);
  }

  parts.push("", "## 长期未引用（仅提示，不自动删除清单）");
  if (report.retire_hints.length === 0) parts.push("- 无长期未引用报表。");
  for (const hint of report.retire_hints) {
    parts.push(`- ${hint.hint}`);
  }

  return `${parts.join("\n")}\n`;
}

/**
 * 对清单里每张报表做一次只读探测，产出失效报告。
 *
 * probeImpl 抛错也算一次失败：保留旧 last_success_at，并把错误码写进报告，
 * 不让一张报表的异常中断整轮体检。
 */
export async function checkManifest(
  manifest: Manifest,
  probeImpl: ProbeImpl,
  options: CheckOptions = {},
): Promise<CheckReport> {
  const threshold = options.staleAfterPeriods ?? 3;
  const items: CheckItem[] = [];
  const retireHints: RetireHint[] = [];

  for (const report of manifest.reports) {
    const request: ProbeRequest = { systemId: manifest.systemId, report, dry_run: true };

    let result: ProbeResult;
    try {
      result = await probeImpl(request);
    } catch (error) {
      result = {
        ok: false,
        code: isOpsError(error) ? error.code : "ERR_REPORT_GONE",
        detail: error instanceof Error ? error.message : String(error),
      };
    }

    const location = result.location ?? `report_id=${report.id}`;
    const oldSuccessAt = report.last_success_at ?? "（无）";

    // 失败或没给成功时刻时，一律沿用旧值 —— 这是 last_success_at 不被覆盖的关键。
    const lastSuccessAt = result.ok && result.success_at ? result.success_at : oldSuccessAt;

    const item: CheckItem = {
      system: manifest.systemId,
      report_id: report.id,
      report_name: report.name,
      adapter: report.adapter,
      ok: result.ok,
      location,
      last_success_at: lastSuccessAt,
      detail: result.ok ? "探测通过（dry-run，只读）" : composeDetail(result, location),
    };
    if (!result.ok) item.code = result.code ?? "ERR_COLUMN_MISSING";
    if (result.missing !== undefined) item.missing_columns = result.missing;
    if (result.seen !== undefined) item.seen_columns = result.seen;
    if (result.view !== undefined) item.view_name = result.view;
    items.push(item);

    const periods = report.unreferenced_periods ?? 0;
    if (periods >= threshold) {
      retireHints.push({
        system: manifest.systemId,
        report_id: report.id,
        report_name: report.name,
        unreferenced_periods: periods,
        threshold,
        hint: `${manifest.systemId} / ${report.id}（${report.name}）连续 ${periods} 期未引用（阈值 ${threshold}），建议下线；本提示不修改清单。`,
      });
    }
  }

  const failed = items.filter((item) => !item.ok).length;
  const baseReport: Omit<CheckReport, "text"> = {
    systemId: manifest.systemId,
    items,
    retire_hints: retireHints,
    summary: {
      total: items.length,
      healthy: items.length - failed,
      failed,
      retire_hints: retireHints.length,
    },
  };

  return { ...baseReport, text: render(baseReport) };
}
