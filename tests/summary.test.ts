/**
 * 运行摘要与状态打磨回归（T44 / T46）。
 * 五种状态（空 / 全失败 / 部分失败 / 待确认非空 / 降级）各有快照断言；
 * 状态一律用文字标签承载，颜色只作辅助；同一错误在三处错误码一致。
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  exitCodeOf,
  renderDoneLine,
  renderEmptyRun,
  renderFailure,
  renderLoadingLine,
  renderReportTable,
  renderRunSummary,
  renderStatusLegend,
  STATUS_LABELS,
  tableFitsWidth,
  type RunSummary,
} from "../src/cli/summary.ts";
import { describeError, OpsError } from "../src/core/errors.ts";
import { STATE_SKINS, STATE_SLOT_COUNT, skinsBySlot } from "../src/core/state-skin.ts";

function baseSummary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    batch: "2026-10",
    period: "2026-10",
    rowsByAdapter: { "xlsx-drop": 83 },
    totalRows: 83,
    failedCells: 0,
    pendingCount: 0,
    ambiguousCount: 0,
    unboundCount: 0,
    degraded: false,
    provenanceComplete: true,
    exitCode: 0,
    ...overrides,
  };
}

test("退出码三态：全成功 0 / 部分失败 2 / 全失败 3", () => {
  assert.equal(exitCodeOf(83, 0), 0);
  assert.equal(exitCodeOf(83, 2), 2);
  assert.equal(exitCodeOf(0, 3), 3);
  assert.equal(exitCodeOf(0, 0), 0);
});

test("运行摘要含全部数字字段，状态用文字标签而非仅颜色", () => {
  const text = renderRunSummary(
    baseSummary({
      failedCells: 2,
      pendingCount: 5,
      ambiguousCount: 1,
      unboundCount: 3,
      degraded: true,
      exitCode: 2,
      ranCells: 60,
      skippedCells: 23,
    }),
  ).join("\n");
  assert.match(text, /xlsx-drop 83/);
  assert.match(text, /总行数.*83/);
  assert.match(text, /失败格.*2/);
  assert.match(text, /待确认.*5/);
  assert.match(text, /歧义.*1/);
  assert.match(text, /未绑定.*3/);
  assert.match(text, /降级.*待确认/);
  assert.match(text, /齐备.*通过/);
  assert.match(text, /实跑 60 格 · 续跑跳过 23 格/);
  assert.match(text, /部分失败（退出码 2）/);
  assert.equal(STATUS_LABELS.ok, "通过");
  assert.equal(STATUS_LABELS.pending, "待确认");
});

test("五种状态快照：空 / 全失败 / 部分失败 / 待确认非空 / 降级", () => {
  const snapshots: Record<string, string> = {
    empty: renderEmptyRun("empty-report", { report: "dept-income" }).join("\n"),
    totalFailure: renderRunSummary(baseSummary({ totalRows: 0, failedCells: 3, exitCode: 3 })).join("\n"),
    partialFailure: renderRunSummary(baseSummary({ failedCells: 2, exitCode: 2 })).join("\n"),
    pending: renderRunSummary(baseSummary({ pendingCount: 4 })).join("\n"),
    degraded: renderRunSummary(baseSummary({ degraded: true })).join("\n"),
  };
  assert.match(snapshots.empty ?? "", /本期无可取数据.*ERR_EMPTY_REPORT/);
  assert.match(snapshots.empty ?? "", /下一步/);
  assert.match(snapshots.totalFailure ?? "", /全失败（退出码 3）/);
  assert.match(snapshots.partialFailure ?? "", /部分失败（退出码 2）/);
  assert.match(snapshots.pending ?? "", /待确认.*4/);
  assert.match(snapshots.degraded ?? "", /模型不可达，只出规则候选/);
});

test("空态区分本期无数据与未取到（异常给定位）", () => {
  const empty = renderEmptyRun("empty-report", { report: "dept-income" }).join("\n");
  const notFetched = renderEmptyRun("not-fetched", {
    system: "his-ops",
    report: "dept-income",
    code: "ERR_HTTP_TIMEOUT",
  }).join("\n");
  assert.notEqual(empty, notFetched);
  assert.match(notFetched, /ERR_HTTP_TIMEOUT/);
  assert.match(notFetched, /his-ops/);
  assert.match(notFetched, /换形态 \/ 补参数 \/ 联系信息科/);
});

test("错态文案：稳定错误码 + 系统 / 报表 / 筛选定位 + 下一步动作", () => {
  const text = renderFailure({
    code: "ERR_HTTP_TIMEOUT",
    system: "his-ops",
    report: "dept-income",
    filter: "2026-10",
    advice: "联系信息科",
  }).join("\n");
  assert.match(text, /ERR_HTTP_TIMEOUT/);
  assert.match(text, /his-ops/);
  assert.match(text, /dept-income/);
  assert.match(text, /2026-10/);
  assert.match(text, /下一步.*联系信息科/);
});

test("加载 / 完成两态文案不同，完成给出行数与用时", () => {
  const loading = renderLoadingLine("正在取 his-ops / dept-income …");
  const done = renderDoneLine("正在取 his-ops / dept-income …", 83, 1.2);
  assert.match(loading, /进行中/);
  assert.match(done, /完成.*83 行.*1\.2 秒/);
  assert.notEqual(loading, done);
});

test("结果表格各 report 一行，列含形态 / 行数 / 失败格 / 耗时 / 状态", () => {
  const lines = renderReportTable([
    { system_id: "his-ops", report_id: "dept-income", adapter: "xlsx-drop", rows: 83, failed: 0, elapsed_ms: 1200, status: "通过" },
    { system_id: "fin", report_id: "cost", adapter: "http-report", rows: 40, failed: 2, elapsed_ms: 3400, status: "待确认" },
  ]);
  const text = lines.join("\n");
  assert.match(text, /形态/);
  assert.match(text, /取数行数/);
  assert.match(text, /失败格/);
  assert.match(text, /耗时/);
  assert.match(text, /状态/);
  assert.match(text, /xlsx-drop/);
  assert.match(text, /待确认/);
  assert.equal(lines[0]?.startsWith("+"), true, "ASCII 边框");
});

test("终端宽度 80 / 120 / 160 三档下列表不串行", () => {
  const lines = renderReportTable([
    { system_id: "his-ops", report_id: "dept-income", adapter: "xlsx-drop", rows: 83, failed: 0, elapsed_ms: 1200, status: "通过" },
  ]);
  for (const width of [80, 120, 160] as const) {
    assert.equal(tableFitsWidth(lines, width), true, `${width} 列宽溢出`);
  }
});

test("同一错误在回显 / 异常清单 / 留痕的错误码一致（describeError 带码）", () => {
  const error = new OpsError("ERR_HTTP_TIMEOUT", "连接超时", { system: "his-ops", report: "dept-income" });
  const echoed = renderFailure({ code: error.code, system: "his-ops", report: "dept-income", filter: "2026-10", advice: "重试" }).join("\n");
  const traceLine = describeError(error);
  assert.match(echoed, /ERR_HTTP_TIMEOUT/);
  assert.match(traceLine, /ERR_HTTP_TIMEOUT/);
  assert.match(traceLine, /system=his-ops/);
});

test("七态覆盖：7 槽位 8 变体，五种可读状态均有输出路径", () => {
  assert.equal(STATE_SLOT_COUNT, 7);
  assert.equal(STATE_SKINS.length, 8);
  assert.equal(skinsBySlot().get(7)?.length, 2, "空与错共用槽位 7");
  const states = new Set(STATE_SKINS.map((skin) => skin.state));
  for (const state of ["default", "hover", "press", "focus", "disabled", "loading", "empty", "error"]) {
    assert.equal(states.has(state as never), true, `缺状态 ${state}`);
  }
  assert.match(renderStatusLegend().join("\n"), /通过.*待确认.*失败.*跳过/);
});
