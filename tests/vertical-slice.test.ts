/**
 * 竖切回归：真实形态样例 → 带来源戳的 NormalizedRow → 四值判定 → 导出包。
 *
 * 这组断言守的是本轮主路径的底线：
 *   1. 脏数据（合计行 / 空行 / 缺科室编码 / 金额不可解析 / 空值）不混进底表；
 *   2. 每个格子都带可回指的来源戳；
 *   3. 四值判定互斥，且「同名不同义」判 different 不归并；
 *   4. 取数留痕行数 = 底表行数（R4 / R5 的可核对形式）。
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readXlsxDrop } from "../src/adapters/xlsx-drop.ts";
import { writeExportPackage } from "../src/export/workbook.ts";
import { judgeHeader } from "../src/mapping/decide.ts";
import { parseHeader } from "../src/mapping/normalize.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.join(HERE, "samples", "2026-10-dept-income.xlsx");
const FETCHED_AT = "2026-11-20T09:00:00+08:00";

async function readSample() {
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

test("样例读出 83 个可采信格，脏数据全部落到被拒/跳过里", async () => {
  const result = await readSample();

  assert.equal(result.headerRow, 3, "列名应在第 3 行（前两行是双表头）");
  assert.equal(result.rows.length, 83);
  assert.equal(result.rejected.length, 3);
  assert.equal(result.skipped.length, 2);

  const codes = result.rejected.map((entry) => entry.code).sort();
  assert.deepEqual(codes, ["ERR_EMPTY_CELL", "ERR_MISSING_DEPT_CODE", "ERR_PARSE_AMOUNT"]);

  const reasons = result.skipped.map((entry) => entry.reason).sort();
  assert.deepEqual(reasons, ["合计行", "空行"]);

  // 合计行与空行不得出现在底表里
  const deptNames = new Set(result.rows.map((row) => row.dept_name_raw));
  assert.equal(deptNames.has("合计"), false);
});

test("每一格都带可回指的来源戳，且批次内抓取时刻一致", async () => {
  const result = await readSample();
  for (const row of result.rows) {
    assert.match(row.provenance.row_ref, /^R\d+$/);
    assert.match(row.provenance.col_ref, /^[A-Z]+\d+$/);
    assert.equal(row.provenance.fetched_at, FETCHED_AT);
    assert.equal(row.provenance.adapter, "xlsx-drop");
    assert.equal(row.provenance.script_id, "his-ops.dept-income");
    assert.equal(row.provenance.script_version, 1);
  }
  // 行坐标能回指到原始行：第 4 行是第一行数据
  const first = result.rows[0];
  assert.equal(first?.provenance.row_ref, "R4");
  assert.equal(first?.provenance.col_ref, "C3");
  assert.equal(first?.dept_code, "D0101");
});

test("GB18030 导出的生僻字按原样读出，不乱码", async () => {
  const result = await readSample();
  const names = new Set(result.rows.map((row) => row.dept_name_raw));
  assert.equal(names.has("𠀀院区肿瘤科"), true);
});

test("四值判定互斥：同名不同义判不同口径，不归并", async () => {
  const same = judgeHeader(parseHeader("床位费(元)"));
  assert.equal(same.verdict, "same");
  assert.equal(same.need_human, false);
  assert.match(same.basis, /床位费\(元\)/);

  const different = judgeHeader(parseHeader("科室业务收入(含药品)"));
  assert.equal(different.verdict, "different");
  assert.equal(different.need_human, true);
  assert.match(different.basis, /不归并/);

  const undecidable = judgeHeader(parseHeader("药耗加成(元)"));
  assert.equal(undecidable.verdict, "undecidable");
  assert.equal(undecidable.need_human, true);

  // 互斥：同一列头只能得到一个结论
  const verdicts = new Set([same.verdict, different.verdict, undecidable.verdict]);
  assert.equal(verdicts.size, 3);
});

test("导出包原子落盘，取数留痕行数 = 底表行数", async () => {
  const result = await readSample();
  const outRoot = await mkdtemp(path.join(tmpdir(), "opsfetch-export-"));
  try {
    const exported = await writeExportPackage(outRoot, {
      batch: "2026-10",
      period: "2026-10",
      generated_at: FETCHED_AT,
      rows: result.rows,
      judgments: result.rows.map((row) => {
        const verdict = judgeHeader(parseHeader(row.metric));
        return {
          system_id: row.system_id,
          report_id: row.report_id,
          dept_code: row.dept_code,
          dept_name_raw: row.dept_name_raw,
          metric: row.metric,
          verdict: verdict.verdict,
          basis: verdict.basis,
          matched_by: verdict.matched_by,
          source_system: row.provenance.source_system,
          report_name: row.provenance.report_name,
          filter_desc: row.provenance.filter_desc,
          row_ref: row.provenance.row_ref,
          col_ref: row.provenance.col_ref,
          fetched_at: row.provenance.fetched_at,
          script_id: row.provenance.script_id,
          script_version: row.provenance.script_version,
        };
      }),
    });

    const trace = JSON.parse(await readFile(exported.files.trace, "utf8")) as {
      row_count: number;
      rows: Array<{ content_hash: string; provenance: { row_ref: string } }>;
    };
    assert.equal(trace.row_count, result.rows.length);
    assert.equal(trace.rows.length, result.rows.length);
    assert.match(trace.rows[0]?.content_hash ?? "", /^[0-9a-f]{64}$/);

    // 原子落盘：临时目录不得残留
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(outRoot);
    assert.deepEqual(entries, ["2026-10"]);
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});
