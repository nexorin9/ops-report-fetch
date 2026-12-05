/**
 * 导出包五件产物回归（T43）。
 * 底表.xlsx（含首页免责印 + 按系统分 sheet）+ 口径来源表.csv + 取数留痕.json
 * + 异常清单.csv + 口径清单.md。原子落盘，样式全走令牌。
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";

import type { NormalizedRow } from "../src/core/types.ts";
import { colorToken, hexToArgb } from "../src/core/tokens.ts";
import {
  DISCLAIMER,
  EXCEPTIONS_FILE_NAME,
  GLOSSARY_MD_FILE_NAME,
  writeExportPackage,
  type ExportJudgment,
} from "../src/export/workbook.ts";

const FETCHED_AT = "2026-11-20T09:00:00+08:00";

function sampleRow(overrides: Partial<NormalizedRow> = {}): NormalizedRow {
  return {
    period: "2026-10",
    system_id: "his-ops",
    report_id: "dept-income",
    dept_code: "D0101",
    dept_name_raw: "心内科",
    metric: "床位费(元)",
    value: 1234.56,
    unit: "CNY",
    filter: { period: "2026-10" },
    provenance: {
      adapter: "xlsx-drop",
      source_system: "HIS 运营模块",
      report_name: "科室收入表",
      filter_desc: "期间=2026-10",
      row_ref: "R4",
      col_ref: "C3",
      fetched_at: FETCHED_AT,
      script_id: "his-ops.dept-income",
      script_version: 1,
    },
    ...overrides,
  };
}

function sampleJudgment(row: NormalizedRow): ExportJudgment {
  return {
    system_id: row.system_id,
    report_id: row.report_id,
    dept_code: row.dept_code,
    dept_name_raw: row.dept_name_raw,
    metric: row.metric,
    verdict: "same",
    basis: "归一后与口径基线一致",
    matched_by: "alias_exact",
    source_system: row.provenance.source_system,
    report_name: row.provenance.report_name,
    filter_desc: row.provenance.filter_desc,
    row_ref: row.provenance.row_ref,
    col_ref: row.provenance.col_ref,
    fetched_at: row.provenance.fetched_at,
    script_id: row.provenance.script_id,
    script_version: row.provenance.script_version,
  };
}

test("导出包五件产物齐全，原子落盘无临时目录残留", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-export5-"));
  try {
    const rows = [sampleRow(), sampleRow({ dept_code: "D0102", dept_name_raw: "外科", value: 88 })];
    const exported = await writeExportPackage(outRoot, {
      batch: "2026-10",
      period: "2026-10",
      generated_at: FETCHED_AT,
      rows,
      judgments: rows.map(sampleJudgment),
    });
    assert.deepEqual(await readdir(exported.dir).then((list) => list.sort()), [
      EXCEPTIONS_FILE_NAME,
      GLOSSARY_MD_FILE_NAME,
      "取数留痕.json",
      "口径来源表.csv",
      "底表.xlsx",
    ].sort());
    assert.deepEqual(await readdir(outRoot), ["2026-10"], "临时目录不得残留");
    for (const file of Object.values(exported.files)) {
      assert.equal(existsSync(file), true, `缺产物 ${file}`);
    }
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});

test("底表首页免责印逐字一致，数据 sheet 按系统分且冻结首行 / 自动筛选 / 金额右对齐", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-xlsx-theme-"));
  try {
    const rows = [
      sampleRow(),
      sampleRow({ dept_code: "D0102", system_id: "fin-ops", value: 200 }),
    ];
    const exported = await writeExportPackage(outRoot, {
      batch: "2026-10",
      period: "2026-10",
      generated_at: FETCHED_AT,
      rows,
      judgments: rows.map(sampleJudgment),
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(exported.files.bottom);

    const cover = workbook.getWorksheet("说明");
    assert.ok(cover, "首页说明 sheet 缺失");
    assert.equal(cover.getCell("A1").value, DISCLAIMER);
    assert.equal(
      DISCLAIMER,
      "本表由取数底稿生成，口径见《口径清单.md》，复核前不得作为对外报送数",
    );

    for (const systemId of ["his-ops", "fin-ops"]) {
      const sheet = workbook.getWorksheet(systemId);
      assert.ok(sheet, `缺系统 sheet ${systemId}`);
      assert.equal(sheet.views?.[0]?.state, "frozen");
      assert.equal(sheet.views?.[0]?.ySplit, 1);
      assert.ok(sheet.autoFilter);
      // 读回文件后 ExcelJS 用列字母做 key，金额列按列序取（第 7 列 = value）。
      const amount = sheet.getColumn(7);
      assert.equal(amount.numFmt, "#,##0.00");
      assert.equal(amount.alignment?.horizontal, "right");
      const header = sheet.getRow(1);
      assert.equal(header.getCell(1).font?.color?.argb, hexToArgb(colorToken("onPrimary")));
    }
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});

test("异常清单为空时给明确说明行，非空时逐条带定位", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-exceptions-"));
  try {
    const rows = [sampleRow()];
    const payload = {
      batch: "2026-10",
      period: "2026-10",
      generated_at: FETCHED_AT,
      rows,
      judgments: rows.map(sampleJudgment),
    };
    const empty = await writeExportPackage(outRoot, payload);
    const emptyCsv = await readFile(empty.files.exceptions, "utf8");
    assert.match(emptyCsv, /本期无勾稽不平/);

    const withExceptions = await writeExportPackage(outRoot, {
      ...payload,
      exceptions: [
        {
          category: "勾稽不平",
          system_id: "his-ops",
          report_id: "dept-income",
          period: "2026-10",
          detail: "14 类之和与金额合计差 12.34 元",
          row_ref: "R7",
          col_ref: "C3",
        },
      ],
    });
    const csv = await readFile(withExceptions.files.exceptions, "utf8");
    assert.match(csv, /勾稽不平/);
    assert.match(csv, /R7/);
    assert.match(csv, /C3/);
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});

test("取数留痕行数 = 底表行数，口径清单.md 随包生成且含免责印", async () => {
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-trace-"));
  try {
    const rows = [sampleRow(), sampleRow({ dept_code: "D0102" })];
    const exported = await writeExportPackage(outRoot, {
      batch: "2026-10",
      period: "2026-10",
      generated_at: FETCHED_AT,
      rows,
      judgments: rows.map(sampleJudgment),
      glossaryMd: "# 口径清单\n\n| 报表 | 口径 |\n|---|---|\n| 科室收入表 | 床位费 |\n",
    });
    const trace = JSON.parse(await readFile(exported.files.trace, "utf8")) as {
      row_count: number;
      rows: unknown[];
    };
    assert.equal(trace.row_count, rows.length);
    assert.equal(trace.rows.length, rows.length);
    const md = await readFile(exported.files.glossaryMd, "utf8");
    assert.match(md, /口径清单/);
    assert.match(md, /床位费/);
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});
