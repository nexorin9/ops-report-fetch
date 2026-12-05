/**
 * 取数形态 S2：只读视图 / SQL。
 *
 * 端点 / 字段规范见 spec.md §2：
 *   只读视图 V_OPS_DEPT_INCOME(period, dept_code, dept_name, metric, value, unit)
 *   凭据位 $HIS_DB_DSN / $HIS_DB_USER / $HIS_DB_PASSWORD，NLS_LANG 必须 UTF-8
 *
 * 纪律：
 *   1. 源码里出现的**可执行 SQL 只有 SELECT**，只读取数，绝不写回；
 *   2. 查询一律参数化绑定，不拼字符串；
 *   3. 视图字段改名 / 视图不存在 / 权限不足 / 乱码 / 超时都要报可定位信息，
 *      不静默返回空集（空集会让月度底表少一块却看不出来）。
 *
 * 本模块不绑定具体驱动：默认实现按需加载 oracledb；测试通过 queryImpl / metaImpl
 * 注入替身。注入只出现在测试数据层，正式路径走真实协议。
 */

import { OpsError } from "../core/errors.ts";
import type { NormalizedRow, RejectedCell } from "../core/types.ts";
import { stampRow } from "../provenance/stamp.ts";
import { parseAmount } from "./xlsx-drop.ts";
import type { AdapterOutcome } from "./http-report.ts";

/** 只读视图名。 */
export const VIEW_NAME = "V_OPS_DEPT_INCOME";
/** 期望列集合（顺序即视图定义顺序）。 */
export const EXPECTED_COLUMNS = [
  "period",
  "dept_code",
  "dept_name",
  "metric",
  "value",
  "unit",
] as const;
/** 会话字符集强制 UTF-8。 */
export const NLS_LANG_UTF8 = "AMERICAN_AMERICA.UTF8";
/** 默认查询超时（毫秒）。 */
const DEFAULT_DB_TIMEOUT_MS = 20000;
/** 驱动包名按需解析，不进静态 import 图。 */
const ORACLE_DRIVER = "oracledb";

/** 只读查询 SQL：仅 SELECT + 绑定占位符。 */
const VIEW_SQL =
  "SELECT period, dept_code, dept_name, metric, value, unit FROM V_OPS_DEPT_INCOME " +
  "WHERE period = :period AND (:dept_scope IS NULL OR dept_code = :dept_scope)";
/** 视图元数据 SQL：仅 SELECT，读系统目录。 */
const META_SQL = "SELECT column_name FROM user_tab_columns WHERE table_name = :view";

export type SqlViewInput = {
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
  /** 缺省取 process.env.HIS_DB_DSN */
  dsn?: string;
  /** 缺省取 process.env.HIS_DB_USER */
  user?: string;
  /** 缺省取 process.env.HIS_DB_PASSWORD */
  password?: string;
  /** 超时毫秒数，缺省 20000 */
  timeoutMs?: number;
  /** 查询替身，仅测试数据层使用 */
  queryImpl?: SqlViewQueryImpl;
  /** 视图元数据替身，仅测试数据层使用 */
  metaImpl?: SqlViewMetaImpl;
};

export type SqlViewQueryParams = {
  /** 只读 SELECT 语句 */
  sql: string;
  /** 参数化绑定值 */
  binds: Record<string, unknown>;
  /** 连接串（已脱敏副本不得用于重连） */
  dsn: string;
  user: string;
  /** 强制 UTF-8 的会话字符集 */
  nlsLang: string;
  timeoutMs: number;
};

export type SqlViewQueryResult = {
  rows: Array<Record<string, unknown>>;
};

export type SqlViewQueryImpl = (params: SqlViewQueryParams) => Promise<SqlViewQueryResult>;

export type SqlViewMetaParams = {
  view: string;
  dsn: string;
  user: string;
  nlsLang: string;
  timeoutMs: number;
};

export type SqlViewMetaResult = {
  exists: boolean;
  readable: boolean;
  columns: string[];
};

export type SqlViewMetaImpl = (params: SqlViewMetaParams) => Promise<SqlViewMetaResult>;

/** 驱动最小契约：只用到连接、取元数据、执行只读查询、释放连接。 */
type OracleConnection = {
  execute: (
    sql: string,
    binds: Record<string, unknown>,
  ) => Promise<{ rows?: Array<Record<string, unknown> | unknown[]>; metaData?: Array<{ name: string }> }>;
  release: () => Promise<void>;
};

type OracleDriver = {
  getConnection: (config: {
    user: string;
    password: string;
    connectString: string;
  }) => Promise<OracleConnection>;
};

/** 连接串/异常文案脱敏：凭据只进环境变量，不进错误与日志。 */
function redact(text: string): string {
  return String(text ?? "")
    .replace(/(\/\/[^:/\s]+):([^@\s]+)@/g, "$1:<已脱敏>@")
    .replace(/\b(password|passwd|pwd|token|key)\s*=\s*[^\s&,;]+/gi, "$1=<已脱敏>")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <已脱敏>");
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

/** 把底层驱动异常归类为可定位的稳定码错误。 */
function classifyDbError(error: unknown, view: string, stage: "meta" | "query"): OpsError {
  if (error instanceof OpsError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const message = redact(raw).slice(0, 200);
  const detail = { view, stage, reason: message };

  if (/timeout|timed ?out|超时/i.test(message)) {
    return new OpsError("ERR_DB_TIMEOUT", `只读视图查询超时：${view}（${message}）`, detail);
  }
  if (/ORA-01017|invalid username|invalid password|认证失败/i.test(message)) {
    return new OpsError("ERR_DB_AUTH", `只读账号认证失败：${view}（${message}）`, detail);
  }
  if (/ORA-00942|table or view does not exist|视图不存在/i.test(message)) {
    return new OpsError("ERR_VIEW_NOT_FOUND", `只读视图不存在：${view}（${message}）`, detail);
  }
  if (/ORA-01031|insufficient privileges|权限不足/i.test(message)) {
    const code = stage === "meta" ? "ERR_NO_PERMISSION" : "ERR_DB_PERMISSION";
    return new OpsError(code, `只读视图权限不足：${view}（${message}）`, detail);
  }
  if (/ORA-00904|invalid identifier|列名无效/i.test(message)) {
    return new OpsError("ERR_VIEW_COLUMN_RENAMED", `只读视图字段改名：${view}（${message}）`, detail);
  }
  return new OpsError("ERR_DB_CONNECT", `只读视图连接失败：${view}（${message}）`, detail);
}

/** 给注入实现或真实驱动套一层超时，避免永久挂起。 */
async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  view: string,
  stage: "meta" | "query",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new OpsError("ERR_DB_TIMEOUT", `只读视图查询超时：${view}（超过 ${timeoutMs}ms）`, {
              view,
              stage,
              timeout_ms: timeoutMs,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 按需加载驱动；未安装时报可定位的 ERR_DB_CONNECT，不假装取到空集。 */
async function loadDriver(): Promise<OracleDriver> {
  try {
    return (await import(ORACLE_DRIVER)) as OracleDriver;
  } catch {
    throw new OpsError("ERR_DB_CONNECT", "未安装 Oracle 驱动，无法连接只读视图", {
      view: VIEW_NAME,
      driver: ORACLE_DRIVER,
    });
  }
}

/** 把驱动返回的列对象/数组统一成记录。 */
function rowsToRecords(
  rows: Array<Record<string, unknown> | unknown[]> | undefined,
  metaData: Array<{ name: string }> | undefined,
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const row of rows ?? []) {
    if (!Array.isArray(row)) {
      result.push(row);
      continue;
    }
    const record: Record<string, unknown> = {};
    row.forEach((value, index) => {
      const name = metaData?.[index]?.name ?? `C${index + 1}`;
      record[name] = value;
    });
    result.push(record);
  }
  return result;
}

/** 默认元数据实现：读系统目录确认视图存在与列集合。 */
async function defaultMetaImpl(params: SqlViewMetaParams): Promise<SqlViewMetaResult> {
  const driver = await loadDriver();
  const connection = await driver.getConnection({
    user: params.user,
    password: process.env.HIS_DB_PASSWORD ?? "",
    connectString: params.dsn,
  });
  try {
    const result = await connection.execute(META_SQL, { view: VIEW_NAME });
    const columns = rowsToRecords(result.rows, result.metaData)
      .map((row) => text(row.COLUMN_NAME ?? row.column_name).trim())
      .filter((name) => name !== "");
    return { exists: true, readable: true, columns };
  } finally {
    await connection.release();
  }
}

/** 默认查询实现：参数化绑定执行只读 SELECT。 */
async function defaultQueryImpl(params: SqlViewQueryParams): Promise<SqlViewQueryResult> {
  const driver = await loadDriver();
  const connection = await driver.getConnection({
    user: params.user,
    password: process.env.HIS_DB_PASSWORD ?? "",
    connectString: params.dsn,
  });
  try {
    const result = await connection.execute(params.sql, params.binds);
    return { rows: rowsToRecords(result.rows, result.metaData) };
  } finally {
    await connection.release();
  }
}

/** 发现替换字符即报 ERR_ENCODING_NOT_UTF8，并指出字段与行序。 */
function assertUtf8(value: string, field: string, rowIndex: number, view: string): void {
  if (value.includes("\uFFFD")) {
    throw new OpsError(
      "ERR_ENCODING_NOT_UTF8",
      `只读视图返回非 UTF-8 乱码：${view} 第 ${rowIndex} 行字段 ${field} 含替换字符 U+FFFD`,
      { view, field, row: rowIndex },
    );
  }
}

type SourceRow = {
  period: string;
  deptCode: string;
  deptName: string;
  metric: string;
  rawValue: unknown;
  unit: string;
};

/** 读取只读视图：元数据校验 → 参数化查询 → 稳定排序 → 归一。 */
export async function readSqlView(input: SqlViewInput): Promise<AdapterOutcome> {
  const dsn = input.dsn ?? process.env.HIS_DB_DSN ?? "";
  const user = input.user ?? process.env.HIS_DB_USER ?? "";
  const password = input.password ?? process.env.HIS_DB_PASSWORD ?? "";

  const missing: string[] = [];
  if (dsn === "") missing.push("HIS_DB_DSN");
  if (user === "") missing.push("HIS_DB_USER");
  if (password === "") missing.push("HIS_DB_PASSWORD");
  if (missing.length > 0) {
    throw new OpsError(
      "ERR_MISSING_CREDENTIAL",
      `只读视图凭据/连接串缺失，请设置环境变量：${missing.join("、")}`,
      { missing_keys: missing },
    );
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_DB_TIMEOUT_MS;
  const safeDsn = redact(dsn);
  const deptScope = input.filter.dept_scope ?? input.filter.dept ?? "ALL";
  const binds: Record<string, unknown> = {
    period: input.period,
    dept_scope: deptScope === "ALL" ? null : deptScope,
  };

  const previousNls = process.env.NLS_LANG;
  process.env.NLS_LANG = NLS_LANG_UTF8;
  try {
    // 1) 视图元数据校验：改名 / 不存在 / 无权限都在查询前拦住。
    let meta: SqlViewMetaResult;
    try {
      meta = await withTimeout(
        (input.metaImpl ?? defaultMetaImpl)({
          view: VIEW_NAME,
          dsn: safeDsn,
          user,
          nlsLang: NLS_LANG_UTF8,
          timeoutMs,
        }),
        timeoutMs,
        VIEW_NAME,
        "meta",
      );
    } catch (error) {
      throw classifyDbError(error, VIEW_NAME, "meta");
    }

    if (!meta.exists) {
      throw new OpsError("ERR_VIEW_NOT_FOUND", `只读视图不存在：${VIEW_NAME}`, {
        view: VIEW_NAME,
        dsn: safeDsn,
      });
    }
    if (!meta.readable) {
      throw new OpsError("ERR_NO_PERMISSION", `只读视图无读取权限：${VIEW_NAME}`, {
        view: VIEW_NAME,
        dsn: safeDsn,
        missing_columns: [...EXPECTED_COLUMNS],
      });
    }
    const seenColumns = meta.columns.map((column) => text(column).trim());
    const renamed = EXPECTED_COLUMNS.filter((column) => !seenColumns.includes(column));
    if (renamed.length > 0) {
      throw new OpsError(
        "ERR_VIEW_COLUMN_RENAMED",
        `只读视图字段改名：${VIEW_NAME} 缺少列 ${renamed.join("、")}；已见列 ${seenColumns.join("、")}`,
        { view: VIEW_NAME, missing_columns: renamed, seen_columns: seenColumns },
      );
    }

    // 2) 参数化只读查询。
    let queryResult: SqlViewQueryResult;
    try {
      queryResult = await withTimeout(
        (input.queryImpl ?? defaultQueryImpl)({
          sql: VIEW_SQL,
          binds,
          dsn: safeDsn,
          user,
          nlsLang: NLS_LANG_UTF8,
          timeoutMs,
        }),
        timeoutMs,
        VIEW_NAME,
        "query",
      );
    } catch (error) {
      throw classifyDbError(error, VIEW_NAME, "query");
    }

    // 3) 编码校验：先逐字段扫 U+FFFD，再做任何归一。
    const sourceRows: SourceRow[] = [];
    queryResult.rows.forEach((record, index) => {
      const rowIndex = index + 1;
      const period = text(record.period);
      const deptCode = text(record.dept_code);
      const deptName = text(record.dept_name);
      const metric = text(record.metric);
      const unit = text(record.unit);
      assertUtf8(period, "period", rowIndex, VIEW_NAME);
      assertUtf8(deptCode, "dept_code", rowIndex, VIEW_NAME);
      assertUtf8(deptName, "dept_name", rowIndex, VIEW_NAME);
      assertUtf8(metric, "metric", rowIndex, VIEW_NAME);
      assertUtf8(unit, "unit", rowIndex, VIEW_NAME);
      if (typeof record.value === "string") {
        assertUtf8(record.value, "value", rowIndex, VIEW_NAME);
      }
      sourceRows.push({ period, deptCode, deptName, metric, rawValue: record.value, unit });
    });

    // 4) 稳定排序：period + dept_code + metric。
    sourceRows.sort(
      (a, b) =>
        a.period.localeCompare(b.period) ||
        a.deptCode.localeCompare(b.deptCode) ||
        a.metric.localeCompare(b.metric),
    );

    const rows: NormalizedRow[] = [];
    const rejected: RejectedCell[] = [];
    sourceRows.forEach((source, index) => {
      const rowRef = `R${index + 1}`;
      const colRef = `C-${source.metric}`;

      if (source.deptCode.trim() === "") {
        rejected.push({
          code: "ERR_MISSING_DEPT_CODE",
          reason: `缺少科室编码：结果集第 ${index + 1} 行无 dept_code，无法绑定 HIS 科室主数据`,
          row_ref: rowRef,
          col_ref: colRef,
          metric: source.metric,
          dept_code: "",
          dept_name_raw: source.deptName,
        });
        return;
      }

      let value: number;
      try {
        value = parseAmount(text(source.rawValue));
      } catch (error) {
        rejected.push({
          code: "ERR_PARSE_AMOUNT",
          reason: `金额不可解析：「${text(source.rawValue)}」${error instanceof Error ? `（${error.message}）` : ""}`,
          row_ref: rowRef,
          col_ref: colRef,
          metric: source.metric,
          dept_code: source.deptCode.trim(),
          dept_name_raw: source.deptName,
        });
        return;
      }

      if (source.unit.trim() === "") {
        rejected.push({
          code: "ERR_MISSING_UNIT",
          reason: `缺少单位：结果集第 ${index + 1} 行「${source.metric}」未给 unit`,
          row_ref: rowRef,
          col_ref: colRef,
          metric: source.metric,
          dept_code: source.deptCode.trim(),
          dept_name_raw: source.deptName,
        });
        return;
      }

      rows.push({
        period: input.period,
        system_id: input.systemId,
        report_id: input.reportId,
        dept_code: source.deptCode.trim(),
        dept_name_raw: source.deptName.trim(),
        metric: source.metric,
        value,
        unit: source.unit.trim(),
        filter: input.filter,
        provenance: stampRow({
          adapter: "sql-view",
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
    });

    return { rows, rejected, pages: 1 };
  } finally {
    if (previousNls === undefined) delete process.env.NLS_LANG;
    else process.env.NLS_LANG = previousNls;
  }
}
