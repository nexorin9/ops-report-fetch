/**
 * 口径清单模块回归：schema 读写 / 版本单调 / 五类校验 / 自描述 / 失效探测。
 *
 * 纪律：所有测试只在临时目录与内存里造数据，只读 systems/his-ops 的真实清单，
 * 不修改它、不写状态库、不产生任何导出包。
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { errorCode } from "../src/core/errors.ts";
import { checkManifest } from "../src/glossary/check.ts";
import type { ProbeImpl, ProbeRequest, ProbeResult } from "../src/glossary/check.ts";
import { explainManifest } from "../src/glossary/explain.ts";
import { assertVersionMonotonic, readManifest, writeManifest } from "../src/glossary/manifest.ts";
import type { Manifest, ManifestReport } from "../src/glossary/manifest.ts";
import { validateManifest } from "../src/glossary/validate.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_MANIFEST = path.join(HERE, "..", "systems", "his-ops", "manifest.json");
const base = await readManifest(REAL_MANIFEST);

function clone(): Manifest {
  return structuredClone(base);
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "glossary-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeRaw(dir: string, name: string, text: string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, text, "utf8");
  return file;
}

async function rejectedCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return errorCode(error);
  }
  return "未报错";
}

/** 造一张字段齐全的报表，便于按用例改单个字段。 */
function makeReport(id: string, overrides: Partial<ManifestReport> = {}): ManifestReport {
  return {
    id,
    name: id,
    adapter: "xlsx-drop",
    desc: "供探测用例使用的临时报表",
    effective_from: "2026-01",
    effective_to: "",
    last_success_at: "2026-10-20T10:15:00+08:00",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 读写往返 + 六条边界用例
// ---------------------------------------------------------------------------

test("manifest 读写往返：父目录自动创建，字段逐项相等", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "systems", "his-ops", "manifest.json");
    await writeManifest(file, base);

    const back = await readManifest(file);
    assert.deepEqual(back, base);
    assert.equal(back.systemId, "his-ops");
    assert.equal(back.version, 1);
    assert.equal(back.reports[0]?.id, "dept-income");
    assert.equal(back.reports[0]?.confirmed_by, "经管办绩效岗");
    assert.equal(back.tools[0]?.args["period"]?.required, true);
    assert.equal(back.aliases?.length, 15);
    assert.deepEqual(back.aliases, base.aliases);
  });
});

test("边界一：JSON 语法错 → ERR_MANIFEST_INVALID", async () => {
  await withTempDir(async (dir) => {
    const file = await writeRaw(dir, "broken.json", "{ 这不是 JSON");
    assert.equal(await rejectedCode(() => readManifest(file)), "ERR_MANIFEST_INVALID");
  });
});

test("边界二：字段类型不符 → ERR_MANIFEST_INVALID", async () => {
  await withTempDir(async (dir) => {
    const bad = structuredClone(base) as unknown as Record<string, unknown>;
    bad["domains"] = "院内报表域";
    const file = await writeRaw(dir, "wrong-type.json", JSON.stringify(bad));
    assert.equal(await rejectedCode(() => readManifest(file)), "ERR_MANIFEST_INVALID");
  });
});

test("边界三：缺 systemId → ERR_MANIFEST_MISSING_FIELD", async () => {
  await withTempDir(async (dir) => {
    const bad = structuredClone(base) as unknown as Record<string, unknown>;
    delete bad["systemId"];
    const file = await writeRaw(dir, "missing-system.json", JSON.stringify(bad));
    assert.equal(await rejectedCode(() => readManifest(file)), "ERR_MANIFEST_MISSING_FIELD");
  });
});

test("边界四：版本非单调（整体版本与同 tool 版本回退）→ ERR_MANIFEST_VERSION_NOT_MONOTONIC", async () => {
  const prev = clone();
  prev.version = 3;
  const next = clone();
  next.version = 2;
  assert.throws(
    () => assertVersionMonotonic(prev, next),
    (error: unknown) => errorCode(error) === "ERR_MANIFEST_VERSION_NOT_MONOTONIC",
  );

  const prevTool = clone();
  const tool0 = prevTool.tools[0];
  const nextTool = clone();
  const currentTool = nextTool.tools[0];
  assert.ok(tool0);
  assert.ok(currentTool);
  tool0.version = 2;
  currentTool.version = 1;
  assert.throws(
    () => assertVersionMonotonic(prevTool, nextTool),
    (error: unknown) => errorCode(error) === "ERR_MANIFEST_VERSION_NOT_MONOTONIC",
  );

  const validated = validateManifest(nextTool, prevTool);
  assert.equal(
    validated.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_VERSION_NOT_MONOTONIC" && issue.path === "tools[0].version",
    ),
    true,
  );
});

test("边界五：同一 report id 重复 → ERR_MANIFEST_DUPLICATE_REPORT", () => {
  const bad = clone();
  bad.reports.push(structuredClone(bad.reports[0] as ManifestReport));
  const result = validateManifest(bad);
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_DUPLICATE_REPORT" && issue.path === "reports[1].id",
    ),
    true,
  );
});

test("边界六：tools 缺 args / returns → ERR_MANIFEST_MISSING_FIELD", async () => {
  const bad = clone();
  const tool = bad.tools[0];
  assert.ok(tool);
  delete (tool as unknown as Record<string, unknown>)["args"];
  const result = validateManifest(bad);
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_MISSING_FIELD" && issue.path === "tools[0].args",
    ),
    true,
  );

  // 读路径同样按「必填字段缺失」拒绝，保证坏清单进不了判定。
  await withTempDir(async (dir) => {
    const file = await writeRaw(dir, "no-args.json", JSON.stringify(bad));
    assert.equal(await rejectedCode(() => readManifest(file)), "ERR_MANIFEST_MISSING_FIELD");
  });
});

test("原子写中断：改名失败时清掉临时文件，磁盘上不留半个 JSON", async () => {
  await withTempDir(async (dir) => {
    // 目标路径先占成目录，rename(文件 → 目录) 必然失败，模拟写到一半被打断。
    const target = path.join(dir, "manifest.json");
    await mkdir(target);
    await assert.rejects(() => writeManifest(target, base));

    const entries = await readdir(dir);
    assert.equal(entries.some((entry) => entry.endsWith(".tmp")), false);
    assert.deepEqual(entries, ["manifest.json"]);
  });
});

// ---------------------------------------------------------------------------
// 校验器五类不合规
// ---------------------------------------------------------------------------

test("validate 一：缺口径字段 → ERR_MANIFEST_MISSING_FIELD（带字段路径）", () => {
  const bad = clone();
  const report = bad.reports[0];
  assert.ok(report);
  delete (report as unknown as Record<string, unknown>)["effective_from"];
  const result = validateManifest(bad);
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_MISSING_FIELD" && issue.path === "reports[0].effective_from",
    ),
    true,
  );
});

test("validate 二：版本回退 → ERR_MANIFEST_VERSION_NOT_MONOTONIC", () => {
  const prev = clone();
  prev.version = 5;
  const next = clone();
  next.version = 4;
  const result = validateManifest(next, prev);
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_VERSION_NOT_MONOTONIC" && issue.path === "version",
    ),
    true,
  );
});

test("validate 三：含凭据 → ERR_MANIFEST_CONTAINS_CREDENTIAL，只给行号不回显明文", () => {
  const secret = "NeverEchoThisPlaintextKey_9876543210";
  const bad = clone();
  const report = bad.reports[0];
  assert.ok(report);
  report.args = { REPORT_SYS_PASSWORD: secret, HIS_DB_PASSWORD: secret };
  const result = validateManifest(bad);

  const hits = result.issues.filter((issue) => issue.code === "ERR_MANIFEST_CONTAINS_CREDENTIAL");
  assert.ok(hits.length > 0);
  assert.equal(hits.every((issue) => typeof issue.line === "number" && (issue.line as number) > 0), true);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.ok, false);
});

test("validate 四：残留 [ref=N] 定位点 → ERR_MANIFEST_STALE_REF（带行号）", () => {
  const bad = clone();
  const report = bad.reports[0];
  assert.ok(report);
  report.desc = "临时快照 [ref=12] 不得进清单";
  const result = validateManifest(bad);
  const hits = result.issues.filter((issue) => issue.code === "ERR_MANIFEST_STALE_REF");
  assert.ok(hits.length > 0);
  assert.equal(typeof hits[0]?.line, "number");
});

test("validate 五：未注册 adapter → ERR_MANIFEST_UNKNOWN_ADAPTER", () => {
  const bad = clone();
  const report = bad.reports[0];
  const tool = bad.tools[0];
  assert.ok(report);
  assert.ok(tool);
  report.adapter = "ftp-drop" as ManifestReport["adapter"];
  tool.adapter = "ftp-drop" as typeof tool.adapter;
  const result = validateManifest(bad);
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_UNKNOWN_ADAPTER" && issue.path === "reports[0].adapter",
    ),
    true,
  );
  assert.equal(
    result.issues.some(
      (issue) => issue.code === "ERR_MANIFEST_UNKNOWN_ADAPTER" && issue.path === "tools[0].adapter",
    ),
    true,
  );
});

test("validate：随仓库落地的真实清单应整体通过", () => {
  const result = validateManifest(base);
  assert.deepEqual(result.issues, []);
  assert.equal(result.ok, true);
});

// ---------------------------------------------------------------------------
// 自描述
// ---------------------------------------------------------------------------

test("explain：签名表四列 + 待确认条数 + 版本号 + 生效期间", () => {
  const text = explainManifest(base, 3);
  assert.match(text, /\| 参数名 \| 类型 \| 必填 \| 默认值 \|/);
  assert.match(text, /待确认条数：3/);
  assert.match(text, /清单版本：v1/);
  assert.match(text, /生效期间：2026-01 ~ 至今/);
  assert.match(text, /his-ops\.dept-income/);
  assert.match(text, /确认人（confirmed_by）：经管办绩效岗/);
  assert.match(text, /科室收入表/);
});

test("explain：两次生成逐字一致；未确认显式标注；生成时刻仅在显式传入时出现", () => {
  const first = explainManifest(base, 2);
  const second = explainManifest(base, 2);
  assert.equal(first, second);

  const unconfirmed = clone();
  const report = unconfirmed.reports[0];
  assert.ok(report);
  delete report.confirmed_by;
  delete report.confirmed_at;
  const unconfirmedText = explainManifest(unconfirmed, 0);
  assert.match(unconfirmedText, /确认人（confirmed_by）：未确认/);
  assert.match(unconfirmedText, /确认时间（confirmed_at）：未确认/);

  const withTime = explainManifest(base, 2, "2026-11-20T09:00:00+08:00");
  assert.notEqual(withTime, first);
  assert.match(withTime, /生成时刻：2026-11-20T09:00:00\+08:00/);
});

// ---------------------------------------------------------------------------
// 失效探测
// ---------------------------------------------------------------------------

test("check：四类系统改版各定位到定位点，报告含系统/报表/定位点/上次成功时刻", async () => {
  const manifest = clone();
  manifest.reports = [
    makeReport("dept-income", { name: "科室收入表" }),
    makeReport("outpatient-income", { name: "门诊收入表" }),
    makeReport("api-report", { name: "接口报表", adapter: "http-report" }),
    makeReport("finance-view", { name: "财务视图", adapter: "sql-view" }),
  ];
  const calls: ProbeRequest[] = [];
  const probe: ProbeImpl = (request) => {
    calls.push(request);
    switch (request.report.id) {
      case "dept-income":
        return {
          ok: false,
          code: "ERR_REPORT_RENAMED",
          location: "旧报表 id=dept-income",
          success_at: "2026-12-01T00:00:00+08:00",
        };
      case "outpatient-income":
        return {
          ok: false,
          code: "ERR_COLUMN_MISSING",
          missing: ["门诊收入"],
          seen: ["住院收入", "日期"],
          location: "C3:门诊收入",
        };
      case "api-report":
        return { ok: false, code: "ERR_REPORT_GONE", location: "GET /api/v1/reports/38" };
      case "finance-view":
        return {
          ok: false,
          code: "ERR_VIEW_COLUMN_RENAMED",
          view: "v_finance_dept",
          location: "v_finance_dept.dept_income",
        };
      default:
        return { ok: true };
    }
  };

  const report = await checkManifest(manifest, probe);

  assert.equal(report.summary.total, 4);
  assert.equal(report.summary.failed, 4);
  assert.deepEqual(
    report.items.map((item) => item.code),
    ["ERR_REPORT_RENAMED", "ERR_COLUMN_MISSING", "ERR_REPORT_GONE", "ERR_VIEW_COLUMN_RENAMED"],
  );

  assert.match(report.text, /his-ops/);
  assert.match(report.text, /旧报表 id=dept-income/);
  assert.match(report.text, /C3:门诊收入/);
  assert.match(report.text, /GET \/api\/v1\/reports\/38/);
  assert.match(report.text, /v_finance_dept\.dept_income/);
  assert.match(report.text, /2026-10-20T10:15:00\+08:00/);

  const columnItem = report.items[1];
  assert.deepEqual(columnItem?.missing_columns, ["门诊收入"]);
  assert.deepEqual(columnItem?.seen_columns, ["住院收入", "日期"]);
  assert.match(columnItem?.detail ?? "", /缺失列名/);
  assert.match(columnItem?.detail ?? "", /已见列名/);

  const viewItem = report.items[3];
  assert.equal(viewItem?.view_name, "v_finance_dept");
  assert.match(viewItem?.detail ?? "", /视图 v_finance_dept/);

  // 探测全部带 dry-run 标记，且探测失败时即便回执给了 success_at 也不覆盖旧值。
  assert.equal(calls.length, 4);
  assert.equal(calls.every((call) => call.dry_run === true), true);
  assert.equal(
    report.items.every((item) => item.last_success_at === "2026-10-20T10:15:00+08:00"),
    true,
  );
});

test("check：探测只读无副作用——不改清单、不带写标记、成功时才刷新 last_success_at", async () => {
  const manifest = clone();
  manifest.reports = [
    makeReport("ok-report", { name: "正常报表" }),
    makeReport("bad-report", { name: "失效报表" }),
  ];
  const before = structuredClone(manifest);
  const calls: ProbeRequest[] = [];
  const probe: ProbeImpl = (request) => {
    calls.push(request);
    if (request.report.id === "ok-report") {
      return { ok: true, success_at: "2026-11-21T08:00:00+08:00", location: "R4" };
    }
    return { ok: false, code: "ERR_REPORT_GONE", location: "/api/down", success_at: "2026-12-01T00:00:00+08:00" };
  };

  const report = await checkManifest(manifest, probe);

  assert.deepEqual(manifest, before, "探测不得改写清单对象");
  assert.equal(calls.every((call) => call.dry_run === true), true);
  assert.equal(report.items[0]?.last_success_at, "2026-11-21T08:00:00+08:00");
  assert.equal(report.items[1]?.last_success_at, "2026-10-20T10:15:00+08:00");
  assert.equal(report.summary.healthy, 1);
  assert.equal(report.summary.failed, 1);
});

test("check：长期未引用给下线提示但不删清单，阈值可配", async () => {
  const manifest = clone();
  const stale = makeReport("stale-report", { name: "长期未用报表", unreferenced_periods: 4 });
  manifest.reports = [makeReport("active-report", { name: "在用报表", unreferenced_periods: 0 }), stale];
  const probe: ProbeImpl = (): ProbeResult => ({ ok: true });
  const before = structuredClone(manifest);

  const defaultReport = await checkManifest(manifest, probe);
  assert.equal(defaultReport.retire_hints.length, 1);
  assert.equal(defaultReport.retire_hints[0]?.report_id, "stale-report");
  assert.equal(defaultReport.retire_hints[0]?.threshold, 3);
  assert.match(defaultReport.text, /建议下线/);
  assert.match(defaultReport.text, /不修改清单/);

  const strictReport = await checkManifest(manifest, probe, { staleAfterPeriods: 5 });
  assert.equal(strictReport.retire_hints.length, 0);
  assert.deepEqual(manifest, before, "提示不得删改清单条目");
  assert.equal(manifest.reports.length, 2);
});
