/**
 * 来源戳齐备度校验（R4 / R5）与取数留痕行数核对。
 *
 * 三项硬检查，任一不过则整批不得标记为 done：
 *   1. 每格 provenance 逐字段非空率 = 100%；
 *   2. 留痕行数 = 底表行数，且按 system_id + report_id 分组逐组相等；
 *   3. 导出包（底表行 + 留痕行）不含患者可识别字段（按字段名扫描，命中即拒）。
 *
 * 依据：国家医疗保障局令第 2 号第二十一条 / 第二十五条 —— 底表须可被外部复查，
 * 机构对所报信息真实性负责，经办机构有权取得稽查审核与财务记账所需资料。
 */

import { OpsError } from "../core/errors.ts";
import type { NormalizedRow, Provenance } from "../core/types.ts";

/** 来源戳必须逐字段非空的九个元素。 */
export const PROVENANCE_FIELDS = [
  "adapter",
  "source_system",
  "report_name",
  "filter_desc",
  "row_ref",
  "col_ref",
  "fetched_at",
  "script_id",
  "script_version",
] as const satisfies ReadonlyArray<keyof Provenance>;

export type IncompleteCell = {
  /** 底表中的行序号（1 基） */
  seq: number;
  row_ref: string;
  col_ref: string;
  /** 缺失或空的字段名 */
  missing_fields: string[];
};

export type CountGroup = {
  system_id: string;
  report_id: string;
  bottom: number;
  trace: number;
  equal: boolean;
};

export type SensitiveHit = {
  /** 顶层对象序号（1 基） */
  seq: number;
  /** 字段路径，如 rows[0].住院号 */
  path: string;
  field: string;
  /** 命中原因 */
  rule: string;
};

export type VerifyResult = {
  ok: boolean;
  /** 是否允许批次进入 done；不齐备恒为 false。 */
  can_mark_done: boolean;
  completeness: {
    checked: number;
    filled: number;
    rate: number;
    incomplete_cells: IncompleteCell[];
  };
  counts: {
    bottom: number;
    trace: number;
    ok: boolean;
    groups: CountGroup[];
  };
  sensitive: {
    scanned_fields: number;
    hits: SensitiveHit[];
    ok: boolean;
  };
  issues: string[];
};

/** 字段名精确命中清单：短名（name / id）只按全等匹配，避免误伤 dept_name_raw / script_id。 */
const SENSITIVE_EXACT = new Set([
  "姓名", "患者姓名", "病人姓名", "身份证", "身份证号", "证件号", "证件号码",
  "手机号", "手机", "联系电话", "电话", "住院号", "住院流水号", "入院号",
  "床号", "床位号", "病案号", "病案首页号", "病历号", "患者编号", "门诊号",
  "就诊号", "医保号", "社保号",
  "name", "patientname", "patient", "id", "idcard", "idcardno", "idnumber",
  "idno", "phone", "mobile", "mobilephone", "telephone", "tel", "mrn",
  "bed", "bedno", "bednumber", "admissionno", "admissionnumber", "caseno",
  "medicalrecordno", "medicalrecordnumber", "patientno", "patientid",
  "visitno", "outpatientno", "insuranceid", "socialsecurityno",
]);

/** 长片段命中：覆盖带前后缀的别名（如 patient_name_2、患者住院号）。 */
const SENSITIVE_FRAGMENTS = [
  "身份证", "住院号", "病案号", "手机号", "证件号", "患者姓名", "病人姓名",
  "床号", "床位号", "门诊号", "医保号", "社保号", "患者编号",
  "patientname", "idcard", "idnumber", "mobilephone", "medicalrecord",
  "admissionno", "bedno", "patientid",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 空值判定：undefined / null / 空白串 / 非有限数字都算不齐备；0 是合法版本。 */
function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (typeof value === "number") return !Number.isFinite(value);
  return false;
}

function textOf(value: unknown): string {
  return isEmpty(value) ? "<缺失>" : String(value);
}

/** 字段名归一化：去空格与分隔符并转小写后匹配。 */
function matchSensitiveField(key: string): string | null {
  const norm = key.toLowerCase().replace(/[\s_\-]/g, "");
  if (SENSITIVE_EXACT.has(norm)) return `字段名=${key}`;
  for (const fragment of SENSITIVE_FRAGMENTS) {
    if (norm.includes(fragment)) return `字段名含=${fragment}`;
  }
  return null;
}

/** 递归扫描对象/数组的键名；只按字段名判定，不扫描值（避免 basis 长文本误伤）。 */
function scanSensitive(
  value: unknown,
  path: string,
  seq: number,
  hits: SensitiveHit[],
  counter: { fields: number },
  depth: number,
): void {
  if (depth > 12) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scanSensitive(item, `${path}[${index}]`, seq, hits, counter, depth + 1);
    });
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    counter.fields += 1;
    const rule = matchSensitiveField(key);
    if (rule) hits.push({ seq, path: `${path}.${key}`, field: key, rule });
    scanSensitive(child, `${path}.${key}`, seq, hits, counter, depth + 1);
  }
}

function groupKey(value: unknown): string {
  return isEmpty(value) ? "<缺失>" : String(value);
}

/**
 * 只收集结果、不抛错：供报告生成与「预计不能标 done」的预检使用。
 * 正式门禁请用 verifyProvenance。
 */
export function collectProvenanceResult(
  rows: NormalizedRow[],
  traceRows: unknown[],
  bottomRowsCount: number,
): VerifyResult {
  const issues: string[] = [];

  // 检查一：来源戳逐字段非空
  const incomplete_cells: IncompleteCell[] = [];
  const uniqueRefs = new Set<string>();
  rows.forEach((row, index) => {
    const provenance = row?.provenance as Record<string, unknown> | undefined;
    const missing_fields = PROVENANCE_FIELDS.filter((field) => isEmpty(provenance?.[field]));
    if (missing_fields.length === 0) return;
    const cell: IncompleteCell = {
      seq: index + 1,
      row_ref: textOf(provenance?.row_ref),
      col_ref: textOf(provenance?.col_ref),
      missing_fields: [...missing_fields],
    };
    incomplete_cells.push(cell);
    uniqueRefs.add(`${cell.row_ref}/${cell.col_ref}`);
  });
  const filled = rows.length - incomplete_cells.length;
  const rate = rows.length === 0 ? 1 : filled / rows.length;
  if (incomplete_cells.length > 0) {
    issues.push(
      `来源戳不齐备 ${incomplete_cells.length} 格（涉及 ${uniqueRefs.size} 个坐标）：${incomplete_cells
        .slice(0, 20)
        .map((cell) => `seq=${cell.seq} ${cell.row_ref}/${cell.col_ref} 缺[${cell.missing_fields.join("、")}]`)
        .join("；")}${incomplete_cells.length > 20 ? " …" : ""}`,
    );
  }

  // 检查二：留痕行数 = 底表行数，且分组逐组相等
  const bottomGroups = new Map<string, number>();
  for (const row of rows) {
    const key = `${groupKey(row?.system_id)}\u0000${groupKey(row?.report_id)}`;
    bottomGroups.set(key, (bottomGroups.get(key) ?? 0) + 1);
  }
  const traceGroups = new Map<string, number>();
  for (const item of traceRows) {
    const record = isRecord(item) ? item : {};
    const key = `${groupKey(record.system_id)}\u0000${groupKey(record.report_id)}`;
    traceGroups.set(key, (traceGroups.get(key) ?? 0) + 1);
  }
  const groupKeys = [...new Set([...bottomGroups.keys(), ...traceGroups.keys()])].sort();
  const groups: CountGroup[] = groupKeys.map((key) => {
    const [system_id = "<缺失>", report_id = "<缺失>"] = key.split("\u0000");
    const bottom = bottomGroups.get(key) ?? 0;
    const trace = traceGroups.get(key) ?? 0;
    return { system_id, report_id, bottom, trace, equal: bottom === trace };
  });
  const countsOk =
    traceRows.length === bottomRowsCount &&
    rows.length === bottomRowsCount &&
    groups.every((group) => group.equal);
  if (traceRows.length !== bottomRowsCount) {
    issues.push(`留痕行数 ${traceRows.length} ≠ 底表行数 ${bottomRowsCount}`);
  }
  if (rows.length !== bottomRowsCount) {
    issues.push(`送入校验的行数 ${rows.length} ≠ 底表行数 ${bottomRowsCount}`);
  }
  for (const group of groups.filter((entry) => !entry.equal)) {
    issues.push(
      `分组行数不一致：${group.system_id}/${group.report_id} 底表 ${group.bottom} 行，留痕 ${group.trace} 行`,
    );
  }

  // 检查三：患者可识别字段扫描
  const hits: SensitiveHit[] = [];
  const counter = { fields: 0 };
  scanSensitive(rows, "rows", 1, hits, counter, 0);
  scanSensitive(traceRows, "traceRows", 2, hits, counter, 0);
  const sensitiveOk = hits.length === 0;
  if (!sensitiveOk) {
    issues.push(
      `导出包命中患者可识别字段 ${hits.length} 处：${hits
        .slice(0, 20)
        .map((hit) => `${hit.path}（${hit.rule}）`)
        .join("；")}${hits.length > 20 ? " …" : ""}`,
    );
  }

  const ok = issues.length === 0;
  return {
    ok,
    can_mark_done: ok,
    completeness: { checked: rows.length, filled, rate, incomplete_cells },
    counts: { bottom: bottomRowsCount, trace: traceRows.length, ok: countsOk, groups },
    sensitive: { scanned_fields: counter.fields, hits, ok: sensitiveOk },
    issues,
  };
}

/** 是否允许批次进入 done；不齐备恒为 false。 */
export function canMarkDone(result: VerifyResult): boolean {
  return result.ok && result.can_mark_done;
}

/**
 * 齐备度门禁：三项检查任一不过即抛 ERR_PROVENANCE_INCOMPLETE，
 * 错误 detail 携带完整结果（含不齐备格清单与 blocks_done），阻止批次标 done。
 */
export function verifyProvenance(
  rows: NormalizedRow[],
  traceRows: unknown[],
  bottomRowsCount: number,
): VerifyResult {
  const result = collectProvenanceResult(rows, traceRows, bottomRowsCount);
  if (!result.ok) {
    throw new OpsError(
      "ERR_PROVENANCE_INCOMPLETE",
      `来源戳齐备度校验未通过，批次不得标 done：${result.issues.join(" | ")}`,
      {
        result,
        incomplete_cells: result.completeness.incomplete_cells,
        blocks_done: true,
      },
    );
  }
  return result;
}

/** 表格单元格转义，避免字段值里的竖线破坏 markdown 表格。 */
function mdCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}

/**
 * 齐备度报告内容：落 reports/provenance-audit.md（由调用方写盘）。
 * 含齐备率 / 分组行数对照 / 扫描到的敏感字段数 / 依据文号条款。
 */
export function provenanceAuditReport(result: VerifyResult): string {
  const lines: string[] = [];
  lines.push("# 来源戳齐备度审计报告");
  lines.push("");
  lines.push("## 一、齐备率");
  lines.push("");
  lines.push(`- 送检底表行数：${result.completeness.checked}`);
  lines.push(`- 来源戳逐字段非空格数：${result.completeness.filled}`);
  lines.push(`- 齐备率：${(result.completeness.rate * 100).toFixed(2)}%`);
  lines.push("- 不齐备格清单：");
  if (result.completeness.incomplete_cells.length === 0) {
    lines.push("  - 无");
  } else {
    for (const cell of result.completeness.incomplete_cells) {
      lines.push(
        `  - seq=${cell.seq} ${cell.row_ref}/${cell.col_ref} 缺字段：${cell.missing_fields.join("、")}`,
      );
    }
  }
  lines.push("");
  lines.push("## 二、分组行数对照（system_id + report_id）");
  lines.push("");
  lines.push("| 系统 | 报表 | 底表行数 | 留痕行数 | 是否一致 |");
  lines.push("|---|---|---:|---:|---|");
  if (result.counts.groups.length === 0) {
    lines.push("| （无分组） | （无分组） | 0 | 0 | 是 |");
  } else {
    for (const group of result.counts.groups) {
      lines.push(
        `| ${mdCell(group.system_id)} | ${mdCell(group.report_id)} | ${group.bottom} | ${group.trace} | ${
          group.equal ? "是" : "否"
        } |`,
      );
    }
  }
  lines.push("");
  lines.push(
    `合计：底表 ${result.counts.bottom} 行，留痕 ${result.counts.trace} 行，${
      result.counts.ok ? "一致" : "不一致"
    }。`,
  );
  lines.push("");
  lines.push("## 三、患者可识别字段扫描");
  lines.push("");
  lines.push(`- 扫描到的字段数：${result.sensitive.scanned_fields}`);
  lines.push(`- 扫描到的敏感字段数：${result.sensitive.hits.length}`);
  if (result.sensitive.hits.length === 0) {
    lines.push("  - 命中清单：无");
  } else {
    for (const hit of result.sensitive.hits) {
      lines.push(`  - ${hit.path}（${hit.rule}）`);
    }
  }
  lines.push("");
  lines.push("## 四、依据与结论");
  lines.push("");
  lines.push("- 依据文号与条款：");
  lines.push(
    "  - 国家医疗保障局令第 2 号第二十一条：定点医疗机构应按要求及时报送医疗保障基金结算清单等信息，并对其真实性负责。",
  );
  lines.push(
    "  - 国家医疗保障局令第 2 号第二十五条：经办机构有权掌握定点医疗机构运行管理情况，取得医保费用稽查审核、绩效考核和财务记账等所需信息数据资料。",
  );
  lines.push("- 结论：底表须可被外部复查留痕齐备、行数一致、无患者可识别字段方可标 done。");
  lines.push(
    `- 本次结论：${result.ok ? "通过" : `未通过（${result.issues.join("；")}）`}；是否允许标 done：${
      canMarkDone(result) ? "是" : "否"
    }。`,
  );
  lines.push("");
  return lines.join("\n");
}
