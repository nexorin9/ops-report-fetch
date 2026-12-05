/**
 * 取数形态 S1：报表查询接口（POST + Basic 认证）。
 *
 * 端点 / 字段规范见 spec.md §2：
 *   POST {report_base_url}/api/v1/reports/query
 *   请求体 {period, report_id, dept_scope, page}
 *   响应体 {rows:[{dept_code, dept_name, metric, value, unit, row_ref?, col_ref?}], total, page}
 * 金额以带千分位字符串返回，必须显式解析；解析失败落到被拒格，不按 0 填数。
 *
 * 凭据只从 process.env 读（input 上的同名可选字段供测试替身显式传入），
 * 任何错误信息只列键名，不回显 user / password / Authorization 值。
 */

import { OpsError } from "../core/errors.ts";
import { httpRequest } from "../core/http-client.ts";
import type { NormalizedRow, RejectedCell } from "../core/types.ts";
import { stampRow } from "../provenance/stamp.ts";
import { parseAmount } from "./xlsx-drop.ts";

/** 三种读形态共用的结果形状。 */
export type AdapterOutcome = {
  /** 成功归一的行 */
  rows: NormalizedRow[];
  /** 取数阶段被拒的格子（不进底表，但留下定位点） */
  rejected: RejectedCell[];
  /** 实际取到的页数 */
  pages: number;
};

export type HttpReportInput = {
  period: string;
  systemId: string;
  reportId: string;
  sourceSystem: string;
  reportName: string;
  scriptId: string;
  scriptVersion: number;
  filter: Record<string, string>;
  filterDesc: string;
  /** 批次级统一抓取时刻（ISO8601） */
  fetchedAt: string;
  /** 缺省取 process.env.REPORT_BASE_URL */
  baseUrl?: string;
  /** 缺省取 process.env.REPORT_SYS_USER */
  user?: string;
  /** 缺省取 process.env.REPORT_SYS_PASSWORD */
  password?: string;
  /** fetch 替身，仅测试数据层使用 */
  fetchImpl?: typeof fetch;
};

type ReportRow = {
  dept_code?: string;
  dept_name?: string;
  metric?: string;
  value?: string | number;
  unit?: string;
  row_ref?: string;
  col_ref?: string;
};

type QueryResponse = {
  rows: ReportRow[];
  total: number;
  page?: number;
};

/** 分页硬上限：服务端一直给同一页时防止死循环。 */
const MAX_PAGES = 10000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 响应给了非空坐标就用响应值，否则按行序 / 指标名回退。 */
function coordinate(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
}

/** 把上游异常补上「已取页数 / 失败页码」，保持 code 不变。 */
function withPageContext(error: unknown, fetchedPages: number, page: number, total: number): OpsError {
  const base =
    error instanceof OpsError
      ? error
      : new OpsError("ERR_HTTP_5XX", error instanceof Error ? error.message : String(error));
  return new OpsError(
    base.code,
    `${base.message}（已取 ${fetchedPages} 页，失败页 ${page}，total=${total}）`,
    { ...base.detail, fetched_pages: fetchedPages, failed_page: page, total },
  );
}

/** 单页请求 + 响应解析；解析失败统一 ERR_HTTP_5XX，message 写明「不可解析」。 */
async function fetchPage(
  input: HttpReportInput,
  endpoint: string,
  authorization: string,
  deptScope: string,
  page: number,
): Promise<QueryResponse> {
  const response = await httpRequest(
    endpoint,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: authorization,
      },
      body: JSON.stringify({
        period: input.period,
        report_id: input.reportId,
        dept_scope: deptScope,
        page,
      }),
    },
    { fetchImpl: input.fetchImpl },
  );

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new OpsError("ERR_HTTP_5XX", `响应体不可解析（读取失败）：${endpoint}`, {
      url: endpoint,
      page,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OpsError("ERR_HTTP_5XX", `响应体不可解析（JSON 解析失败）：${endpoint}`, {
      url: endpoint,
      page,
    });
  }

  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.rows) ||
    typeof parsed.total !== "number" ||
    !Number.isFinite(parsed.total) ||
    parsed.total < 0
  ) {
    throw new OpsError("ERR_HTTP_5XX", `响应体不可解析（缺少 rows/total）：${endpoint}`, {
      url: endpoint,
      page,
    });
  }

  const rows: ReportRow[] = [];
  for (const item of parsed.rows) {
    if (!isRecord(item)) continue;
    rows.push({
      dept_code: typeof item.dept_code === "string" ? item.dept_code : undefined,
      dept_name: typeof item.dept_name === "string" ? item.dept_name : undefined,
      metric: typeof item.metric === "string" ? item.metric : undefined,
      value: typeof item.value === "string" || typeof item.value === "number" ? item.value : undefined,
      unit: typeof item.unit === "string" ? item.unit : undefined,
      row_ref: typeof item.row_ref === "string" ? item.row_ref : undefined,
      col_ref: typeof item.col_ref === "string" ? item.col_ref : undefined,
    });
  }
  return { rows, total: parsed.total, page: typeof parsed.page === "number" ? parsed.page : page };
}

/**
 * 读取报表接口：按 total 取完全部分页，任何一页失败都显式抛错并带页码，不静默截断。
 */
export async function readHttpReport(input: HttpReportInput): Promise<AdapterOutcome> {
  const baseUrl = (input.baseUrl ?? process.env.REPORT_BASE_URL ?? "").replace(/\/+$/, "");
  const user = input.user ?? process.env.REPORT_SYS_USER ?? "";
  const password = input.password ?? process.env.REPORT_SYS_PASSWORD ?? "";

  const missing: string[] = [];
  if (baseUrl === "") missing.push("REPORT_BASE_URL");
  if (user === "") missing.push("REPORT_SYS_USER");
  if (password === "") missing.push("REPORT_SYS_PASSWORD");
  if (missing.length > 0) {
    throw new OpsError(
      "ERR_MISSING_CREDENTIAL",
      `报表接口凭据/地址缺失，请设置环境变量：${missing.join("、")}`,
      { missing_keys: missing },
    );
  }

  const endpoint = `${baseUrl}/api/v1/reports/query`;
  const authorization = `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
  const deptScope = input.filter.dept_scope ?? input.filter.dept ?? "ALL";

  const rows: NormalizedRow[] = [];
  const rejected: RejectedCell[] = [];
  let page = 1;
  let fetchedPages = 0;
  let total = 0;
  let seenRows = 0;

  while (true) {
    let body: QueryResponse;
    try {
      body = await fetchPage(input, endpoint, authorization, deptScope, page);
    } catch (error) {
      throw withPageContext(error, fetchedPages, page, total);
    }
    total = body.total;

    for (const item of body.rows) {
      seenRows += 1;
      const deptCode = (item.dept_code ?? "").trim();
      const deptName = (item.dept_name ?? "").trim();
      const metric = (item.metric ?? "").trim();
      const unit = (item.unit ?? "").trim();
      const rowRef = coordinate(item.row_ref, `R${seenRows}`);
      const colRef = coordinate(item.col_ref, `C-${metric === "" ? "metric" : metric}`);

      if (deptCode === "") {
        rejected.push({
          code: "ERR_MISSING_DEPT_CODE",
          reason: `缺少科室编码：第 ${seenRows} 行无 dept_code，无法绑定 HIS 科室主数据`,
          row_ref: rowRef,
          col_ref: colRef,
          metric,
          dept_code: "",
          dept_name_raw: deptName,
        });
        continue;
      }

      let value: number;
      try {
        value = parseAmount(String(item.value ?? ""));
      } catch (error) {
        rejected.push({
          code: "ERR_PARSE_AMOUNT",
          reason: `金额不可解析：「${String(item.value ?? "")}」${error instanceof Error ? `（${error.message}）` : ""}`,
          row_ref: rowRef,
          col_ref: colRef,
          metric,
          dept_code: deptCode,
          dept_name_raw: deptName,
        });
        continue;
      }

      if (unit === "") {
        rejected.push({
          code: "ERR_MISSING_UNIT",
          reason: `缺少单位：第 ${seenRows} 行「${metric}」未给 unit`,
          row_ref: rowRef,
          col_ref: colRef,
          metric,
          dept_code: deptCode,
          dept_name_raw: deptName,
        });
        continue;
      }

      rows.push({
        period: input.period,
        system_id: input.systemId,
        report_id: input.reportId,
        dept_code: deptCode,
        dept_name_raw: deptName,
        metric,
        value,
        unit,
        filter: input.filter,
        provenance: stampRow({
          adapter: "http-report",
          sourceSystem: input.sourceSystem,
          reportName: input.reportName,
          filterDesc: input.filterDesc,
          rowRef,
          colRef,
          fetchedAt: input.fetchedAt,
          scriptId: input.scriptId,
          scriptVersion: input.scriptVersion,
        }),
      });
    }

    fetchedPages += 1;
    if (seenRows >= total) break;
    if (body.rows.length === 0) {
      throw new OpsError(
        "ERR_HTTP_5XX",
        `分页提前结束：total=${total}，已取 ${seenRows} 行 / ${fetchedPages} 页，第 ${page} 页返回空集`,
        { url: endpoint, fetched_pages: fetchedPages, failed_page: page, total, seen_rows: seenRows },
      );
    }
    if (page >= MAX_PAGES) {
      throw new OpsError("ERR_HTTP_5XX", `分页超过上限 ${MAX_PAGES} 页：${endpoint}`, {
        url: endpoint,
        fetched_pages: fetchedPages,
        total,
      });
    }
    page += 1;
  }

  return { rows, rejected, pages: fetchedPages };
}
