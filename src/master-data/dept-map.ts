/**
 * 科室主数据装载与绑定（R6 经验推断规则，待经管办确认映射表）。
 *
 * 三条纪律，改写自源产品 element-resolver 的歧义拒绝行为：
 *   1. dept_code 是唯一连接键；dept_name 只做展示与匹配辅助，永不作为连接键。
 *   2. 命中多个候选一律 ERR_AMBIGUOUS_DEPT 并列出**全部**候选，绝不按 0 或第一条猜。
 *   3. 绑不上的格子标「待确认」而不是填 0；本模块绝不改写 NormalizedRow.value。
 *
 * 生效期间按批次期间取当时的版本，避免用今天的科室表解释上月的数。
 * 本期撤销的科室，历史期数据仍按其生效区间绑定，并在未绑定清单里标注撤并区间。
 */

import { OpsError, type ErrCode } from "../core/errors.ts";
import type { NormalizedRow } from "../core/types.ts";
import { toHalfWidth } from "../mapping/normalize.ts";

/** 未绑定 / 歧义格在底表上的标记 —— 绝不填 0。 */
export const PENDING_MARK = "待确认";

/** 绑定覆盖率门槛（spec §5：≥95%）。 */
export const COVERAGE_THRESHOLD = 0.95;

/** 未写截止期间的科室，按「至今仍在用」处理。 */
const OPEN_ENDED = "9999-12";

/** HIS 科室主数据一条记录（期间格式 YYYY-MM）。 */
export type MasterDept = {
  dept_code: string;
  dept_name: string;
  effective_from: string;
  effective_to: string;
};

/** 归一后的主数据条目，同时是歧义清单里的候选形状。 */
export type DeptCandidate = {
  dept_code: string;
  dept_name: string;
  effective_from: string;
  effective_to: string;
};

/** 同一份主数据的归一索引。 */
export type DeptMap = {
  entries: DeptCandidate[];
  byCode: Map<string, DeptCandidate[]>;
  byName: Map<string, DeptCandidate[]>;
  /** 归一名称被多个不同 dept_code 占用时的冲突表：名称 → 全部编码 */
  conflicts: Map<string, string[]>;
  /** 同一编码的生效区间列表，用于标注跨期撤并 */
  intervals: Map<string, Array<{ from: string; to: string }>>;
};

/** 未绑定格：保留原值与定位点，标「待确认」。 */
export type UnboundEntry = {
  dept_code: string;
  dept_name_raw: string;
  row_ref: string;
  cell_mark: typeof PENDING_MARK;
  /** 原值原样保留，证明本模块没有把它改成 0 */
  value_kept: number;
  /** 系统性原因，如「科室编码缺失」「科室已撤销」 */
  note: string;
  /** 撤并区间说明（仅跨期撤并时有值） */
  merge_interval?: string;
};

/** 歧义格：列出全部候选（编码 + 名称 + 生效期间）。 */
export type AmbiguousEntry = {
  dept_code: string;
  dept_name_raw: string;
  row_ref: string;
  cell_mark: typeof PENDING_MARK;
  value_kept: number;
  candidates: DeptCandidate[];
  reason: string;
};

/** 四类计数与覆盖率。 */
export type CountSummary = {
  bound: number;
  unbound: number;
  multi: number;
  blank: number;
  total: number;
  coverage: number;
};

/** 绑定报告：四类计数 + 未绑定清单 + 歧义清单 + 告警。 */
export type BindResult = CountSummary & {
  unboundList: UnboundEntry[];
  ambiguousList: AmbiguousEntry[];
  bySystem: Record<string, CountSummary>;
  byReport: Record<string, CountSummary>;
  /** 覆盖率低于 95% 时给出中文告警行 */
  warning: string | null;
};

/** resolveDeptCode 的成功返回。 */
export type ResolvedDept = { dept_code: string };

/**
 * 科室别名等价组：组内第一个是归一后的规范名。
 * 依据：经验推断（domain/ 无科室主数据原文），由经管办确认；规则 R6 待确认映射表。
 */
const DEPT_ALIAS_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["内科", "内科门诊", "大内科"],
  ["外科", "外科门诊", "大外科"],
  ["儿科", "儿科门诊"],
  ["妇产科", "妇产科门诊"],
  ["急诊科", "急诊内科", "急诊外科"],
  ["心血管内科", "心内科"],
  ["呼吸与危重症医学科", "呼吸内科"],
  ["骨科", "骨科门诊"],
  ["眼科", "眼科门诊"],
  ["口腔科", "口腔科门诊"],
  ["皮肤科", "皮肤科门诊"],
  ["肿瘤科", "肿瘤内科", "肿瘤科门诊"],
];

/** 归一别名索引：别名 → 规范名。 */
const ALIAS_TO_CANON = new Map<string, string>();
for (const group of DEPT_ALIAS_GROUPS) {
  const canon = foldName(group[0] ?? "");
  for (const member of group) ALIAS_TO_CANON.set(foldName(member), canon);
}

/** 折叠空白与全半角。 */
function foldName(raw: string): string {
  return toHalfWidth(String(raw ?? "")).replace(/\s+/g, "").trim();
}

/** 名称归一：折叠空白 + 全半角互转 + 别名组映射。 */
export function normalizeDeptName(raw: string): string {
  const folded = foldName(raw);
  return ALIAS_TO_CANON.get(folded) ?? folded;
}

/** 编码归一：只折叠空白与全半角，绝不做别名映射。 */
export function normalizeDeptCode(raw: string): string {
  return foldName(raw);
}

/** 空计数。 */
function emptyCounts(): CountSummary {
  return { bound: 0, unbound: 0, multi: 0, blank: 0, total: 0, coverage: 1 };
}

/** 由四类计数算覆盖率；空批次按 100% 处理，避免空报触发假告警。 */
function withCoverage(counts: CountSummary): CountSummary {
  counts.coverage = counts.total === 0 ? 1 : counts.bound / counts.total;
  return counts;
}

/** 期间比较：YYYY-MM 字典序即可，空截止按 OPEN_ENDED。 */
function effectiveTo(entry: DeptCandidate): string {
  return entry.effective_to === "" ? OPEN_ENDED : entry.effective_to;
}

/** 某条主数据是否在指定期间生效。 */
export function isEffective(entry: DeptCandidate, period: string): boolean {
  const p = foldName(period);
  return entry.effective_from <= p && p <= effectiveTo(entry);
}

/** 按编码去重（同一编码的多版本只能算一个候选）。 */
function dedupeByCode(entries: DeptCandidate[]): DeptCandidate[] {
  const seen = new Set<string>();
  const out: DeptCandidate[] = [];
  for (const entry of entries) {
    if (seen.has(entry.dept_code)) continue;
    seen.add(entry.dept_code);
    out.push(entry);
  }
  return out;
}

/** 候选列表的人读文本：编码 + 名称 + 生效期间，一个不漏。 */
function formatCandidates(candidates: DeptCandidate[]): string {
  return candidates
    .map((c) => `${c.dept_code}（${c.dept_name}，${c.effective_from}~${effectiveTo(c)}）`)
    .join("；");
}

/** 构造歧义错误：稳定码 ERR_AMBIGUOUS_DEPT，detail 带全部候选。 */
function ambiguousError(
  rawCode: string,
  rawName: string,
  period: string,
  candidates: DeptCandidate[],
): OpsError {
  const code: ErrCode = "ERR_AMBIGUOUS_DEPT";
  const reason = `科室「${rawName || "（无名称）"}」在期间 ${period} 命中 ${candidates.length} 个编码：${formatCandidates(candidates)}，按规则不猜`;
  return new OpsError(code, reason, {
    raw_code: rawCode,
    raw_name: rawName,
    period,
    candidates: candidates.map((c) => ({
      dept_code: c.dept_code,
      dept_name: c.dept_name,
      effective_from: c.effective_from,
      effective_to: effectiveTo(c),
    })),
  });
}

/** 装载主数据：建立编码 / 归一名称双索引，并记录别名冲突与撤并区间。 */
export function loadMasterData(rows: MasterDept[]): DeptMap {
  const map: DeptMap = {
    entries: [],
    byCode: new Map(),
    byName: new Map(),
    conflicts: new Map(),
    intervals: new Map(),
  };

  for (const raw of rows) {
    const dept_code = normalizeDeptCode(raw.dept_code);
    const dept_name = normalizeDeptName(raw.dept_name);
    if (dept_code === "" || dept_name === "") continue;

    const entry: DeptCandidate = {
      dept_code,
      dept_name,
      effective_from: foldName(raw.effective_from),
      effective_to: foldName(raw.effective_to),
    };
    map.entries.push(entry);

    const codeList = map.byCode.get(dept_code) ?? [];
    codeList.push(entry);
    map.byCode.set(dept_code, codeList);

    const nameList = map.byName.get(dept_name) ?? [];
    nameList.push(entry);
    map.byName.set(dept_name, nameList);

    const spanList = map.intervals.get(dept_code) ?? [];
    spanList.push({ from: entry.effective_from, to: effectiveTo(entry) });
    map.intervals.set(dept_code, spanList);
  }

  // 别名冲突：同一归一名称被多个不同 dept_code 占用。
  for (const [name, entries] of map.byName) {
    const codes = [...new Set(entries.map((entry) => entry.dept_code))];
    if (codes.length > 1) map.conflicts.set(name, codes);
  }

  return map;
}

/**
 * 解析科室编码：编码优先且唯一；编码取不到时才用归一名称辅助。
 * 多匹配一律抛 ERR_AMBIGUOUS_DEPT 并列出全部候选；零匹配返回 null 进未绑定清单。
 */
export function resolveDeptCode(
  rawCode: string,
  rawName: string,
  map: DeptMap,
  period: string,
): ResolvedDept | null {
  const code = normalizeDeptCode(rawCode);
  const name = normalizeDeptName(rawName);

  // 编码是唯一连接键：命中生效版本就直接定案，名称不参与决策。
  if (code !== "") {
    const codeHits = dedupeByCode((map.byCode.get(code) ?? []).filter((e) => isEffective(e, period)));
    if (codeHits.length === 1) return { dept_code: code };
    if (codeHits.length > 1) throw ambiguousError(rawCode, rawName, period, codeHits);
    // 编码存在但不生效（撤并 / 尚未启用）→ 落到名称辅助路径；仍取不到就返回 null。
  }

  const nameHits = name === "" ? [] : dedupeByCode((map.byName.get(name) ?? []).filter((e) => isEffective(e, period)));
  // 别名冲突的编码即使名称索引没返回，也要一并列入候选，不能漏报。
  const conflictHits = dedupeByCode(
    (map.conflicts.get(name) ?? []).flatMap((c) => map.byCode.get(c) ?? []).filter((e) => isEffective(e, period)),
  );
  const candidates = dedupeByCode([...nameHits, ...conflictHits]);

  if (candidates.length === 1) return { dept_code: (candidates[0] as DeptCandidate).dept_code };
  if (candidates.length > 1) throw ambiguousError(rawCode, rawName, period, candidates);
  return null;
}

/** 撤并区间说明：取该编码在本期之前最近一段已结束的生效区间。 */
function mergeIntervalNote(code: string, map: DeptMap, period: string): string | undefined {
  const spans = map.intervals.get(code) ?? [];
  const ended = spans.filter((span) => span.to < period).sort((a, b) => (a.to < b.to ? 1 : -1));
  const last = ended[0];
  if (!last) return undefined;
  return `科室 ${code} 已于 ${last.to} 撤销；撤并区间 ${last.from}~${last.to}，本期 ${period} 无生效版本，历史期数据保留`;
}

/** 绑定一批 NormalizedRow。歧义被就地收进清单，不中断同批其他格。 */
export function bindDepartments(rows: NormalizedRow[], map: DeptMap, period: string): BindResult {
  const overall = withCoverage(emptyCounts());
  const result: BindResult = {
    ...overall,
    unboundList: [],
    ambiguousList: [],
    bySystem: {},
    byReport: {},
    warning: null,
  };

  for (const row of rows) {
    overall.total += 1;
    const systemKey = row.system_id || "（未知系统）";
    const reportKey = row.report_id || "（未知报表）";
    const bySystem = result.bySystem[systemKey] ?? withCoverage(emptyCounts());
    const byReport = result.byReport[reportKey] ?? withCoverage(emptyCounts());
    bySystem.total += 1;
    byReport.total += 1;
    result.bySystem[systemKey] = bySystem;
    result.byReport[reportKey] = byReport;

    const code = normalizeDeptCode(row.dept_code);
    if (code === "") {
      overall.blank += 1;
      bySystem.blank += 1;
      byReport.blank += 1;
      result.unboundList.push({
        dept_code: "",
        dept_name_raw: row.dept_name_raw,
        row_ref: row.provenance.row_ref,
        cell_mark: PENDING_MARK,
        value_kept: row.value,
        note: "科室编码缺失，标待确认不填 0",
      });
      continue;
    }

    try {
      const resolved = resolveDeptCode(row.dept_code, row.dept_name_raw, map, period);
      if (resolved) {
        overall.bound += 1;
        bySystem.bound += 1;
        byReport.bound += 1;
        continue;
      }
      overall.unbound += 1;
      bySystem.unbound += 1;
      byReport.unbound += 1;
      const merge = mergeIntervalNote(code, map, period);
      result.unboundList.push({
        dept_code: code,
        dept_name_raw: row.dept_name_raw,
        row_ref: row.provenance.row_ref,
        cell_mark: PENDING_MARK,
        value_kept: row.value,
        note: merge ? "科室在本期无生效版本（跨期撤并）" : "主数据中取不到该科室，标待确认不填 0",
        ...(merge ? { merge_interval: merge } : {}),
      });
    } catch (error) {
      if (!(error instanceof OpsError) || error.code !== "ERR_AMBIGUOUS_DEPT") throw error;
      overall.multi += 1;
      bySystem.multi += 1;
      byReport.multi += 1;
      const detailCandidates = Array.isArray(error.detail.candidates)
        ? (error.detail.candidates as DeptCandidate[])
        : [];
      result.ambiguousList.push({
        dept_code: code,
        dept_name_raw: row.dept_name_raw,
        row_ref: row.provenance.row_ref,
        cell_mark: PENDING_MARK,
        value_kept: row.value,
        candidates: detailCandidates,
        reason: error.message,
      });
    }
  }

  withCoverage(overall);
  for (const counts of Object.values(result.bySystem)) withCoverage(counts);
  for (const counts of Object.values(result.byReport)) withCoverage(counts);
  result.bound = overall.bound;
  result.unbound = overall.unbound;
  result.multi = overall.multi;
  result.blank = overall.blank;
  result.total = overall.total;
  result.coverage = overall.coverage;

  if (overall.coverage < COVERAGE_THRESHOLD) {
    result.warning = `科室主数据绑定覆盖率 ${(overall.coverage * 100).toFixed(2)}% 低于 ${(COVERAGE_THRESHOLD * 100).toFixed(0)}% 门槛；未绑定 ${overall.unbound + overall.blank} 格、歧义 ${overall.multi} 格已写入待确认清单，未填 0`;
  }
  return result;
}
