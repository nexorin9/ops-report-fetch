/**
 * 来源戳齐备度 / 取数留痕 / 盖章增强回归（T26 / T27 / T28）。
 *
 * 守的是 R4 / R5 的可核对形式：每格来源戳非空率 100%、留痕行数 = 底表行数、
 * 导出包无患者可识别字段；留痕逐行可回指原始行列，且体积可控。
 */

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readXlsxDrop } from "../src/adapters/xlsx-drop.ts";
import { errorCode } from "../src/core/errors.ts";
import type { OpsError } from "../src/core/errors.ts";
import type { NormalizedRow, Provenance } from "../src/core/types.ts";
import {
  DEGRADED_COL_REF,
  DEGRADED_ROW_REF,
  batchFetchedAt,
  contentHash,
  contentHashFrom,
  stampRow,
  stampRowDegraded,
  stampRowOnce,
} from "../src/provenance/stamp.ts";
import type { StampInput } from "../src/provenance/stamp.ts";
import {
  PROVENANCE_FIELDS,
  canMarkDone,
  collectProvenanceResult,
  provenanceAuditReport,
  verifyProvenance,
} from "../src/provenance/verify.ts";
import {
  buildTrace,
  sampleBackReference,
  traceSize,
  verifyTraceCounts,
} from "../src/provenance/trace.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(HERE, "samples", "2026-10-dept-income.xlsx");
const FETCHED_AT = "2026-11-20T09:00:00+08:00";
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function readSample(): Promise<Awaited<ReturnType<typeof readXlsxDrop>>> {
  return readXlsxDrop({
    file: SAMPLE,
    sheet: "科室收入表",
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
  });
}

function makeRow(index: number, systemId: string, reportId: string): NormalizedRow {
  return {
    period: "2026-10",
    system_id: systemId,
    report_id: reportId,
    dept_code: `D${String(index).padStart(4, "0")}`,
    dept_name_raw: `科室${index}`,
    metric: "床位费(元)",
    value: 100 + index,
    unit: "CNY",
    filter: { period: "2026-10" },
    provenance: stampRow({
      adapter: "sql-view",
      sourceSystem: systemId,
      reportName: reportId,
      filterDesc: "期间=2026-10",
      rowRef: `R${index + 1}`,
      colRef: "C3",
      fetchedAt: FETCHED_AT,
      scriptId: `${systemId}.${reportId}`,
      scriptVersion: 1,
    }),
  };
}

function stampInputFrom(prov: Provenance): StampInput {
  return {
    adapter: prov.adapter,
    sourceSystem: prov.source_system,
    reportName: prov.report_name,
    filterDesc: prov.filter_desc,
    rowRef: prov.row_ref,
    colRef: prov.col_ref,
    fetchedAt: prov.fetched_at,
    scriptId: prov.script_id,
    scriptVersion: prov.script_version,
  };
}

function captureIncomplete(action: () => unknown): OpsError {
  try {
    action();
  } catch (error) {
    assert.equal(errorCode(error), "ERR_PROVENANCE_INCOMPLETE");
    return error as OpsError;
  }
  assert.fail("期望抛出 ERR_PROVENANCE_INCOMPLETE");
}

function sampleTrace(rows: NormalizedRow[]) {
  return buildTrace({
    batch: "2026-10",
    period: "2026-10",
    generated_at: FETCHED_AT,
    rows,
    glossaryVersion: "v3",
    toolVersions: { "his-ops.dept-income": 1 },
    durations: { "xlsx-drop": 120 },
    failedCells: 3,
    degraded: false,
  });
}

test("T26 每格来源戳逐字段完整，批内 fetched_at 一致，哈希可复算且与留痕一致", async () => {
  const { rows } = await readSample();
  assert.equal(rows.length, 83);

  for (const row of rows) {
    for (const field of PROVENANCE_FIELDS) {
      const value = row.provenance[field];
      assert.ok(value !== undefined && value !== null && String(value).trim() !== "", `${field} 不得为空`);
    }
    assert.match(row.provenance.row_ref, /^R\d+$/);
    assert.match(row.provenance.col_ref, /^[A-Z]+\d+$/);
    assert.equal(row.provenance.fetched_at, FETCHED_AT, "批内起跑时刻必须一致");
    assert.match(contentHash(row), /^[0-9a-f]{64}$/);
    assert.equal(
      contentHash(row),
      contentHashFrom([
        row.period,
        row.system_id,
        row.report_id,
        row.dept_code,
        row.metric,
        row.value,
      ]),
      "内容哈希与泛化哈希算法一致",
    );
  }

  const trace = sampleTrace(rows);
  trace.rows.forEach((traceRow, index) => {
    const row = rows[index];
    assert.ok(row);
    assert.equal(traceRow.seq, index + 1);
    assert.deepEqual(traceRow.provenance, row.provenance);
    assert.equal(traceRow.content_hash, contentHash(row), "留痕哈希可对底表复算");
  });
});

test("T26 batchFetchedAt 归一批内起跑时刻，非法时刻按不齐备拒绝", () => {
  assert.equal(batchFetchedAt(new Date("2026-11-20T01:00:00Z")), "2026-11-20T01:00:00.000Z");
  assert.equal(batchFetchedAt(FETCHED_AT), FETCHED_AT, "带时区字符串原样保留");
  assert.match(batchFetchedAt("2026-11-20 09:00:00"), ISO_WITH_ZONE);
  assert.match(batchFetchedAt(), ISO_WITH_ZONE);
  captureIncomplete(() => batchFetchedAt("不是时间"));
});

test("T26 缺坐标降级有标记，重复盖章不产生重复戳", async () => {
  const { rows } = await readSample();
  const first = rows[0];
  assert.ok(first);

  const missingRow = stampRowDegraded({
    adapter: "cdp-snapshot",
    sourceSystem: "HIS 页面",
    reportName: "科室收入表",
    filterDesc: "期间=2026-10",
    colRef: "C3",
    fetchedAt: FETCHED_AT,
    scriptId: "his-ops.snapshot",
    scriptVersion: 1,
  });
  assert.deepEqual(missingRow.degraded_fields, ["row_ref"]);
  assert.equal(missingRow.provenance.row_ref, DEGRADED_ROW_REF);
  assert.equal(missingRow.provenance.col_ref, "C3");

  const missingBoth = stampRowDegraded({
    adapter: "http-report",
    sourceSystem: "报表接口",
    reportName: "科室收入表",
    filterDesc: "期间=2026-10",
    fetchedAt: FETCHED_AT,
    scriptId: "his-ops.http",
    scriptVersion: 1,
  });
  assert.deepEqual(missingBoth.degraded_fields, ["row_ref", "col_ref"]);
  assert.equal(missingBoth.provenance.row_ref, DEGRADED_ROW_REF);
  assert.equal(missingBoth.provenance.col_ref, DEGRADED_COL_REF);

  const input = stampInputFrom(first.provenance);
  assert.deepEqual(stampRow(input), stampRow(input), "相同输入盖章结果恒定");
  assert.equal(Object.keys(stampRow(input)).length, PROVENANCE_FIELDS.length, "戳不叠加重复键");

  const once = stampRowOnce(first, input);
  assert.strictEqual(stampRowOnce(once, input), once, "已有等价戳时原样返回，不重复盖章");
  assert.equal(Object.keys(once).length, Object.keys(first).length);
});

test("T27 齐备样例通过门禁：齐备率 100%、分组一致、无敏感字段、可标 done", async () => {
  const { rows } = await readSample();
  const result = verifyProvenance(rows, sampleTrace(rows).rows, rows.length);

  assert.equal(result.ok, true);
  assert.equal(result.completeness.rate, 1);
  assert.equal(result.completeness.filled, 83);
  assert.equal(result.completeness.incomplete_cells.length, 0);
  assert.equal(result.counts.ok, true);
  assert.equal(result.counts.groups.length, 1);
  assert.deepEqual(
    {
      system_id: result.counts.groups[0]?.system_id,
      report_id: result.counts.groups[0]?.report_id,
      bottom: result.counts.groups[0]?.bottom,
      trace: result.counts.groups[0]?.trace,
    },
    { system_id: "his-ops", report_id: "dept-income", bottom: 83, trace: 83 },
  );
  assert.equal(result.sensitive.hits.length, 0);
  assert.ok(result.sensitive.scanned_fields > 0);
  assert.equal(canMarkDone(result), true);
});

test("T27 三类不齐备样例全部抛 ERR_PROVENANCE_INCOMPLETE 且阻止 done", async () => {
  const { rows } = await readSample();
  const traceRows = sampleTrace(rows).rows;

  // 1) 抽掉一格 provenance
  const missingProv = rows.map((row, index) =>
    index === 0 ? { ...row, provenance: undefined as unknown as Provenance } : row,
  );
  const missingPreview = collectProvenanceResult(missingProv, traceRows, rows.length);
  assert.equal(missingPreview.completeness.incomplete_cells.length, 1);
  assert.deepEqual(missingPreview.completeness.incomplete_cells[0]?.missing_fields, [...PROVENANCE_FIELDS]);
  assert.equal(canMarkDone(missingPreview), false);
  const err1 = captureIncomplete(() => verifyProvenance(missingProv, traceRows, rows.length));
  assert.equal(err1.detail.blocks_done, true);
  assert.deepEqual(err1.detail.incomplete_cells, missingPreview.completeness.incomplete_cells);

  // 2) 留痕多一行
  const extraTrace = [...traceRows, { ...(traceRows[0] ?? {}) }];
  const extraPreview = collectProvenanceResult(rows, extraTrace, rows.length);
  assert.equal(extraPreview.counts.ok, false);
  assert.equal(extraPreview.counts.trace, 84);
  assert.equal(canMarkDone(extraPreview), false);
  captureIncomplete(() => verifyProvenance(rows, extraTrace, rows.length));

  // 3) 导出包出现疑似住院号字段
  const sensitiveTrace = traceRows.map((item) => ({ ...item, 住院号: "20261000123" }));
  const sensitivePreview = collectProvenanceResult(rows, sensitiveTrace, rows.length);
  assert.ok(sensitivePreview.sensitive.hits.length >= 83);
  assert.match(sensitivePreview.sensitive.hits[0]?.path ?? "", /住院号/);
  assert.equal(canMarkDone(sensitivePreview), false);
  captureIncomplete(() => verifyProvenance(rows, sensitiveTrace, rows.length));
});

test("T27 按 system_id + report_id 分组逐组核对留痕与底表行数", () => {
  const rows = [
    makeRow(0, "his-ops", "dept-income"),
    makeRow(1, "his-ops", "dept-income"),
    makeRow(2, "his-ops", "dept-cost"),
    makeRow(3, "finance-ops", "income"),
    makeRow(4, "finance-ops", "income"),
    makeRow(5, "finance-ops", "income"),
  ];
  const traceRows = buildTrace({
    batch: "2026-10",
    period: "2026-10",
    generated_at: FETCHED_AT,
    rows,
  }).rows;

  const result = verifyProvenance(rows, traceRows, rows.length);
  assert.equal(result.counts.groups.length, 3);
  assert.deepEqual(
    result.counts.groups.map((group) => [group.system_id, group.report_id, group.bottom, group.trace]),
    [
      ["finance-ops", "income", 3, 3],
      ["his-ops", "dept-cost", 1, 1],
      ["his-ops", "dept-income", 2, 2],
    ],
  );
  assert.ok(result.counts.groups.every((group) => group.equal));

  // 故意让其中一组少一行留痕：总数与分组数同时不一致
  const shortTrace = traceRows.filter((_, index) => index !== 3);
  const bad = collectProvenanceResult(rows, shortTrace, rows.length);
  assert.equal(bad.counts.ok, false);
  assert.equal(bad.counts.groups.find((group) => group.system_id === "finance-ops")?.equal, false);
  captureIncomplete(() => verifyProvenance(rows, shortTrace, rows.length));
});

test("T27 齐备度报告含齐备率 / 分组对照 / 敏感字段数 / 文号条款", async () => {
  const { rows } = await readSample();
  const ok = verifyProvenance(rows, sampleTrace(rows).rows, rows.length);
  const report = provenanceAuditReport(ok);
  for (const token of [
    "齐备率",
    "100.00%",
    "分组行数对照",
    "扫描到的敏感字段数",
    "国家医疗保障局令第 2 号",
    "第二十一条",
    "第二十五条",
    "允许标 done：是",
  ]) {
    assert.ok(report.includes(token), `报告应包含「${token}」`);
  }

  const bad = collectProvenanceResult(
    rows,
    rows.length > 0 ? [{ ...(sampleTrace(rows).rows[0] ?? {}), 住院号: "X" }] : [],
    rows.length,
  );
  const badReport = provenanceAuditReport(bad);
  assert.match(badReport, /扫描到的敏感字段数：1/);
  assert.match(badReport, /未通过/);
  assert.match(badReport, /允许标 done：否/);
});

test("T28 留痕逐行有序、含批次元信息，行数严格相等", async () => {
  const { rows } = await readSample();
  const trace = sampleTrace(rows);

  assert.equal(trace.batch, "2026-10");
  assert.equal(trace.period, "2026-10");
  assert.equal(trace.generated_at, FETCHED_AT);
  assert.equal(trace.glossary_version, "v3");
  assert.deepEqual(trace.tool_versions, { "his-ops.dept-income": 1 });
  assert.deepEqual(trace.durations_ms, { "xlsx-drop": 120 });
  assert.deepEqual(trace.row_counts_by_adapter, { "xlsx-drop": 83 });
  assert.equal(trace.failed_cells, 3);
  assert.equal(trace.degraded, false);
  assert.equal(trace.row_count, 83);
  assert.equal(trace.rows.length, 83);
  assert.deepEqual(
    trace.rows.map((row) => row.seq),
    Array.from({ length: 83 }, (_, index) => index + 1),
  );
  assert.equal(verifyTraceCounts(trace, 83), true);
  assert.equal(verifyTraceCounts(trace, 84), false);
  assert.equal(verifyTraceCounts(trace, 82), false);
});

test("T28 S3 row_ref 真实回指抽查通过，越界坐标与降级戳回指失败", async () => {
  const { rows } = await readSample();
  const trace = sampleTrace(rows);

  const back = sampleBackReference(trace, rows);
  assert.equal(back.ok, true, back.detail);
  assert.match(back.detail, /R4\/C3/);
  assert.match(back.detail, /D0101/);

  const outOfRange = buildTrace({
    batch: "2026-10",
    period: "2026-10",
    generated_at: FETCHED_AT,
    rows: rows.map((row, index) =>
      index === 0
        ? { ...row, provenance: { ...row.provenance, row_ref: "R99999" } }
        : row,
    ),
  });
  const bad = sampleBackReference(outOfRange, rows);
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /R99999/);

  const allDegraded = buildTrace({
    batch: "2026-10",
    period: "2026-10",
    generated_at: FETCHED_AT,
    rows: rows.map((row) => ({
      ...row,
      provenance: { ...row.provenance, row_ref: DEGRADED_ROW_REF, col_ref: DEGRADED_COL_REF },
    })),
  });
  const degraded = sampleBackReference(allDegraded, rows);
  assert.equal(degraded.ok, false);
  assert.match(degraded.detail, /降级/);
});

test("T28 留痕体积在阈值内且不重复存 basis 长文本", async () => {
  const { rows } = await readSample();
  const trace = sampleTrace(rows);
  const size = traceSize(trace);
  const serialized = JSON.stringify(trace);

  assert.ok(size > 0);
  assert.ok(size < 200 * 1024, `留痕体积 ${size} 字节应在阈值内`);
  assert.ok(size < rows.length * 2000, `单行留痕均值过大：${size / rows.length}`);
  assert.equal(size, Buffer.byteLength(serialized, "utf8"));
  assert.equal(serialized.includes("basis"), false, "basis 长文本不进留痕");
  assert.equal(serialized.includes("dept_name_raw"), false, "底表已有字段不重复进留痕");
});
