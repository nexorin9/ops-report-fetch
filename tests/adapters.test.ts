/**
 * 正式对接层验证：S1 报表接口 / S2 只读视图 / S4 页面快照 + 三形态一致性。
 *
 * 纪律：
 *   1. 只用 node:test，替身只在 tests/ 数据层出现；
 *   2. 断言稳定错误码（code 是契约，message 只给人看）；
 *   3. 任何失败都必须显式报错，绝不静默取空、绝不按 0 填数；
 *   4. 凭据只从 env 读，错误文案不得回显凭据值。
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { OpsError } from "../src/core/errors.ts";
import { httpRequest, mapHttpStatus } from "../src/core/http-client.ts";
import { readHttpReport } from "../src/adapters/http-report.ts";
import type { HttpReportInput } from "../src/adapters/http-report.ts";
import { readSqlView, EXPECTED_COLUMNS } from "../src/adapters/sql-view.ts";
import type { SqlViewInput, SqlViewMetaResult } from "../src/adapters/sql-view.ts";
import { readCdpSnapshot, readCdpSnapshotOptional } from "../src/adapters/cdp-snapshot.ts";
import type { CdpSnapshotInput } from "../src/adapters/cdp-snapshot.ts";
import { runConformance, sameNormalizedRows } from "../src/adapters/conformance.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FETCHED_AT = "2026-11-20T09:00:00+08:00";

const BASE = {
  period: "2026-10",
  systemId: "his-ops",
  reportId: "dept-income",
  sourceSystem: "HIS 运营模块",
  reportName: "科室收入表",
  scriptId: "his-ops.dept-income",
  scriptVersion: 1,
  filter: { period: "2026-10", dept: "ALL", level: "dept" },
  filterDesc: "期间=2026-10；科室级别=全部科室",
  fetchedAt: FETCHED_AT,
};

const HTTP_CRED = { baseUrl: "https://report.test", user: "svc-user", password: "svc-password" };
const DB_CRED = { dsn: "his-ro", user: "ro-user", password: "ro-password" };
const CDP_ENDPOINT = "wss://cdp.test/devtools/page/1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function expectError(code: string, fn: () => Promise<unknown>): Promise<OpsError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof OpsError, `应为 OpsError，实际：${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`期望抛出 ${code}，但调用成功返回`);
}

function httpInput(fetchImpl: typeof fetch): HttpReportInput {
  return { ...BASE, ...HTTP_CRED, fetchImpl };
}

function sqlInput(
  metaImpl: NonNullable<SqlViewInput["metaImpl"]>,
  queryImpl: NonNullable<SqlViewInput["queryImpl"]>,
): SqlViewInput {
  return { ...BASE, ...DB_CRED, metaImpl, queryImpl };
}

const META_OK: SqlViewMetaResult = { exists: true, readable: true, columns: [...EXPECTED_COLUMNS] };

function makeSnapshot(options: {
  headers?: string[];
  rows?: string[][];
  reportIdLine?: string;
  buttons?: string[];
} = {}): string {
  const headers = options.headers ?? ["科室编码", "科室名称", "床位费(元)"];
  const dataRows = options.rows ?? [
    ["D0101", "心内科", "1,234.56"],
    ["D0102", "外科", "2,000.00"],
  ];
  const reportIdLine = options.reportIdLine ?? '- heading "报表ID: dept-income" [ref=e0]';
  const buttons = options.buttons ?? ["下一页"];
  const lines = [reportIdLine, '- table "科室收入表" [ref=t1]:', "  - rowgroup [ref=g1]:"];
  lines.push("    - row [ref=h1]:");
  headers.forEach((header, index) => {
    lines.push(`      - columnheader "${header}" [ref=h${index + 2}]`);
  });
  dataRows.forEach((cells, rowIndex) => {
    lines.push(`    - row [ref=r${rowIndex + 1}]:`);
    cells.forEach((cell, cellIndex) => {
      lines.push(`      - cell "${cell}" [ref=c${rowIndex + 1}${cellIndex}]`);
    });
  });
  buttons.forEach((button, index) => {
    lines.push(`- button "${button}" [ref=b${index}]`);
  });
  return lines.join("\n");
}

function cdpInput(snapshot: string, overrides: Partial<CdpSnapshotInput> = {}): CdpSnapshotInput {
  return {
    ...BASE,
    endpoint: CDP_ENDPOINT,
    pageLabels: ["下一页"],
    snapshotImpl: async () => snapshot,
    ...overrides,
  };
}

// ── S1 正常路径 ────────────────────────────────────────────────────────

test("S1 正常路径：两页样例取全，千分位解析，行列坐标非空", async () => {
  const calls: Array<{ body: Record<string, unknown>; authorization: string | null }> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    calls.push({ body, authorization: headers.get("authorization") });
    if (body.page === 1) {
      return jsonResponse({
        rows: [
          {
            dept_code: "D0101",
            dept_name: "心内科",
            metric: "床位费(元)",
            value: "1,234.56",
            unit: "CNY",
            row_ref: "R4",
            col_ref: "C3",
          },
          {
            dept_code: "D0102",
            dept_name: "外科",
            metric: "床位费(元)",
            value: "2,000.00",
            unit: "CNY",
          },
        ],
        total: 3,
        page: 1,
      });
    }
    return jsonResponse({
      rows: [
        {
          dept_code: "D0103",
          dept_name: "儿科",
          metric: "诊察费(元)",
          value: "￥3,000",
          unit: "CNY",
        },
      ],
      total: 3,
      page: 2,
    });
  };

  const result = await readHttpReport(httpInput(fetchImpl));
  assert.equal(result.pages, 2);
  assert.equal(result.rows.length, 3);
  assert.equal(result.rejected.length, 0);
  assert.equal(result.rows[0]?.value, 1234.56);
  assert.equal(result.rows[2]?.value, 3000);
  assert.equal(result.rows[0]?.provenance.adapter, "http-report");
  assert.equal(result.rows[0]?.provenance.row_ref, "R4");
  assert.equal(result.rows[1]?.provenance.row_ref, "R2");
  assert.equal(result.rows[2]?.provenance.col_ref, "C-诊察费(元)");
  for (const row of result.rows) {
    assert.match(row.provenance.row_ref, /\S/);
    assert.match(row.provenance.col_ref, /\S/);
  }

  assert.deepEqual(calls[0]?.body, {
    period: "2026-10",
    report_id: "dept-income",
    dept_scope: "ALL",
    page: 1,
  });
  assert.match(calls[0]?.authorization ?? "", /^Basic /);
});

// ── S1 失败路径（11 条） ───────────────────────────────────────────────

test("S1 失败 1/11：超时 → ERR_HTTP_TIMEOUT", async () => {
  const fetchImpl: typeof fetch = async () => {
    throw new DOMException("timeout", "TimeoutError");
  };
  const error = await expectError("ERR_HTTP_TIMEOUT", () => readHttpReport(httpInput(fetchImpl)));
  assert.match(error.message, /超时/);
});

test("S1 失败 2/11：401 → ERR_HTTP_401", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({ message: "unauthorized" }, 401);
  const error = await expectError("ERR_HTTP_401", () => readHttpReport(httpInput(fetchImpl)));
  assert.equal(error.detail.status, 401);
});

test("S1 失败 3/11：403 → ERR_HTTP_403", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({ message: "forbidden" }, 403);
  await expectError("ERR_HTTP_403", () =>
    readHttpReport(httpInput(fetchImpl)),
  );
});

test("S1 失败 4/11：404 → ERR_HTTP_404", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({ message: "not found" }, 404);
  await expectError("ERR_HTTP_404", () =>
    readHttpReport(httpInput(fetchImpl)),
  );
});

test("S1 失败 5/11：500 → ERR_HTTP_5XX", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({ message: "boom" }, 500);
  await expectError("ERR_HTTP_5XX", () =>
    readHttpReport(httpInput(fetchImpl)),
  );
});

test("S1 失败 6/11：503 → ERR_HTTP_5XX", async () => {
  const fetchImpl: typeof fetch = async () => jsonResponse({ message: "unavailable" }, 503);
  await expectError("ERR_HTTP_5XX", () =>
    readHttpReport(httpInput(fetchImpl)),
  );
});

test("S1 失败 7/11：响应体不可解析 → ERR_HTTP_5XX（message 含「不可解析」）", async () => {
  const fetchImpl: typeof fetch = async () => new Response("{not-json", { status: 200 });
  const error = await expectError("ERR_HTTP_5XX", () => readHttpReport(httpInput(fetchImpl)));
  assert.match(error.message, /不可解析/);
});

test("S1 失败 8/11：金额不可解析 → 该格 rejected（ERR_PARSE_AMOUNT），不按 0", async () => {
  const fetchImpl: typeof fetch = async () =>
    jsonResponse({
      rows: [
        {
          dept_code: "D0101",
          dept_name: "心内科",
          metric: "床位费(元)",
          value: "N/A",
          unit: "CNY",
        },
      ],
      total: 1,
      page: 1,
    });
  const result = await readHttpReport(httpInput(fetchImpl));
  assert.equal(result.rows.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]?.code, "ERR_PARSE_AMOUNT");
  assert.match(result.rejected[0]?.row_ref ?? "", /\S/);
});

test("S1 失败 9/11：分页中途失败 → 带已取页数与失败页码", async () => {
  let page = 0;
  const fetchImpl: typeof fetch = async () => {
    page += 1;
    if (page === 1) {
      return jsonResponse({
        rows: [
          {
            dept_code: "D0101",
            dept_name: "心内科",
            metric: "床位费(元)",
            value: "1,000",
            unit: "CNY",
          },
        ],
        total: 2,
        page: 1,
      });
    }
    throw new DOMException("timeout", "TimeoutError");
  };
  const error = await expectError("ERR_HTTP_TIMEOUT", () => readHttpReport(httpInput(fetchImpl)));
  assert.equal(error.detail.failed_page, 2);
  assert.equal(error.detail.fetched_pages, 1);
  assert.match(error.message, /已取 1 页/);
  assert.match(error.message, /失败页 2/);
});

test("S1 失败 10/11：缺 dept_code → rejected（ERR_MISSING_DEPT_CODE）", async () => {
  const fetchImpl: typeof fetch = async () =>
    jsonResponse({
      rows: [
        { dept_code: "", dept_name: "佚名", metric: "床位费(元)", value: "100", unit: "CNY" },
      ],
      total: 1,
      page: 1,
    });
  const result = await readHttpReport(httpInput(fetchImpl));
  assert.equal(result.rows.length, 0);
  assert.equal(result.rejected[0]?.code, "ERR_MISSING_DEPT_CODE");
});

test("S1 失败 11/11：凭据缺失 → ERR_MISSING_CREDENTIAL 只列键名", async () => {
  const saved = {
    url: process.env.REPORT_BASE_URL,
    user: process.env.REPORT_SYS_USER,
    password: process.env.REPORT_SYS_PASSWORD,
  };
  delete process.env.REPORT_BASE_URL;
  delete process.env.REPORT_SYS_USER;
  delete process.env.REPORT_SYS_PASSWORD;
  try {
    const error = await expectError("ERR_MISSING_CREDENTIAL", () =>
      readHttpReport({ ...BASE, fetchImpl: async () => jsonResponse({ rows: [], total: 0 }) }),
    );
    assert.match(error.message, /REPORT_BASE_URL/);
    assert.match(error.message, /REPORT_SYS_USER/);
    assert.match(error.message, /REPORT_SYS_PASSWORD/);
    assert.doesNotMatch(error.message, /svc-password/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ── 出站客户端通用契约 ─────────────────────────────────────────────────

test("出站客户端：错误摘要截断到 200 字内，且抹掉 Authorization 回显", async () => {
  const secret = "Basic SUPER_SECRET_TOKEN_abc123";
  const fetchImpl: typeof fetch = async () =>
    new Response(`Authorization: ${secret} `.repeat(40), { status: 500 });
  const error = await expectError("ERR_HTTP_5XX", () =>
    httpRequest("https://report.test/api", { method: "GET" }, { fetchImpl }),
  );
  assert.doesNotMatch(error.message, /SUPER_SECRET_TOKEN_abc123/);
  const excerpt = String(error.detail.excerpt ?? "");
  assert.ok(excerpt.length <= 201, `摘要长度 ${excerpt.length} 应 ≤ 200 字`);
  assert.doesNotMatch(excerpt, /SUPER_SECRET_TOKEN_abc123/);
});

test("状态码映射：401/403/404/5xx 与未知码各自稳定", () => {
  assert.equal(mapHttpStatus(401, "https://x.test").code, "ERR_HTTP_401");
  assert.equal(mapHttpStatus(403, "https://x.test").code, "ERR_HTTP_403");
  assert.equal(mapHttpStatus(404, "https://x.test").code, "ERR_HTTP_404");
  assert.equal(mapHttpStatus(500, "https://x.test").code, "ERR_HTTP_5XX");
  assert.equal(mapHttpStatus(503, "https://x.test").code, "ERR_HTTP_5XX");
  const withSecret = mapHttpStatus(401, "https://u:p@x.test/api?token=SECRET_VALUE");
  assert.doesNotMatch(withSecret.message, /SECRET_VALUE|p@x/);
});

// ── S2 正常路径 ────────────────────────────────────────────────────────

test("S2 正常路径：参数化只读查询 + 稳定排序 + 来源戳", async () => {
  let sql = "";
  let binds: Record<string, unknown> = {};
  let nlsLang = "";
  const result = await readSqlView(
    sqlInput(
      async () => META_OK,
      async (params) => {
        sql = params.sql;
        binds = params.binds;
        nlsLang = params.nlsLang;
        return {
          rows: [
            {
              period: "2026-10",
              dept_code: "D0102",
              dept_name: "外科",
              metric: "床位费(元)",
              value: "2,000.00",
              unit: "CNY",
            },
            {
              period: "2026-10",
              dept_code: "D0101",
              dept_name: "心内科",
              metric: "床位费(元)",
              value: "1,000.00",
              unit: "CNY",
            },
            {
              period: "2026-10",
              dept_code: "D0101",
              dept_name: "心内科",
              metric: "诊察费(元)",
              value: "300",
              unit: "CNY",
            },
          ],
        };
      },
    ),
  );

  assert.match(sql, /^SELECT\s/i);
  assert.deepEqual(binds, { period: "2026-10", dept_scope: null });
  assert.equal(nlsLang, "AMERICAN_AMERICA.UTF8");
  assert.deepEqual(
    result.rows.map((row) => `${row.dept_code}/${row.metric}`),
    ["D0101/床位费(元)", "D0101/诊察费(元)", "D0102/床位费(元)"],
  );
  assert.equal(result.rows[0]?.value, 1000);
  assert.equal(result.rows[0]?.provenance.adapter, "sql-view");
  assert.equal(result.rows[0]?.provenance.row_ref, "R1");
  assert.equal(result.rows[0]?.provenance.col_ref, "C-床位费(元)");
});

// ── S2 失败路径（8 条） ────────────────────────────────────────────────

test("S2 失败 1/8：连不上 → ERR_DB_CONNECT", async () => {
  const input = sqlInput(
    async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:1521");
    },
    async () => ({ rows: [] }),
  );
  await expectError("ERR_DB_CONNECT", () => readSqlView(input));
});

test("S2 失败 2/8：认证失败 → ERR_DB_AUTH", async () => {
  const input = sqlInput(
    async () => {
      throw new Error("ORA-01017: invalid username/password");
    },
    async () => ({ rows: [] }),
  );
  await expectError("ERR_DB_AUTH", () => readSqlView(input));
});

test("S2 失败 3/8：无读取权限 → ERR_NO_PERMISSION", async () => {
  const input = sqlInput(async () => ({ exists: true, readable: false, columns: [] }), async () => ({
    rows: [],
  }));
  const error = await expectError("ERR_NO_PERMISSION", () => readSqlView(input));
  assert.deepEqual(error.detail.view, "V_OPS_DEPT_INCOME");
});

test("S2 失败 4/8：视图字段改名 → ERR_VIEW_COLUMN_RENAMED（带缺列清单）", async () => {
  const input = sqlInput(
    async () => ({
      exists: true,
      readable: true,
      columns: ["period", "dept_code", "dept_name", "metric", "value", "income_unit"],
    }),
    async () => ({ rows: [] }),
  );
  const error = await expectError("ERR_VIEW_COLUMN_RENAMED", () => readSqlView(input));
  assert.deepEqual(error.detail.missing_columns, ["unit"]);
  assert.match(error.message, /V_OPS_DEPT_INCOME/);
});

test("S2 失败 5/8：非 UTF-8 乱码 → ERR_ENCODING_NOT_UTF8（指出字段）", async () => {
  const input = sqlInput(
    async () => META_OK,
    async () => ({
      rows: [
        {
          period: "2026-10",
          dept_code: "D0101",
          dept_name: "心\ufffd内科",
          metric: "床位费(元)",
          value: "100",
          unit: "CNY",
        },
      ],
    }),
  );
  const error = await expectError("ERR_ENCODING_NOT_UTF8", () => readSqlView(input));
  assert.equal(error.detail.field, "dept_name");
});

test("S2 失败 6/8：查询超时 → ERR_DB_TIMEOUT", async () => {
  const input: SqlViewInput = {
    ...sqlInput(async () => META_OK, async () => ({ rows: [] })),
    timeoutMs: 20,
    queryImpl: async () => new Promise<{ rows: Array<Record<string, unknown>> }>(() => {}),
  };
  await expectError("ERR_DB_TIMEOUT", () => readSqlView(input));
});

test("S2 失败 7/8：视图不存在 → ERR_VIEW_NOT_FOUND", async () => {
  const input = sqlInput(async () => ({ exists: false, readable: false, columns: [] }), async () => ({
    rows: [],
  }));
  await expectError("ERR_VIEW_NOT_FOUND", () => readSqlView(input));
});

test("S2 失败 8/8：查询无 SELECT 权限 → ERR_DB_PERMISSION", async () => {
  const input = sqlInput(
    async () => META_OK,
    async () => {
      throw new Error("ORA-01031: insufficient privileges");
    },
  );
  await expectError("ERR_DB_PERMISSION", () => readSqlView(input));
});

test("S2 只读纪律：源码可执行 SQL 只有 SELECT，无写操作", async () => {
  const source = await readFile(path.join(HERE, "../src/adapters/sql-view.ts"), "utf8");
  const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.match(codeOnly, /\bSELECT\b/i);
  // 按「可执行语句」断言，避免误伤 import 路径 xlsx-drop 与 delete 运算符。
  assert.doesNotMatch(
    codeOnly,
    /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|MERGE\s+INTO|DROP\s+(?:TABLE|VIEW)|ALTER\s+(?:TABLE|VIEW)|CREATE\s+(?:TABLE|VIEW)|TRUNCATE\s+TABLE|GRANT\s+\w+\s+ON|REVOKE\s+\w+\s+ON)\b/i,
  );
});

// ── S4 正常路径 ────────────────────────────────────────────────────────

test("S4 正常路径：页面快照重建逻辑表，千分位解析，坐标可回指", async () => {
  const result = await readCdpSnapshot(cdpInput(makeSnapshot()));
  assert.equal(result.rows.length, 2);
  assert.equal(result.rejected.length, 0);
  assert.equal(result.rows[0]?.dept_code, "D0101");
  assert.equal(result.rows[0]?.value, 1234.56);
  assert.equal(result.rows[0]?.provenance.adapter, "cdp-snapshot");
  assert.equal(result.rows[0]?.provenance.row_ref, "R1");
  assert.equal(result.rows[0]?.provenance.col_ref, "C-床位费(元)");
});

test("S4 列名缺失：按位置占位「列名未识别」，不静默丢列", async () => {
  const result = await readCdpSnapshot(
    cdpInput(
      makeSnapshot({
        headers: ["科室编码", "科室名称"],
        rows: [["D0101", "心内科", "1,234.56"]],
      }),
    ),
  );
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.metric, "列名未识别(C3)");
  assert.equal(result.rows[0]?.value, 1234.56);
});

// ── S4 失败路径（6 条） ────────────────────────────────────────────────

test("S4 失败 1/6：会话失效 → ERR_CDP_SESSION_EXPIRED；降级进待取清单", async () => {
  const input = cdpInput("", {
    snapshotImpl: async () => {
      throw new OpsError("ERR_CDP_SESSION_EXPIRED", "会话已过期");
    },
  });
  await expectError("ERR_CDP_SESSION_EXPIRED", () => readCdpSnapshot(input));
  const degraded = await readCdpSnapshotOptional(input);
  assert.deepEqual(degraded.rows, []);
  assert.equal(degraded.unavailable?.code, "ERR_CDP_SESSION_EXPIRED");
  const degradedDirect = await readCdpSnapshot({ ...input, degradeOnUnavailable: true });
  assert.equal(degradedDirect.unavailable?.code, "ERR_CDP_SESSION_EXPIRED");
});

test("S4 失败 2/6：元素歧义 → ERR_AMBIGUOUS_COLUMN，不静默取空", async () => {
  const input = cdpInput(
    makeSnapshot({ headers: ["科室编码", "科室编码", "科室名称", "床位费(元)"] }),
  );
  let thrown = false;
  try {
    await readCdpSnapshot(input);
  } catch (error) {
    thrown = true;
    assert.ok(error instanceof OpsError);
    assert.equal(error.code, "ERR_AMBIGUOUS_COLUMN");
    assert.equal((error.detail.candidates as string[]).length, 2);
  }
  assert.equal(thrown, true, "歧义必须抛错，不能返回空结果集");
});

test("S4 失败 3/6：元素零匹配 → ERR_ELEMENT_NOT_FOUND，带该页已见标签", async () => {
  const input = cdpInput(makeSnapshot({ headers: ["编码编号", "科室名称", "床位费(元)"] }));
  let thrown = false;
  try {
    await readCdpSnapshot(input);
  } catch (error) {
    thrown = true;
    assert.ok(error instanceof OpsError);
    assert.equal(error.code, "ERR_ELEMENT_NOT_FOUND");
    assert.ok((error.detail.seen_labels as string[]).length > 0);
  }
  assert.equal(thrown, true, "零匹配必须抛错，不能返回空结果集");
});

test("S4 失败 4/6：DOM 改版（报表 id 变更）→ ERR_SNAPSHOT_STALE 带定位点", async () => {
  const input = cdpInput(
    makeSnapshot({ reportIdLine: '- heading "报表ID: dept-income-v2" [ref=e0]' }),
  );
  const error = await expectError("ERR_SNAPSHOT_STALE", () => readCdpSnapshot(input));
  assert.match(String(error.detail.locator), /快照第1行/);
  assert.equal(error.detail.found, "dept-income-v2");
});

test("S4 失败 5/6：分页按钮改名 → ERR_SNAPSHOT_STALE", async () => {
  const input = cdpInput(makeSnapshot({ buttons: ["下一页按钮"] }));
  const error = await expectError("ERR_SNAPSHOT_STALE", () => readCdpSnapshot(input));
  assert.equal(error.detail.expected, "下一页");
});

test("S4 失败 6/6：报表列消失 → ERR_SNAPSHOT_STALE", async () => {
  const input = cdpInput(makeSnapshot({ headers: ["科室编码"], rows: [["D0101"]] }));
  await expectError("ERR_SNAPSHOT_STALE", () => readCdpSnapshot(input));
});

test("S4 握手失败也可降级：unavailable 显式标记，底表不写 0", async () => {
  const input = cdpInput("", {
    snapshotImpl: async () => {
      throw new Error("websocket handshake failed");
    },
  });
  const error = await expectError("ERR_CDP_HANDSHAKE", () => readCdpSnapshot(input));
  assert.match(error.message, /握手/);
  const degraded = await readCdpSnapshotOptional(input);
  assert.equal(degraded.unavailable?.code, "ERR_CDP_HANDSHAKE");
  assert.equal(degraded.rows.length, 0);
});

// ── 三形态一致性 ───────────────────────────────────────────────────────

test("一致性：S1/S2/S3 同一份样例逐字段相等，差异数为 0", async () => {
  const { s1, s2, s3, report } = await runConformance();
  assert.ok(s1.rows.length > 0);
  assert.equal(report.row_counts.s1, report.row_counts.s2);
  assert.equal(report.row_counts.s2, report.row_counts.s3);
  assert.equal(report.field_diffs, 0, JSON.stringify(report.diffs.slice(0, 5)));
  assert.equal(report.equal, true);
  assert.equal(report.diffs.length, 0);
  assert.ok(report.failure_matrix.length >= 20);
  assert.equal(
    sameNormalizedRows(s1.rows, s3.rows).equal,
    true,
    "S1 与 S3 必须逐字段相等",
  );
});

test("一致性：键序无关，业务字段差异能被检出", async () => {
  const { s1 } = await runConformance();
  const rows = s1.rows;
  const reordered = rows.map((row) => ({
    provenance: { ...row.provenance },
    filter: { ...row.filter },
    unit: row.unit,
    value: row.value,
    metric: row.metric,
    dept_name_raw: row.dept_name_raw,
    dept_code: row.dept_code,
    report_id: row.report_id,
    system_id: row.system_id,
    period: row.period,
  }));
  assert.deepEqual(sameNormalizedRows(rows, reordered).diffs, []);

  const changed = rows.map((row, index) =>
    index === 0 ? { ...row, value: row.value + 1 } : row,
  );
  const diff = sameNormalizedRows(rows, changed);
  assert.equal(diff.equal, false);
  assert.equal(diff.diffs.length, 1);
  assert.match(diff.diffs[0] ?? "", /value/);
});

// ── 凭据纪律 ───────────────────────────────────────────────────────────

test("凭据纪律：env 假值不出现在任何错误信息里", async () => {
  const reportSecret = "TOPSECRET_REPORT_PW_9988";
  const dbSecret = "TOPSECRET_DB_PW_7766";
  const saved = {
    report: process.env.REPORT_SYS_PASSWORD,
    db: process.env.HIS_DB_PASSWORD,
  };
  process.env.REPORT_SYS_PASSWORD = reportSecret;
  process.env.HIS_DB_PASSWORD = dbSecret;
  try {
    // S1：env 口令参与 Basic 组装，但 500 错误体绝不回显它。
    const httpFetch: typeof fetch = async () => jsonResponse({ password: reportSecret }, 500);
    const httpError = await expectError("ERR_HTTP_5XX", () =>
      readHttpReport({
        ...BASE,
        baseUrl: "https://report.test",
        user: "svc-user",
        fetchImpl: httpFetch,
      }),
    );
    const httpText = JSON.stringify({
      message: httpError.message,
      detail: httpError.detail,
    });
    assert.doesNotMatch(httpText, new RegExp(reportSecret));

    // S2：认证失败错误里不得回显 DB 口令。
    const sqlError = await expectError("ERR_DB_AUTH", () =>
      readSqlView({
        ...BASE,
        dsn: "his-ro",
        user: "ro-user",
        metaImpl: async () => {
          throw new Error(`ORA-01017 password=${dbSecret}`);
        },
        queryImpl: async () => ({ rows: [] }),
      }),
    );
    const sqlText = JSON.stringify({ message: sqlError.message, detail: sqlError.detail });
    assert.doesNotMatch(sqlText, new RegExp(dbSecret));
  } finally {
    if (saved.report === undefined) delete process.env.REPORT_SYS_PASSWORD;
    else process.env.REPORT_SYS_PASSWORD = saved.report;
    if (saved.db === undefined) delete process.env.HIS_DB_PASSWORD;
    else process.env.HIS_DB_PASSWORD = saved.db;
  }
});
