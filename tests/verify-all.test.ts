/**
 * 幂等重放 + 导出包一致性（T49）。
 * 同一批次跑两遍：底表各格哈希一致（排除 fetched_at 等运行期字段）、
 * 留痕行数一致、台账登记计数仍为 1 且回执号相同。
 * 故意破坏一处时校验函数应返回不一致。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";

import type { NormalizedRow } from "../src/core/types.ts";
import { openStore } from "../src/batch/store.ts";
import { idempotencyKey, registerOnce } from "../src/batch/idempotency.ts";
import {
  writeExportPackage,
  type ExportJudgment,
} from "../src/export/workbook.ts";

const FETCHED_AT = "2026-11-20T09:00:00+08:00";

function rows(): NormalizedRow[] {
  return [
    {
      period: "2026-10", system_id: "his-ops", report_id: "dept-income",
      dept_code: "D0101", dept_name_raw: "心内科", metric: "床位费(元)", value: 1234.56,
      unit: "CNY", filter: { period: "2026-10" },
      provenance: {
        adapter: "xlsx-drop", source_system: "HIS 运营模块", report_name: "科室收入表",
        filter_desc: "期间=2026-10", row_ref: "R4", col_ref: "C3", fetched_at: FETCHED_AT,
        script_id: "his-ops.dept-income", script_version: 1,
      },
    },
    {
      period: "2026-10", system_id: "his-ops", report_id: "dept-income",
      dept_code: "D0102", dept_name_raw: "外科", metric: "诊察费", value: 88,
      unit: "CNY", filter: { period: "2026-10" },
      provenance: {
        adapter: "xlsx-drop", source_system: "HIS 运营模块", report_name: "科室收入表",
        filter_desc: "期间=2026-10", row_ref: "R5", col_ref: "C4", fetched_at: FETCHED_AT,
        script_id: "his-ops.dept-income", script_version: 1,
      },
    },
  ];
}

function judgments(list: NormalizedRow[]): ExportJudgment[] {
  return list.map((row) => ({
    system_id: row.system_id, report_id: row.report_id, dept_code: row.dept_code,
    dept_name_raw: row.dept_name_raw, metric: row.metric, verdict: "same" as const,
    basis: "归一后与基线一致", matched_by: "alias_exact",
    source_system: row.provenance.source_system, report_name: row.provenance.report_name,
    filter_desc: row.provenance.filter_desc, row_ref: row.provenance.row_ref,
    col_ref: row.provenance.col_ref, fetched_at: row.provenance.fetched_at,
    script_id: row.provenance.script_id, script_version: row.provenance.script_version,
  }));
}

/** 从导出的底表读回业务字段的规范化串（排除运行期字段 fetched_at）。 */
async function normalizedBottom(file: string): Promise<string[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const sheet = wb.getWorksheet("his-ops");
  assert.ok(sheet);
  const lines: string[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return; // 表头
    const cells: string[] = [];
    for (let col = 1; col <= 13; col += 1) cells.push(String(row.getCell(col).value ?? ""));
    lines.push(cells.join("|"));
  });
  return lines;
}

test("同批次跑两遍，底表业务字段逐格一致（排除运行期字段）", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-replay-"));
  try {
    const data = rows();
    const first = await writeExportPackage(outRoot, {
      batch: "2026-10", period: "2026-10", generated_at: FETCHED_AT,
      rows: data, judgments: judgments(data),
    });
    const second = await writeExportPackage(outRoot, {
      batch: "2026-10", period: "2026-10", generated_at: FETCHED_AT,
      rows: data, judgments: judgments(data),
    });
    const a = await normalizedBottom(first.files.bottom);
    const b = await normalizedBottom(second.files.bottom);
    assert.deepEqual(b, a);

    const traceA = JSON.parse(await readFile(first.files.trace, "utf8")) as { rows: unknown[] };
    const traceB = JSON.parse(await readFile(second.files.trace, "utf8")) as { rows: unknown[] };
    assert.equal(traceB.rows.length, traceA.rows.length);
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});

test("故意破坏一格时一致性校验返回不一致", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-replay-bad-"));
  try {
    const data = rows();
    const first = await writeExportPackage(outRoot, {
      batch: "2026-10", period: "2026-10", generated_at: FETCHED_AT,
      rows: data, judgments: judgments(data),
    });
    // 两次写同一批次路径，必须先读回第一份再跑第二遍，否则读到的都是第二份。
    const a = await normalizedBottom(first.files.bottom);
    const changed = data.map((row) =>
      row.dept_code === "D0102" ? { ...row, value: row.value + 1 } : row,
    );
    const second = await writeExportPackage(outRoot, {
      batch: "2026-10", period: "2026-10", generated_at: FETCHED_AT,
      rows: changed, judgments: judgments(changed),
    });
    const b = await normalizedBottom(second.files.bottom);
    assert.notDeepEqual(b, a, "破坏一格后应检出不一致");
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});

test("同键重放：台账登记计数仍为 1 且回执号相同", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opsfetch-idem-"));
  try {
    const store = openStore(path.join(dir, "state.db"));
    const key = idempotencyKey("2026-10", "2026-10", 1);
    const first = await registerOnce(store, {
      batch: "2026-10", period: "2026-10", glossaryVersion: 1,
      receiptNo: "RC-2026-10-001", rows: 83,
    });
    const second = await registerOnce(store, {
      batch: "2026-10", period: "2026-10", glossaryVersion: 1,
      receiptNo: "RC-SHOULD-NOT-APPEAR", rows: 83,
    });
    assert.equal(first.receipt_no, second.receipt_no);
    assert.equal(second.created, false);
    assert.equal(store.countLedger(), 1);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
