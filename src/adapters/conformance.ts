/**
 * 三形态一致性：同一份口径矩阵分别走 S1（接口）/ S2（视图）/ S3（文件），
 * 产出的 NormalizedRow 必须逐字段相等 —— 换来源不改下游。
 *
 * 比对忽略键序（对象字面量的书写顺序），并按「显式白名单」剔除运行期字段：
 *   provenance.fetched_at / script_version（批次运行期决定）
 *   provenance.adapter / row_ref / col_ref（每种形态的坐标体系不同，按形态约定生成）
 * 其余业务字段与来源描述字段一律参与比对，差异必须为 0。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import type { NormalizedRow } from "../core/types.ts";
import { readXlsxDrop } from "./xlsx-drop.ts";
import type { XlsxDropInput } from "./xlsx-drop.ts";
import { readHttpReport } from "./http-report.ts";
import type { HttpReportInput } from "./http-report.ts";
import { readSqlView, EXPECTED_COLUMNS } from "./sql-view.ts";
import type { SqlViewInput } from "./sql-view.ts";

/** 不参与语义等价比对的运行期字段白名单。 */
export const IGNORED_COMPARE_FIELDS = [
  "provenance.fetched_at",
  "provenance.script_version",
  "provenance.adapter",
  "provenance.row_ref",
  "provenance.col_ref",
] as const;

const IGNORED = new Set<string>(IGNORED_COMPARE_FIELDS);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLE = path.resolve(HERE, "..", "..", "tests", "samples", "2026-10-dept-income.xlsx");
const DEFAULT_SHEET = "科室收入表";
const PAGE_SIZE = 2;

export type FieldDiff = {
  path: string;
  left: string;
  right: string;
};

export type ConformanceSeed = {
  period: string;
  systemId: string;
  reportId: string;
  sourceSystem: string;
  reportName: string;
  scriptId: string;
  scriptVersion: number;
  filter: Record<string, string>;
  filterDesc: string;
  fetchedAt: string;
  /** S3 文件来源，缺省用竖切样例 */
  xlsxFile?: string;
  /** S3 sheet 名 */
  sheet?: string;
  /** 同一份规范数据 */
  rows: Array<{
    dept_code: string;
    dept_name: string;
    metric: string;
    value: number | string;
    unit: string;
    row_ref?: string;
    col_ref?: string;
  }>;
};

export type FailureMatrixEntry = {
  adapter: "http-report" | "sql-view" | "xlsx-drop" | "cdp-snapshot";
  scenario: string;
  code: string;
};

export type ConformanceReport = {
  /** 三路行数 */
  row_counts: { s1: number; s2: number; s3: number };
  /** 字段差异数（必须为 0） */
  field_diffs: number;
  /** 差异明细 */
  diffs: FieldDiff[];
  /** 不参与比对的运行期字段 */
  ignored_fields: string[];
  /** 各形态失败路径覆盖表（可执行用例在 tests/adapters.test.ts） */
  failure_matrix: FailureMatrixEntry[];
  equal: boolean;
};

/** 稳定序列化：对象键排序，避免键序差异被当成差异。 */
function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "<缺失>";
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([key, child]) => `${key}:${stableJson(child)}`).join(",")}}`;
  }
  return String(value);
}

/** 行按业务键排序后比，消除形态间结果集顺序差异。 */
function businessKey(row: NormalizedRow): string {
  return [
    row.period,
    row.system_id,
    row.report_id,
    row.dept_code,
    row.metric,
    String(row.value),
    row.unit,
    row.dept_name_raw,
    stableJson(row.filter),
  ].join("|");
}

/** 把一行摊平成「字段路径 → 稳定值」，键序不影响结果。 */
function flattenRow(row: NormalizedRow): Map<string, string> {
  const flat = new Map<string, string>();
  for (const [key, value] of Object.entries(row)) {
    if (key === "provenance") continue;
    flat.set(key, stableJson(value));
  }
  for (const [key, value] of Object.entries(row.provenance)) {
    flat.set(`provenance.${key}`, stableJson(value));
  }
  return flat;
}

/** 逐字段相等断言：忽略键序与显式白名单字段，返回全部差异。 */
export function sameNormalizedRows(
  a: NormalizedRow[],
  b: NormalizedRow[],
): { equal: boolean; diffs: string[] } {
  const diffs: string[] = [];
  if (a.length !== b.length) {
    diffs.push(`行数不等：left=${a.length}, right=${b.length}`);
  }

  const leftRows = [...a].sort((x, y) => businessKey(x).localeCompare(businessKey(y)));
  const rightRows = [...b].sort((x, y) => businessKey(x).localeCompare(businessKey(y)));
  const limit = Math.min(leftRows.length, rightRows.length);

  for (let index = 0; index < limit; index += 1) {
    const leftRow = leftRows[index];
    const rightRow = rightRows[index];
    if (!leftRow || !rightRow) continue;
    const left = flattenRow(leftRow);
    const right = flattenRow(rightRow);
    const fields = new Set([...left.keys(), ...right.keys()]);
    for (const field of fields) {
      if (IGNORED.has(field)) continue;
      const leftValue = left.get(field) ?? "<缺失>";
      const rightValue = right.get(field) ?? "<缺失>";
      if (leftValue !== rightValue) {
        diffs.push(`行${index + 1} 字段 ${field}：left=${leftValue}，right=${rightValue}`);
      }
    }
  }

  return { equal: diffs.length === 0, diffs };
}

/** 金额转带千分位字符串，用于验证 S1/S2 必须显式解析而不是直接吞数字。 */
function toThousands(value: number | string): string {
  const flat = String(value).trim();
  const parts = flat.split(".");
  const integer = parts[0] ?? "0";
  const decimals = parts[1];
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return decimals === undefined ? grouped : `${grouped}.${decimals}`;
}

/** 构造同一份规范数据的三形态输入（替身只在测试数据层出现）。 */
export function buildConformanceInputs(seed: ConformanceSeed): { s1: HttpReportInput; s2: SqlViewInput; s3: XlsxDropInput } {
  const base = {
    period: seed.period,
    systemId: seed.systemId,
    reportId: seed.reportId,
    sourceSystem: seed.sourceSystem,
    reportName: seed.reportName,
    scriptId: seed.scriptId,
    scriptVersion: seed.scriptVersion,
    filter: seed.filter,
    filterDesc: seed.filterDesc,
    fetchedAt: seed.fetchedAt,
  };

  const pageCount = Math.max(1, Math.ceil(seed.rows.length / PAGE_SIZE));
  const s1: HttpReportInput = {
    ...base,
    baseUrl: "https://report.test",
    user: "conformance-user",
    password: "conformance-password",
    fetchImpl: async (_url, init) => {
      let page = 1;
      try {
        const body = JSON.parse(String(init?.body ?? "{}")) as { page?: number };
        if (typeof body.page === "number") page = body.page;
      } catch {
        page = 1;
      }
      const offset = (page - 1) * PAGE_SIZE;
      const pageRows = seed.rows.slice(offset, offset + PAGE_SIZE).map((row) => ({
        dept_code: row.dept_code,
        dept_name: row.dept_name,
        metric: row.metric,
        value: toThousands(row.value),
        unit: row.unit,
        row_ref: row.row_ref,
        col_ref: row.col_ref,
      }));
      return new Response(
        JSON.stringify({ rows: pageRows, total: seed.rows.length, page, pages: pageCount }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  };

  const s2: SqlViewInput = {
    ...base,
    dsn: "conformance-dsn",
    user: "conformance-user",
    password: "conformance-password",
    metaImpl: async () => ({ exists: true, readable: true, columns: [...EXPECTED_COLUMNS] }),
    queryImpl: async () => ({
      rows: seed.rows.map((row) => ({
        period: seed.period,
        dept_code: row.dept_code,
        dept_name: row.dept_name,
        metric: row.metric,
        value: toThousands(row.value),
        unit: row.unit,
      })),
    }),
  };

  const s3: XlsxDropInput = {
    ...base,
    file: seed.xlsxFile ?? DEFAULT_SAMPLE,
    sheet: seed.sheet ?? DEFAULT_SHEET,
  };

  return { s1, s2, s3 };
}

/** 失败路径矩阵：可执行用例见 tests/adapters.test.ts，此处只做覆盖汇总。 */
function buildFailureMatrix(): FailureMatrixEntry[] {
  return [
    { adapter: "http-report", scenario: "连不上", code: "ERR_HTTP_5XX" },
    { adapter: "http-report", scenario: "超时", code: "ERR_HTTP_TIMEOUT" },
    { adapter: "http-report", scenario: "401/403/404", code: "ERR_HTTP_401" },
    { adapter: "http-report", scenario: "5xx", code: "ERR_HTTP_5XX" },
    { adapter: "http-report", scenario: "缺科室编码", code: "ERR_MISSING_DEPT_CODE" },
    { adapter: "http-report", scenario: "金额不可解析", code: "ERR_PARSE_AMOUNT" },
    { adapter: "http-report", scenario: "响应不可解析", code: "ERR_HTTP_5XX" },
    { adapter: "http-report", scenario: "分页中途失败", code: "ERR_HTTP_5XX" },
    { adapter: "sql-view", scenario: "连不上", code: "ERR_DB_CONNECT" },
    { adapter: "sql-view", scenario: "认证失败", code: "ERR_DB_AUTH" },
    { adapter: "sql-view", scenario: "无读取权限", code: "ERR_NO_PERMISSION" },
    { adapter: "sql-view", scenario: "视图字段改名", code: "ERR_VIEW_COLUMN_RENAMED" },
    { adapter: "sql-view", scenario: "非 UTF-8 乱码", code: "ERR_ENCODING_NOT_UTF8" },
    { adapter: "sql-view", scenario: "查询超时", code: "ERR_DB_TIMEOUT" },
    { adapter: "xlsx-drop", scenario: "文件不存在", code: "ERR_FILE_NOT_FOUND" },
    { adapter: "xlsx-drop", scenario: "缺列", code: "ERR_MISSING_COLUMN" },
    { adapter: "xlsx-drop", scenario: "编码错", code: "ERR_ENCODING" },
    { adapter: "xlsx-drop", scenario: "金额不可解析", code: "ERR_PARSE_AMOUNT" },
    { adapter: "cdp-snapshot", scenario: "会话失效", code: "ERR_CDP_SESSION_EXPIRED" },
    { adapter: "cdp-snapshot", scenario: "元素歧义", code: "ERR_AMBIGUOUS_COLUMN" },
    { adapter: "cdp-snapshot", scenario: "元素零匹配", code: "ERR_ELEMENT_NOT_FOUND" },
    { adapter: "cdp-snapshot", scenario: "DOM 改版", code: "ERR_SNAPSHOT_STALE" },
  ];
}

/**
 * 跑三路一致性 + 失败路径矩阵汇总。
 * 三路串行执行（正式跑批纪律：同一批次内 adapter 串行，状态库写互斥）。
 */
export async function runConformance(): Promise<{
  s1: Awaited<ReturnType<typeof readHttpReport>>;
  s2: Awaited<ReturnType<typeof readSqlView>>;
  s3: Awaited<ReturnType<typeof readXlsxDrop>>;
  report: ConformanceReport;
}> {
  const base = {
    period: "2026-10",
    systemId: "his-ops",
    reportId: "dept-income",
    sourceSystem: "HIS 运营模块",
    reportName: "科室收入表",
    scriptId: "his-ops.dept-income",
    scriptVersion: 1,
    filter: { period: "2026-10", dept: "ALL", level: "dept" },
    filterDesc: "期间=2026-10；科室级别=全部科室",
    fetchedAt: "2026-11-20T09:00:00+08:00",
  };

  const canonical = await readXlsxDrop({
    ...base,
    file: DEFAULT_SAMPLE,
    sheet: DEFAULT_SHEET,
  });
  const seed: ConformanceSeed = {
    ...base,
    xlsxFile: DEFAULT_SAMPLE,
    sheet: DEFAULT_SHEET,
    rows: canonical.rows.map((row) => ({
      dept_code: row.dept_code,
      dept_name: row.dept_name_raw,
      metric: row.metric,
      value: row.value,
      unit: row.unit,
      row_ref: row.provenance.row_ref,
      col_ref: row.provenance.col_ref,
    })),
  };

  const inputs = buildConformanceInputs(seed);
  const s1 = await readHttpReport(inputs.s1);
  const s2 = await readSqlView(inputs.s2);
  const s3 = await readXlsxDrop(inputs.s3);

  const pairs = [
    { pair: "s1-s2", result: sameNormalizedRows(s1.rows, s2.rows) },
    { pair: "s1-s3", result: sameNormalizedRows(s1.rows, s3.rows) },
    { pair: "s2-s3", result: sameNormalizedRows(s2.rows, s3.rows) },
  ];
  const diffs: FieldDiff[] = [];
  for (const item of pairs) {
    for (const diff of item.result.diffs) {
      diffs.push({ path: `${item.pair} · ${diff}`, left: "", right: "" });
    }
  }

  return {
    s1,
    s2,
    s3,
    report: {
      row_counts: { s1: s1.rows.length, s2: s2.rows.length, s3: s3.rows.length },
      field_diffs: diffs.length,
      diffs,
      ignored_fields: [...IGNORED_COMPARE_FIELDS],
      failure_matrix: buildFailureMatrix(),
      equal: diffs.length === 0,
    },
  };
}
