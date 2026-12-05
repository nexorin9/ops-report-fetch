/**
 * 取数留痕与底表联动：按底表顺序逐行写留痕，每行带行序号、完整来源戳与内容哈希；
 * 顶层带批次级元信息（批次号 / 期间 / 运行时刻 / 清单版本 / 工具版本 / 各形态用时 /
 * 各形态行数 / 失败格数 / 降级标记）。留痕是内审与医保检查时的「可取得、可复核」凭证。
 *
 * 体积纪律：每行只存复算哈希所需的最小字段 + 来源戳，
 * 不重复存 basis 长文本、filter 描述或科室名称等底表已有内容。
 */

import { Buffer } from "node:buffer";

import type { NormalizedRow, Provenance } from "../core/types.ts";
import { contentHash } from "./stamp.ts";

export type TraceBuildPayload = {
  batch: string;
  period: string;
  generated_at: string;
  rows: NormalizedRow[];
  /** 口径清单版本 */
  glossaryVersion?: string;
  /** 工具版本，如 { "his-ops.dept-income": 1 } */
  toolVersions?: Record<string, string | number>;
  /** 各形态用时（毫秒），如 { "xlsx-drop": 120 } */
  durations?: Record<string, number>;
  /** 取数阶段失败格数 */
  failedCells?: number;
  /** 批次是否降级（模型不可达等） */
  degraded?: boolean;
};

export type TraceRow = {
  seq: number;
  period: string;
  system_id: string;
  report_id: string;
  dept_code: string;
  metric: string;
  value: number;
  unit: string;
  content_hash: string;
  provenance: Provenance;
};

export type TraceDoc = {
  batch: string;
  period: string;
  generated_at: string;
  row_count: number;
  glossary_version: string;
  tool_versions: Record<string, string | number>;
  durations_ms: Record<string, number>;
  row_counts_by_adapter: Record<string, number>;
  failed_cells: number;
  degraded: boolean;
  rows: TraceRow[];
};

export type BackReferenceResult = {
  ok: boolean;
  detail: string;
};

/** 按底表顺序构造留痕；行序即 seq，不重排、不抽样。 */
export function buildTrace(payload: TraceBuildPayload): TraceDoc {
  const rowCountsByAdapter: Record<string, number> = {};
  const rows: TraceRow[] = payload.rows.map((row, index) => {
    const adapter = row.provenance?.adapter ?? "<缺失>";
    rowCountsByAdapter[adapter] = (rowCountsByAdapter[adapter] ?? 0) + 1;
    return {
      seq: index + 1,
      period: row.period,
      system_id: row.system_id,
      report_id: row.report_id,
      dept_code: row.dept_code,
      metric: row.metric,
      value: row.value,
      unit: row.unit,
      content_hash: contentHash(row),
      provenance: row.provenance,
    };
  });

  return {
    batch: payload.batch,
    period: payload.period,
    generated_at: payload.generated_at,
    row_count: rows.length,
    glossary_version: payload.glossaryVersion ?? "",
    tool_versions: { ...(payload.toolVersions ?? {}) },
    durations_ms: { ...(payload.durations ?? {}) },
    row_counts_by_adapter: rowCountsByAdapter,
    failed_cells: payload.failedCells ?? 0,
    degraded: payload.degraded ?? false,
    rows,
  };
}

/** 留痕行数严格等于底表行数（行计数字段与实际行数都要相等）。 */
export function verifyTraceCounts(trace: TraceDoc, rowCount: number): boolean {
  return (
    Array.isArray(trace.rows) &&
    trace.row_count === rowCount &&
    trace.rows.length === rowCount
  );
}

/**
 * 从留痕任取一行（第一条坐标可解析者）回指底表原始行：
 * 解析 row_ref 的 R<n> 行号，按行号 + col_ref 在底表中找对应行，
 * 并核对内容哈希一致。坐标是降级占位符 R? / C? 时跳过（不可回指）。
 */
export function sampleBackReference(trace: TraceDoc, rows: NormalizedRow[]): BackReferenceResult {
  const sample = trace.rows.find(
    (row) => /^R\d+$/.test(row.provenance?.row_ref ?? "") && /^[A-Z]+\d+$/.test(row.provenance?.col_ref ?? ""),
  );
  if (!sample) {
    return { ok: false, detail: "留痕中无可回指的坐标（全部为降级占位符）" };
  }

  const parsed = /^R(\d+)$/.exec(sample.provenance.row_ref);
  const rowNumber = parsed?.[1] === undefined ? -1 : Number(parsed[1]);
  if (!Number.isInteger(rowNumber) || rowNumber < 1) {
    return { ok: false, detail: `row_ref 行号非法：${sample.provenance.row_ref}` };
  }

  const originalIndex = rows.findIndex((row) => {
    const ref = row.provenance?.row_ref;
    const match = typeof ref === "string" ? /^R(\d+)$/.exec(ref) : null;
    return (
      match !== null &&
      Number(match[1]) === rowNumber &&
      row.provenance?.col_ref === sample.provenance.col_ref
    );
  });
  if (originalIndex < 0) {
    return {
      ok: false,
      detail: `row_ref=R${rowNumber} / col_ref=${sample.provenance.col_ref} 在底表中不存在`,
    };
  }

  const original = rows[originalIndex];
  if (!original || contentHash(original) !== sample.content_hash) {
    return {
      ok: false,
      detail: `R${rowNumber}/${sample.provenance.col_ref} 命中底表 seq=${originalIndex + 1}，但内容哈希不一致`,
    };
  }

  return {
    ok: true,
    detail: `R${rowNumber}/${sample.provenance.col_ref} 命中底表 seq=${originalIndex + 1}（${original.system_id}/${original.report_id} ${original.dept_code}），内容哈希一致`,
  };
}

/** 留痕序列化后的字节数，用于体积阈值检查（JSON 与落盘内容一致）。 */
export function traceSize(trace: TraceDoc): number {
  return Buffer.byteLength(JSON.stringify(trace), "utf8");
}
