/**
 * 勾稽恒等式：R1 14 类费用落位 + R2 金额合计恒等式。
 *
 * 依据：domain/dictionaries/医保结算清单字段规范.md §1 医疗收费信息 98 项
 * （国家医保局《医疗保障基金结算清单填写规范》医保办发〔2021〕34 号修订版）。
 * 分区名与数量逐字对齐官方原文，不自造分区名。
 *
 * R2 不平只报告差额与逐类金额，**绝不把差额塞进「其他」强行归平**。
 * 负数冲红（红字）按原值参与求和，不视为异常。
 */

import { OpsError, type ErrCode } from "../core/errors.ts";
import type { NormalizedRow } from "../core/types.ts";
import { BASELINE_ENTRIES } from "./aliases.ts";
import { parseHeader, toHalfWidth } from "./normalize.ts";

/**
 * 14 类费用分区名 —— 逐字对齐医保办发〔2021〕34 号 §1 医疗收费信息 98 项。
 * 顺序与规范原文一致：床位/诊察/检查/化验/治疗/手术/护理/卫生材料/西药/中药饮片/中成药/一般诊疗/挂号/其他。
 */
export const SETTLEMENT_CLASSES: readonly [
  "床位", "诊察", "检查", "化验", "治疗", "手术", "护理",
  "卫生材料", "西药", "中药饮片", "中成药", "一般诊疗", "挂号", "其他",
] = [
  "床位", "诊察", "检查", "化验", "治疗", "手术", "护理",
  "卫生材料", "西药", "中药饮片", "中成药", "一般诊疗", "挂号", "其他",
];

/** R2 容差 0.01 元。 */
export const BALANCE_TOLERANCE = 0.01;

/** 金额合计行标记：这些 metric 是参照值，不参与 14 类落位。 */
const TOTAL_LABELS = new Set(["金额合计", "合计", "收入合计", "总金额", "总计", "金额总计"]);

/** 未映射列（抛 ERR_UNMAPPED_CLASS 时作为 detail 与 anomalies 的内容）。 */
export type UnmappedEntry = {
  metric: string;
  count: number;
  amount: number;
  row_refs: string[];
};

/**
 * 勾稽异常条目。code 取自 ERR_CODES（稳定契约）；
 * RECONCILE_DIFF 是本模块内的差额标签 —— ERR_CODES 无对应常量，故只作异常标记，
 * 绝不用它构造 OpsError。
 */
export type AnomalyEntry = {
  code: ErrCode | "RECONCILE_DIFF";
  kind: "unmapped_class" | "balance_diff";
  metric: string;
  count: number;
  amount: number;
  reason: string;
};

/** 勾稽结果。 */
export type ReconcileResult = {
  /** 14 类逐类金额，未出现的分区为 0 */
  classes: Record<string, number>;
  /** 14 类之和 */
  sum: number;
  /** 金额合计（参照值） */
  total: number;
  balanced: boolean;
  /** total - sum；正数表示合计多于分区之和，负数表示分区之和超出合计 */
  diff: number;
  anomalies: AnomalyEntry[];
};

/** metric → 分区 映射，来源于经管办确认的基线（BASELINE_ENTRIES）。 */
const CLASS_BY_METRIC = new Map<string, string>();
for (const entry of BASELINE_ENTRIES) {
  if (!(SETTLEMENT_CLASSES as readonly string[]).includes(entry.canonical)) continue;
  CLASS_BY_METRIC.set(fold(entry.metric), entry.canonical);
  CLASS_BY_METRIC.set(fold(entry.canonical), entry.canonical);
}
// 院内报表偶尔直接用「分区名 + 费」的裸写法，按同一规则兜底，不新增分区名。
for (const name of SETTLEMENT_CLASSES) CLASS_BY_METRIC.set(fold(`${name}费`), name);

/** 折叠表头：全半角 + 空白，再取 parseHeader 的主干。 */
function fold(raw: string): string {
  return toHalfWidth(String(raw ?? "")).replace(/\s+/g, "").trim();
}

function stem(raw: string): string {
  return parseHeader(raw).stem;
}

/** 金额保留两位，避免二进制浮点尾差干扰展示。 */
function money(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 初始化 14 类全零分区。 */
function emptyClasses(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of SETTLEMENT_CLASSES) out[name] = 0;
  return out;
}

/** R1：分类集合 ⊆ 14 类；未映射抛 ERR_UNMAPPED_CLASS 并列出列名与出现次数。 */
function assertMapped(rows: NormalizedRow[]): void {
  const unmapped = new Map<string, UnmappedEntry>();
  for (const row of rows) {
    const metric = String(row.metric ?? "");
    if (TOTAL_LABELS.has(fold(metric))) continue;
    const key = stem(metric);
    if (key !== "" && CLASS_BY_METRIC.has(key)) continue;
    const label = metric === "" ? "（空列名）" : metric;
    const found = unmapped.get(label) ?? { metric: label, count: 0, amount: 0, row_refs: [] };
    found.count += 1;
    found.amount = money(found.amount + row.value);
    if (row.provenance?.row_ref) found.row_refs.push(row.provenance.row_ref);
    unmapped.set(label, found);
  }
  if (unmapped.size === 0) return;
  const list = [...unmapped.values()];
  const text = list.map((item) => `「${item.metric}」出现 ${item.count} 次`).join("；");
  throw new OpsError(
    "ERR_UNMAPPED_CLASS",
    `底表收入列未落到医保结算清单 14 类费用分区：${text}，未落位者列待确认`,
    { unmapped: list, allowed: [...SETTLEMENT_CLASSES] },
  );
}

/**
 * 执行 R1 + R2 勾稽。
 * R1 失败抛 ERR_UNMAPPED_CLASS；R2 不平不抛错，而是返回 balanced=false、
 * diff 与逐类金额，差额不归入任何分区（尤其不塞进「其他」）。
 */
export function reconcile(rows: NormalizedRow[]): ReconcileResult {
  assertMapped(rows);

  const classes = emptyClasses();
  let explicitTotal = 0;
  let hasExplicitTotal = false;
  let allValues = 0;

  for (const row of rows) {
    allValues += row.value;
    const metric = String(row.metric ?? "");
    if (TOTAL_LABELS.has(fold(metric))) {
      explicitTotal += row.value;
      hasExplicitTotal = true;
      continue;
    }
    const name = CLASS_BY_METRIC.get(stem(metric));
    if (name === undefined) continue; // assertMapped 已拦住，这里只做防御
    classes[name] = money(classes[name]! + row.value);
  }

  const sum = money(SETTLEMENT_CLASSES.reduce((acc, name) => acc + (classes[name] ?? 0), 0));
  // 有「金额合计」行时以它为参照值；没有时以全部行值之和为参照值。
  const total = money(hasExplicitTotal ? explicitTotal : allValues);
  const diff = money(total - sum);
  const balanced = Math.abs(diff) <= BALANCE_TOLERANCE + 1e-9;

  const anomalies: AnomalyEntry[] = [];
  if (!balanced) {
    const classesText = SETTLEMENT_CLASSES.map((name) => `${name}=${money(classes[name] ?? 0)}`).join("、");
    anomalies.push({
      code: "RECONCILE_DIFF",
      kind: "balance_diff",
      metric: "金额合计",
      count: 1,
      amount: diff,
      reason:
        `14 类之和 ${sum} 与金额合计 ${total} 相差 ${diff} 元（${classesText}）；差额未归入任何分区，按规则不强行归平，待财务科确认`,
    });
  }

  return { classes, sum, total, balanced, diff, anomalies };
}
