/**
 * 取数形态分发（运行层）。
 *
 * CLI 层不该知道有几种取数形态 —— 它只管回显：批次标题 → 阶段进度 → 结果表格 → 摘要。
 * 「某个形态能不能跑、缺哪个字段」是取数层的事，放在这里，
 * CLI 拿到的是一份统一形状的结果（行 / 被拒格 / 跳过行 / 定位信息）。
 *
 * 这样分层的另一个好处：**换形态不动回显**。
 * 后面接上报表接口、只读视图、页面快照时，本模块多一个分支即可，
 * `src/cli/` 一行不用改 —— 回显版式保持一套。
 */

import path from "node:path";

import { readCdpSnapshotOptional } from "../adapters/cdp-snapshot.ts";
import { readHttpReport } from "../adapters/http-report.ts";
import { readSqlView } from "../adapters/sql-view.ts";
import { readXlsxDrop } from "../adapters/xlsx-drop.ts";
import { OpsError } from "../core/errors.ts";
import type { BatchPlanItem, NormalizedRow, RejectedCell } from "../core/types.ts";

/** 分发上下文。 */
export type DispatchContext = {
  /** 工作根目录（批次计划里的相对路径按它解析） */
  root: string;
  /** 批次期间，格式 YYYY-MM */
  period: string;
  /** 批次级统一抓取时刻（ISO8601） */
  fetchedAt: string;
};

/** 一个取数项跑完之后的统一结果。 */
export type DispatchResult = {
  system_id: string;
  report_id: string;
  report_name: string;
  source_system: string;
  script_id: string;
  script_version: number;
  /** 实际读到的 sheet 名 */
  sheet_name: string;
  /** 表头所在行号（1 基） */
  header_row: number;
  /** 识别到的列数 */
  column_count: number;
  /** 归一后的行 */
  rows: NormalizedRow[];
  /** 取数阶段被拒的格子 */
  rejected: RejectedCell[];
  /** 被跳过的行（空行 / 合计行） */
  skipped: Array<{ row_ref: string; reason: string }>;
};

/**
 * 跑一个取数项。
 *
 * 形态尚未落地时报 `ERR_PLAN_INVALID` 并写明是哪个形态 ——
 * 不静默跳过，也不假装取到了空集。
 */
export async function dispatchPlanItem(
  item: BatchPlanItem,
  context: DispatchContext,
): Promise<DispatchResult> {
  const base = {
    system_id: item.system_id,
    report_id: item.report_id,
    report_name: item.report_name,
    source_system: item.source_system,
    script_id: item.script_id,
    script_version: item.script_version,
  };
  const shared = {
    period: context.period,
    systemId: item.system_id,
    reportId: item.report_id,
    sourceSystem: item.source_system,
    reportName: item.report_name,
    scriptId: item.script_id,
    scriptVersion: item.script_version,
    filter: item.filter,
    filterDesc: item.filter_desc,
    fetchedAt: context.fetchedAt,
  };

  switch (item.adapter) {
    case "xlsx-drop": {
      if (!item.file) {
        throw new OpsError(
          "ERR_PLAN_ITEM_MISSING_FIELD",
          `取数项缺 file：${item.system_id}/${item.report_id}`,
          { system_id: item.system_id, report_id: item.report_id, field: "file" },
        );
      }
      const result = await readXlsxDrop({
        ...shared,
        file: path.resolve(context.root, item.file),
        sheet: item.sheet,
      });
      return {
        ...base,
        sheet_name: result.sheetName,
        header_row: result.headerRow,
        column_count: result.columns.length,
        rows: result.rows,
        rejected: result.rejected,
        skipped: result.skipped,
      };
    }
    case "http-report": {
      const result = await readHttpReport(shared);
      return {
        ...base,
        sheet_name: "(报表接口)",
        header_row: 0,
        column_count: new Set(result.rows.map((row) => row.metric)).size,
        rows: result.rows,
        rejected: result.rejected,
        skipped: [],
      };
    }
    case "sql-view": {
      const result = await readSqlView(shared);
      return {
        ...base,
        sheet_name: "(只读视图)",
        header_row: 0,
        column_count: new Set(result.rows.map((row) => row.metric)).size,
        rows: result.rows,
        rejected: result.rejected,
        skipped: [],
      };
    }
    case "cdp-snapshot": {
      // S4 可选：不可用时进待取清单（rows 空 + unavailable 标记），底表不写 0。
      const result = await readCdpSnapshotOptional({ ...shared, degradeOnUnavailable: true });
      const unavailable = (result as { unavailable?: boolean }).unavailable === true;
      return {
        ...base,
        sheet_name: "(页面快照)",
        header_row: 0,
        column_count: new Set(result.rows.map((row) => row.metric)).size,
        rows: result.rows,
        rejected: result.rejected,
        skipped: unavailable
          ? [{ row_ref: "-", reason: "S4 不可用，报表进待取清单（未写 0）" }]
          : [],
      };
    }
    default: {
      const unknown: never = item.adapter;
      throw new OpsError(
        "ERR_PLAN_INVALID",
        `未知取数形态：${String(unknown)}`,
        { system_id: item.system_id, report_id: item.report_id, adapter: String(unknown) },
      );
    }
  }
}
