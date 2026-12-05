/**
 * 来源戳：为每一格金额打上「这个数从哪来」的凭证。
 *
 * 改写自源产品 `src/helpers.ts` 的 `snapshot` / `snapshotText` 面 ——
 * 那套快照的关键不是打印格式，而是**每个片段都带一个可回指的稳定 ref**（`[ref=N]`）。
 * 本产品把同一件事下沉到金额格：财务科拿着 row_ref / col_ref 就能回到原始行列复核。
 *
 * 坐标约定：
 *   row_ref = R17    Excel 行号（1 基，含原始行号，合计行也在内）
 *   col_ref = C3     列字母 + 列名所在行号（1 基）
 * 二者合起来定位到「原始表里那一个格子」。
 */

import { createHash } from "node:crypto";

import { OpsError } from "../core/errors.ts";
import type { AdapterName, NormalizedRow, Provenance } from "../core/types.ts";

export type StampInput = {
  adapter: AdapterName;
  sourceSystem: string;
  reportName: string;
  filterDesc: string;
  rowRef: string;
  colRef: string;
  fetchedAt: string;
  scriptId: string;
  scriptVersion: number;
};

/** 生成来源戳。 */
export function stampRow(input: StampInput): Provenance {
  return {
    adapter: input.adapter,
    source_system: input.sourceSystem,
    report_name: input.reportName,
    filter_desc: input.filterDesc,
    row_ref: input.rowRef,
    col_ref: input.colRef,
    fetched_at: input.fetchedAt,
    script_id: input.scriptId,
    script_version: input.scriptVersion,
  };
}

/**
 * 内容哈希：对 (期间, 系统, 报表, 科室编码, 指标, 金额) 取 sha256。
 * 用于重复导入比对与续跑时判断「这一格是不是已经取过」；
 * **哈希只落留痕，不参与金额计算**。
 */
export function contentHash(row: NormalizedRow): string {
  return contentHashFrom([
    row.period,
    row.system_id,
    row.report_id,
    row.dept_code,
    row.metric,
    row.value,
  ]);
}

/**
 * 泛化内容哈希：把任意「字符串 / 数字」片段按稳定顺序拼成 sha256。
 * 供留痕（含批次级元信息）复用，保证与 contentHash 同一套算法；
 * 约定片段内不含分隔符 `|`，否则会与相邻片段混淆。
 */
export function contentHashFrom(parts: ReadonlyArray<string | number>): string {
  const payload = parts.map((part) => String(part)).join("|");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** ISO8601 带时区：形如 2026-11-20T09:00:00+08:00 / 2026-11-20T01:00:00.000Z。 */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * 批次级起跑时刻：同批只调用一次并把结果传给每个 stampRow 的 fetchedAt，
 * 避免同一批内逐格取 now() 造成时刻漂移。
 * - 传 Date：取其 ISO8601 表示；
 * - 传 ISO8601 带时区字符串：原样保留（含 +08:00 偏移，便于院内复核）；
 * - 传其他可解析字符串：归一为 ISO8601（UTC）；
 * - 不传：取当前时刻（调用方应在批次入口冻结一次）。
 */
export function batchFetchedAt(anchor?: Date | string): string {
  if (anchor === undefined) return new Date().toISOString();
  if (typeof anchor === "string") {
    const text = anchor.trim();
    if (ISO_WITH_ZONE.test(text) && !Number.isNaN(Date.parse(text))) return text;
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  } else if (!Number.isNaN(anchor.getTime())) {
    return anchor.toISOString();
  }
  throw new OpsError("ERR_PROVENANCE_INCOMPLETE", `无法解析批次起跑时刻：${String(anchor)}`, {
    field: "fetched_at",
  });
}

/** 缺坐标降级：用稳定占位符代替空串，既不破坏「非空」，又能一眼看出不可回指。 */
export const DEGRADED_ROW_REF = "R?";
export const DEGRADED_COL_REF = "C?";

/** 盖章结果：provenance 恒定完整；degraded_fields 非空表示坐标是占位符。 */
export type DegradedStamp = {
  provenance: Provenance;
  /** 被降级的字段名，如 ["row_ref"]；空数组表示未降级。 */
  degraded_fields: Array<"row_ref" | "col_ref">;
};

/**
 * 带降级标记的盖章：缺 row_ref / col_ref 的形态（不支持坐标的响应、页面快照等）
 * 用占位符落戳，并把缺失字段列在 degraded_fields 中供留痕与齐备度报告统计。
 * 与 stampRow 的差别仅在「允许坐标缺省 + 返回降级清单」，其余字段语义一致。
 */
export function stampRowDegraded(input: Omit<StampInput, "rowRef" | "colRef"> & {
  rowRef?: string;
  colRef?: string;
}): DegradedStamp {
  const degraded_fields: Array<"row_ref" | "col_ref"> = [];
  const rowRef = input.rowRef?.trim();
  const colRef = input.colRef?.trim();
  if (!rowRef) degraded_fields.push("row_ref");
  if (!colRef) degraded_fields.push("col_ref");
  return {
    provenance: stampRow({
      ...input,
      rowRef: rowRef || DEGRADED_ROW_REF,
      colRef: colRef || DEGRADED_COL_REF,
    }),
    degraded_fields,
  };
}

/** 两枚来源戳是否等价（逐字段比对，用于幂等盖章）。 */
function sameProvenance(left: Provenance, right: Provenance): boolean {
  return (
    left.adapter === right.adapter &&
    left.source_system === right.source_system &&
    left.report_name === right.report_name &&
    left.filter_desc === right.filter_desc &&
    left.row_ref === right.row_ref &&
    left.col_ref === right.col_ref &&
    left.fetched_at === right.fetched_at &&
    left.script_id === right.script_id &&
    left.script_version === right.script_version
  );
}

/**
 * 幂等盖章：一行已有等价来源戳时原样返回（同一对象），不叠加第二枚戳；
 * 口径或坐标变化时只替换 provenance 字段，不复制出重复键。
 */
export function stampRowOnce(row: NormalizedRow, input: StampInput): NormalizedRow {
  const next = stampRow(input);
  return sameProvenance(row.provenance, next) ? row : { ...row, provenance: next };
}
