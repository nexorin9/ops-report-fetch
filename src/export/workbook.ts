/**
 * 导出包：底表.xlsx + 口径来源表.csv + 取数留痕.json。
 *
 * 原子落盘：先写临时目录 out/.tmp-<批次>-<pid>/，全部产物写齐后再改名到 out/<批次>/。
 * 改写自源产品 `src/output-sink.ts` 的 `bufferOutput()` / `flushSink()` ——
 * 硬停时丢弃业务输出，不留半份产物。
 *
 * 留痕与底表严格等行：留痕行数 = 底表行数（R4 / R5 的可核对形式）。
 */

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import ExcelJS from "exceljs";

import { OpsError } from "../core/errors.ts";
import type { NormalizedRow, Verdict } from "../core/types.ts";
import { VERDICT_LABELS } from "../core/types.ts";
import { contentHash } from "../provenance/stamp.ts";
import { applyBottomSheetTheme, bottomSheetColumns } from "./xlsx-theme.ts";

export const BOTTOM_SHEET_NAME = "底表.xlsx";
export const GLOSSARY_SHEET_NAME = "口径来源表.csv";
export const TRACE_FILE_NAME = "取数留痕.json";
export const EXCEPTIONS_FILE_NAME = "异常清单.csv";
export const GLOSSARY_MD_FILE_NAME = "口径清单.md";

/** 首页免责印：逐字固定，防止底表被当成权威数直接上报。 */
export const DISCLAIMER =
  "本表由取数底稿生成，口径见《口径清单.md》，复核前不得作为对外报送数";

/** 异常清单的一类条目：勾稽不平 / 未落位 / 未绑定 / 歧义 / 失败格。 */
export type ExceptionEntry = {
  category: "勾稽不平" | "未落位" | "未绑定" | "歧义" | "失败格";
  system_id: string;
  report_id: string;
  period: string;
  detail: string;
  row_ref: string;
  col_ref: string;
};

/** 一格的口径判定 + 来源戳，落到《口径来源表》。 */
export type ExportJudgment = {
  system_id: string;
  report_id: string;
  dept_code: string;
  dept_name_raw: string;
  metric: string;
  verdict: Verdict;
  basis: string;
  matched_by: string;
  source_system: string;
  report_name: string;
  filter_desc: string;
  row_ref: string;
  col_ref: string;
  fetched_at: string;
  script_id: string;
  script_version: number;
};

export type ExportPayload = {
  batch: string;
  period: string;
  generated_at: string;
  rows: NormalizedRow[];
  judgments: ExportJudgment[];
  /** 异常清单条目（可选，缺省时给出「无异常」说明行而非空表） */
  exceptions?: ExceptionEntry[];
  /** 《口径清单.md》正文（由口径自描述模块生成，可选） */
  glossaryMd?: string;
};

export type ExportResult = {
  dir: string;
  files: {
    bottom: string;
    glossary: string;
    trace: string;
    exceptions: string;
    glossaryMd: string;
  };
  row_count: number;
  judgment_count: number;
};

/**
 * 写导出包。任一步失败都不留下半份产物。
 */
export async function writeExportPackage(
  outRoot: string,
  payload: ExportPayload,
): Promise<ExportResult> {
  const target = path.join(outRoot, payload.batch);
  const tmp = path.join(outRoot, `.tmp-${payload.batch}-${process.pid}`);
  const old = path.join(outRoot, `.old-${payload.batch}-${process.pid}`);

  await rm(tmp, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });

  try {
    await writeBottomWorkbook(path.join(tmp, BOTTOM_SHEET_NAME), payload);
    await writeGlossaryCsv(path.join(tmp, GLOSSARY_SHEET_NAME), payload);
    await writeTraceJson(path.join(tmp, TRACE_FILE_NAME), payload);
    await writeExceptionsCsv(path.join(tmp, EXCEPTIONS_FILE_NAME), payload);
    await writeGlossaryMd(path.join(tmp, GLOSSARY_MD_FILE_NAME), payload);
  } catch (error) {
    await rm(tmp, { recursive: true, force: true });
    throw error;
  }

/**
 * 判断「目标不存在」。
 *
 * 标准 Node 返回 code=ENOENT；某些受管文件系统（沙箱/网络盘 shim）会把
 * rename 一个不存在的源返回 code=EIO，但 message 仍是
 * "No such file or directory (os error 2)"。两种都算「不存在」，
 * 否则原子落盘会在「旧目录本来就没有」这一正常路径上误抛。
 */
function isNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return true;
  return /no such file or directory|os error 2/i.test(error.message);
}

  // 改名落地：目标已存在时先挪走旧目录，改名成功后清掉旧目录。
  let hadOld = false;
  try {
    await rename(target, old);
    hadOld = true;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  try {
    await rename(tmp, target);
  } catch (error) {
    if (hadOld) await rename(old, target).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
    throw new OpsError("ERR_EXPORT_WRITE", `导出包改名失败：${target}`, {
      batch: payload.batch,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (hadOld) await rm(old, { recursive: true, force: true });

  return {
    dir: target,
    files: {
      bottom: path.join(target, BOTTOM_SHEET_NAME),
      glossary: path.join(target, GLOSSARY_SHEET_NAME),
      trace: path.join(target, TRACE_FILE_NAME),
      exceptions: path.join(target, EXCEPTIONS_FILE_NAME),
      glossaryMd: path.join(target, GLOSSARY_MD_FILE_NAME),
    },
    row_count: payload.rows.length,
    judgment_count: payload.judgments.length,
  };
}

/** 底表：按来源系统分 sheet，表头填充 + 冻结首行 + 自动筛选 + 数值右对齐。 */
async function writeBottomWorkbook(file: string, payload: ExportPayload): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ops-report-fetch";
  workbook.created = new Date(payload.generated_at);

  // 首页免责印：独立「说明」sheet 作首页，第一行逐字固定这句免责文案。
  // 与数据 sheet 分开，避免把免责行插进表头破坏冻结首行与自动筛选（A1:P1）。
  const cover = workbook.addWorksheet("说明");
  cover.getCell("A1").value = DISCLAIMER;
  cover.getColumn(1).width = 90;
  const coverMeta: Array<[string, string]> = [
    ["批次", payload.batch],
    ["期间", payload.period],
    ["生成时刻", payload.generated_at],
    ["数据 sheet", "每个来源系统一张，表头冻结、自动筛选、金额列右对齐"],
    ["复核", "按《口径清单.md》口径逐格核对来源戳后，方可作为对外报送数"],
  ];
  coverMeta.forEach(([key, value], index) => {
    cover.getCell(`A${index + 3}`).value = `${key}：${value}`;
  });

  const systems = [...new Set(payload.rows.map((row) => row.system_id))].sort();
  for (const systemId of systems) {
    const sheet = workbook.addWorksheet(systemId);
    sheet.columns = bottomSheetColumns();

    const rows = payload.rows.filter((row) => row.system_id === systemId);
    for (const row of rows) {
      sheet.addRow({
        period: row.period,
        system_id: row.system_id,
        report_id: row.report_id,
        dept_code: row.dept_code,
        dept_name_raw: row.dept_name_raw,
        metric: row.metric,
        value: row.value,
        unit: row.unit,
        source_system: row.provenance.source_system,
        report_name: row.provenance.report_name,
        filter_desc: row.provenance.filter_desc,
        row_ref: row.provenance.row_ref,
        col_ref: row.provenance.col_ref,
        fetched_at: row.provenance.fetched_at,
        script_id: row.provenance.script_id,
        script_version: row.provenance.script_version,
      });
    }

    applyBottomSheetTheme(sheet, rows.length);
  }

  await workbook.xlsx.writeFile(file);
}

/** 口径来源表：一行一格的「口径判定 + 来源戳」，供财务科逐格复核。 */
async function writeGlossaryCsv(file: string, payload: ExportPayload): Promise<void> {
  const header = [
    "期间",
    "系统",
    "报表",
    "科室编码",
    "科室名称",
    "指标列名",
    "口径判定",
    "判定码",
    "命中依据",
    "命中路径",
    "来源系统",
    "报表名称",
    "筛选条件",
    "行坐标",
    "列坐标",
    "抓取时刻",
    "脚本",
    "脚本版本",
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const judgment of payload.judgments) {
    lines.push(
      [
        payload.period,
        judgment.system_id,
        judgment.report_id,
        judgment.dept_code,
        judgment.dept_name_raw,
        judgment.metric,
        VERDICT_LABELS[judgment.verdict],
        judgment.verdict,
        judgment.basis,
        judgment.matched_by,
        judgment.source_system,
        judgment.report_name,
        judgment.filter_desc,
        judgment.row_ref,
        judgment.col_ref,
        judgment.fetched_at,
        judgment.script_id,
        String(judgment.script_version),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  // BOM：财务科用 Excel 直接双击打开不乱码。
  await writeFile(file, "﻿" + lines.join("\r\n") + "\r\n", "utf8");
}

/** 取数留痕：逐行来源戳 + 内容哈希 + 批次级元信息。 */
async function writeTraceJson(file: string, payload: ExportPayload): Promise<void> {
  const trace = {
    batch: payload.batch,
    period: payload.period,
    generated_at: payload.generated_at,
    row_count: payload.rows.length,
    rows: payload.rows.map((row, index) => ({
      seq: index + 1,
      period: row.period,
      system_id: row.system_id,
      report_id: row.report_id,
      dept_code: row.dept_code,
      metric: row.metric,
      value: row.value,
      unit: row.unit,
      content_hash: contentHash(row),
      provenance: row.provenance,
    })),
  };
  await writeFile(file, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
}

/** 异常清单 CSV：勾稽不平 / 未落位 / 未绑定 / 歧义 / 失败格五类，逐条带定位。 */
async function writeExceptionsCsv(file: string, payload: ExportPayload): Promise<void> {
  const header = ["类别", "系统", "报表", "期间", "说明", "行坐标", "列坐标"];
  const lines = [header.map(csvCell).join(",")];
  const entries = payload.exceptions ?? [];
  if (entries.length === 0) {
    lines.push(
      ["无", payload.period, "(全部)", "-", "本期无勾稽不平 / 未落位 / 未绑定 / 歧义 / 失败格", "-", "-"]
        .map(csvCell)
        .join(","),
    );
  } else {
    for (const entry of entries) {
      lines.push(
        [
          entry.category,
          entry.system_id,
          entry.report_id,
          entry.period,
          entry.detail,
          entry.row_ref,
          entry.col_ref,
        ]
          .map(csvCell)
          .join(","),
      );
    }
  }
  await writeFile(file, "﻿" + lines.join("\r\n") + "\r\n", "utf8");
}

/** 《口径清单.md》：由口径自描述模块生成；缺省时给一份最小可读说明，不留空文件。 */
async function writeGlossaryMd(file: string, payload: ExportPayload): Promise<void> {
  const body =
    payload.glossaryMd ??
    [
      "# 口径清单",
      "",
      `期间：${payload.period}　批次：${payload.batch}`,
      "",
      "本期清单正文由口径自描述模块生成；此处为随包占位说明，复核前请补齐口径确认记录。",
      "",
      DISCLAIMER,
      "",
    ].join("\n");
  await writeFile(file, body.endsWith("\n") ? body : `${body}\n`, "utf8");
}

/** CSV 单元格转义：含逗号、引号、换行的一律加引号。 */
function csvCell(value: string): string {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}
