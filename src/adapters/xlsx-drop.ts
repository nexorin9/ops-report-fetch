/**
 * 取数形态 S3：文件投递（厂商把报表包投到 inbox/<period>/*.xlsx）。
 *
 * 这是院内最常见、也最脏的一条路：双表头、合并单元格、列名带单位后缀、
 * 混入「合计」行、空行脏行、GB18030 编码、千分位字符串、日期两种写法。
 * 解析必须逐项处理，并把定位点报到「第几行第几列」，让财务科能回指原始行列。
 *
 * 与源产品的关系：源仓库的 `snapshot` 输出把每个片段标上稳定 ref（`[ref=N]`），
 * 本 adapter 把同一套「可回指」的做法落到表格单元格上 —— 每格产出 row_ref / col_ref。
 */

import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import ExcelJS from "exceljs";
import JSZip from "jszip";

import { OpsError } from "../core/errors.ts";
import type { NormalizedRow, RejectedCell } from "../core/types.ts";
import { parseGroupUnit, parseHeader, toHalfWidth } from "../mapping/normalize.ts";
import { stampRow } from "../provenance/stamp.ts";

export type XlsxDropInput = {
  /** 文件路径 */
  file: string;
  /** sheet 名；缺省取第一个 sheet */
  sheet?: string;
  /** 期间（来自批次计划），格式 YYYY-MM */
  period: string;
  /** 来源系统 id */
  systemId: string;
  /** 报表 id */
  reportId: string;
  /** 来源系统中文名 */
  sourceSystem: string;
  /** 报表中文名 */
  reportName: string;
  /** 取数脚本 id */
  scriptId: string;
  /** 取数脚本版本 */
  scriptVersion: number;
  /** 筛选条件 */
  filter: Record<string, string>;
  /** 筛选条件可读描述 */
  filterDesc: string;
  /** 批次级统一抓取时刻（ISO8601） */
  fetchedAt: string;
};

export type XlsxDropResult = {
  /** 成功归一的行 */
  rows: NormalizedRow[];
  /** 取数阶段被拒的格子（缺字段 / 金额不可解析 / 空值） */
  rejected: RejectedCell[];
  /** 被跳过的行（空行 / 合计行），连同原因一起留痕 */
  skipped: Array<{ row_ref: string; reason: string }>;
  /** 实际读取的 sheet 名 */
  sheetName: string;
  /** 列名所在行号（1 基） */
  headerRow: number;
  /** 识别到的列 */
  columns: Array<{ col: number; col_ref: string; header: string }>;
};

/**
 * 读一份厂商导出的 xlsx，产出统一内部行结构。
 * 编码不一致时先归一再解析；解析不出就报错，不静默取空。
 */
export async function readXlsxDrop(input: XlsxDropInput): Promise<XlsxDropResult> {
  let bytes: Buffer;
  try {
    bytes = await readFile(input.file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new OpsError("ERR_FILE_NOT_FOUND", `取数文件不存在：${input.file}`, { file: input.file });
    }
    throw error;
  }

  const normalized = await normalizeWorkbookEncoding(bytes, input.file);
  const workbook = new ExcelJS.Workbook();
  // exceljs 的 d.ts 部声明了一个与 node:buffer 无关的 Buffer 接口，
  // 这里按其真实契约（接受 Buffer）做一次定点转换。
  await workbook.xlsx.load(normalized as unknown as Parameters<typeof workbook.xlsx.load>[0]);

  const sheet = input.sheet ? workbook.getWorksheet(input.sheet) : workbook.worksheets[0];
  if (!sheet) {
    throw new OpsError(
      "ERR_SHEET_NOT_FOUND",
      `工作簿里找不到 sheet：${input.sheet ?? "(第一个)"}`,
      { file: input.file, sheet: input.sheet ?? "(第一个)" },
    );
  }

  const headerRow = detectHeaderRow(sheet);
  const titleTexts = collectTitleTexts(sheet, headerRow);
  assertPeriodMatches(titleTexts, input.period, input.file);

  const columns = describeColumns(sheet, headerRow);
  const deptCodeCol = findColumn(columns, /编码|代码|科室号|dept_?code/i);
  const deptNameCol = findColumn(columns, /名称|科室名|dept_?name/i);
  if (!deptCodeCol) {
    throw new OpsError("ERR_MISSING_COLUMN", "表头里找不到科室编码列", {
      file: input.file,
      sheet: sheet.name,
      seen: columns.map((c) => c.header).join("、"),
    });
  }
  if (!deptNameCol) {
    throw new OpsError("ERR_MISSING_COLUMN", "表头里找不到科室名称列", {
      file: input.file,
      sheet: sheet.name,
      seen: columns.map((c) => c.header).join("、"),
    });
  }

  const metricColumns = columns.filter(
    (column) => column.col !== deptCodeCol.col && column.col !== deptNameCol.col,
  );

  const rows: NormalizedRow[] = [];
  const rejected: RejectedCell[] = [];
  const skipped: Array<{ row_ref: string; reason: string }> = [];

  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const rowRef = `R${rowNumber}`;

    const deptCodeText = cellText(row.getCell(deptCodeCol.col));
    const deptNameText = cellText(row.getCell(deptNameCol.col));

    const metricTexts = metricColumns.map((column) => cellText(row.getCell(column.col)));
    const rowIsEmpty =
      deptCodeText === "" && deptNameText === "" && metricTexts.every((text) => text === "");
    if (rowIsEmpty) {
      skipped.push({ row_ref: rowRef, reason: "空行" });
      continue;
    }

    if (isTotalRow(deptCodeText) || isTotalRow(deptNameText)) {
      skipped.push({ row_ref: rowRef, reason: "合计行" });
      continue;
    }

    if (deptCodeText.trim() === "") {
      rejected.push({
        code: "ERR_MISSING_DEPT_CODE",
        reason: `缺少科室编码：第 ${rowNumber} 行第 ${deptCodeCol.col} 列为空，无法绑定 HIS 科室主数据`,
        row_ref: rowRef,
        col_ref: deptCodeCol.col_ref,
        metric: deptCodeCol.header,
        dept_code: "",
        dept_name_raw: deptNameText,
      });
      continue;
    }

    for (const column of metricColumns) {
      const rawValue = cellText(row.getCell(column.col));
      if (rawValue.trim() === "") {
        rejected.push({
          code: "ERR_EMPTY_CELL",
          reason: `单元格空值：第 ${rowNumber} 行第 ${column.col} 列「${column.header}」为空，按不填 0 处理`,
          row_ref: rowRef,
          col_ref: column.col_ref,
          metric: column.header,
          dept_code: deptCodeText.trim(),
          dept_name_raw: deptNameText,
        });
        continue;
      }

      let value: number;
      try {
        value = parseAmount(rawValue);
      } catch (error) {
        rejected.push({
          code: "ERR_PARSE_AMOUNT",
          reason: `金额不可解析：第 ${rowNumber} 行第 ${column.col} 列「${column.header}」=「${rawValue}」${
            error instanceof Error ? `（${error.message}）` : ""
          }`,
          row_ref: rowRef,
          col_ref: column.col_ref,
          metric: column.header,
          dept_code: deptCodeText.trim(),
          dept_name_raw: deptNameText,
        });
        continue;
      }

      const header = parseHeader(column.header);
      const unit = header.unit ?? column.groupUnit;
      if (!unit) {
        rejected.push({
          code: "ERR_MISSING_UNIT",
          reason: `缺少单位：第 ${rowNumber} 行第 ${column.col} 列「${column.header}」既无单位后缀，分组表头也没给单位`,
          row_ref: rowRef,
          col_ref: column.col_ref,
          metric: column.header,
          dept_code: deptCodeText.trim(),
          dept_name_raw: deptNameText,
        });
        continue;
      }

      rows.push({
        period: input.period,
        system_id: input.systemId,
        report_id: input.reportId,
        dept_code: deptCodeText.trim(),
        dept_name_raw: deptNameText.trim(),
        metric: column.header,
        value,
        unit,
        filter: input.filter,
        provenance: stampRow({
          adapter: "xlsx-drop",
          sourceSystem: input.sourceSystem,
          reportName: input.reportName,
          filterDesc: input.filterDesc,
          rowRef,
          colRef: column.col_ref,
          fetchedAt: input.fetchedAt,
          scriptId: input.scriptId,
          scriptVersion: input.scriptVersion,
        }),
      });
    }
  }

  return {
    rows,
    rejected,
    skipped,
    sheetName: sheet.name,
    headerRow,
    columns: columns.map((column) => ({
      col: column.col,
      col_ref: column.col_ref,
      header: column.header,
    })),
  };
}

/**
 * 编码归一：厂商导出的 xlsx 里，XML 可能是 GB18030 而不是 UTF-8。
 * 先把每个 XML 条目按其声明的编码解码回 UTF-8，再交给解析器。
 * 解不出来就报 ERR_ENCODING —— 绝不把乱码当正常数据吞下去。
 */
export async function normalizeWorkbookEncoding(bytes: Buffer, file: string): Promise<Buffer> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    throw new OpsError("ERR_ENCODING", `不是有效的 xlsx（zip）文件：${file}`, {
      file,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  let touched = false;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (!/\.(xml|rels)$/i.test(name)) continue;
    const raw = await entry.async("uint8array");
    const declared = readDeclaredEncoding(raw);
    let text: string;
    if (declared && !/^utf-?8$/i.test(declared)) {
      try {
        text = new TextDecoder(declared.toLowerCase()).decode(raw);
      } catch {
        throw new OpsError("ERR_ENCODING", `无法按声明编码 ${declared} 解码：${file} 的 ${name}`, {
          file,
          entry: name,
          encoding: declared,
        });
      }
    } else {
      text = new TextDecoder("utf-8").decode(raw);
      if (text.includes("\uFFFD")) {
        throw new OpsError(
          "ERR_ENCODING",
          `文件声明为 UTF-8 但含非法字节（疑似 GB18030 导出）：${file} 的 ${name}`,
          { file, entry: name, encoding: declared ?? "UTF-8" },
        );
      }
    }
    const utf8 = Buffer.from(text.replace(/encoding="[^"]*"/i, 'encoding="UTF-8"'), "utf8");
    zip.file(name, utf8);
    touched = true;
  }

  if (!touched) return bytes;
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** 读 XML 声明里的 encoding。 */
function readDeclaredEncoding(raw: Uint8Array): string | null {
  const head = Buffer.from(raw.subarray(0, 200)).toString("latin1");
  const match = head.match(/encoding\s*=\s*"([^"]+)"/i);
  return match?.[1] ?? null;
}

/** 单元格文本：合并单元格取主格的值；富文本/公式取其结果。 */
function cellText(cell: ExcelJS.Cell): string {
  const source = cell.isMerged ? (cell.master ?? cell) : cell;
  const value = source.value;
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    if (Array.isArray(record.richText)) {
      return record.richText.map((part) => String((part as { text?: string }).text ?? "")).join("");
    }
    if ("result" in record) return String(record.result ?? "");
    if ("text" in record) return String(record.text ?? "");
    if ("error" in record) return String(record.error);
  }
  return String(value);
}

/** 找列名所在行：取「去重后文本最多」的行，且其下方要有数字（数据行）。 */
function detectHeaderRow(sheet: ExcelJS.Worksheet): number {
  const limit = Math.min(12, sheet.rowCount);
  const candidates: Array<{ row: number; distinct: number }> = [];
  for (let rowNumber = 1; rowNumber <= limit; rowNumber += 1) {
    const texts = rowTexts(sheet, rowNumber);
    const distinct = new Set(texts.filter((text) => text !== "")).size;
    if (distinct >= 3) candidates.push({ row: rowNumber, distinct });
  }
  candidates.sort((a, b) => b.distinct - a.distinct || a.row - b.row);
  for (const candidate of candidates) {
    if (hasNumericBelow(sheet, candidate.row)) return candidate.row;
  }
  return candidates[0]?.row ?? 1;
}

function rowTexts(sheet: ExcelJS.Worksheet, rowNumber: number): string[] {
  const row = sheet.getRow(rowNumber);
  const texts: string[] = [];
  for (let col = 1; col <= Math.max(sheet.columnCount, 1); col += 1) {
    texts.push(cellText(row.getCell(col)));
  }
  return texts;
}

function hasNumericBelow(sheet: ExcelJS.Worksheet, headerRow: number): boolean {
  const last = Math.min(sheet.rowCount, headerRow + 8);
  for (let rowNumber = headerRow + 1; rowNumber <= last; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    for (let col = 1; col <= Math.max(sheet.columnCount, 1); col += 1) {
      const value = (row.getCell(col).isMerged ? (row.getCell(col).master ?? row.getCell(col)) : row.getCell(col)).value;
      if (typeof value === "number") return true;
      if (typeof value === "string" && /^[\d,.\s]+$/.test(value) && value.trim() !== "") return true;
    }
  }
  return false;
}

type ColumnDescriptor = {
  col: number;
  col_ref: string;
  header: string;
  groupUnit: string | null;
};

/** 描述每一列：列号、坐标、列名原文、以及从分组表头取到的单位。 */
function describeColumns(sheet: ExcelJS.Worksheet, headerRow: number): ColumnDescriptor[] {
  const groupRow = headerRow > 1 ? sheet.getRow(headerRow - 1) : null;
  const descriptors: ColumnDescriptor[] = [];
  const columnCount = Math.max(sheet.columnCount, 1);
  for (let col = 1; col <= columnCount; col += 1) {
    const header = cellText(sheet.getRow(headerRow).getCell(col)).trim();
    if (header === "") continue;
    const groupText = groupRow ? cellText(groupRow.getCell(col)).trim() : "";
    descriptors.push({
      col,
      col_ref: `${columnLetter(col)}${headerRow}`,
      header,
      groupUnit: parseGroupUnit(groupText),
    });
  }
  return descriptors;
}

/** 按表头关键字找列。 */
function findColumn(
  columns: ColumnDescriptor[],
  pattern: RegExp,
): ColumnDescriptor | undefined {
  return columns.find((column) => pattern.test(column.header));
}

/** Excel 列号 → 列字母。 */
export function columnLetter(col: number): string {
  let value = col;
  let letters = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

/** 标题区文字（列名行之上），用于取期间与筛选条件。 */
function collectTitleTexts(sheet: ExcelJS.Worksheet, headerRow: number): string[] {
  const texts: string[] = [];
  for (let rowNumber = 1; rowNumber < headerRow; rowNumber += 1) {
    texts.push(...rowTexts(sheet, rowNumber).filter((text) => text !== ""));
  }
  return texts;
}

/** 文件里写的期间必须与批次计划一致，不一致就是取错了文件。 */
function assertPeriodMatches(titleTexts: string[], period: string, file: string): void {
  for (const text of titleTexts) {
    const match = toHalfWidth(text).match(/期间[:：]?\s*(\d{4})\s*[-/年]\s*(\d{1,2})/);
    if (!match) continue;
    const filePeriod = `${match[1]}-${String(match[2]).padStart(2, "0")}`;
    if (filePeriod !== period) {
      throw new OpsError(
        "ERR_BAD_PERIOD",
        `文件期间与批次计划不一致：文件=${filePeriod}，计划=${period}`,
        { file, file_period: filePeriod, plan_period: period },
      );
    }
    return;
  }
}

/** 合计行识别：行首关键字 + 数值列形态双重判定的一部分。 */
function isTotalRow(text: string): boolean {
  return /^(合\s*计|总\s*计|小\s*计|累\s*计|本\s*页\s*合\s*计)/.test(text.trim());
}

/**
 * 金额解析：剥离千分位与货币符号后转数值。
 * 解析失败抛错，**不按 0 填数** —— 0 是一个会被当真钱用的数。
 */
export function parseAmount(raw: string): number {
  const flat = toHalfWidth(String(raw ?? "")).trim();
  const cleaned = flat.replace(/[,\s，]/g, "").replace(/^[¥￥]/, "").replace(/元$/, "");
  if (cleaned === "" || cleaned === "-" || cleaned === "—" || cleaned === "/") {
    throw new Error("空值不是 0");
  }
  const value = Number(cleaned);
  if (!Number.isFinite(value)) {
    throw new Error(`「${raw}」不是数值`);
  }
  return value;
}
