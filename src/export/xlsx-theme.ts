/**
 * 导出包（xlsx）主题：表头填充、字体、列宽、数字格式、冻结首行、自动筛选。
 *
 * 与终端回显共用 `design-system/default/tokens.json` 里的同一批语义色 ——
 * 财务科在 Excel 里看到的表头深青，与运营部在终端里看到的成功标记同源。
 * 换色只改令牌文件一处，底表与回显不会各说各话。
 *
 * 列宽与表头文案属于**业务表结构**（哪几列、按什么顺序），
 * 因此与主题分开写在本模块里，便于后续任务扩展底表列而不动令牌。
 */

import type ExcelJS from "exceljs";

import { colorToken, hexToArgb, token, tokenBoolean, tokenNumber } from "../core/tokens.ts";

/** 底表一列的定义。 */
export type BottomColumn = {
  /** 列键：与 NormalizedRow / provenance 字段同名 */
  key: string;
  /** 表头文案（中文，财务科直接看的字） */
  header: string;
  /** 列宽 */
  width: number;
  /** 数值列右对齐 + 等宽数字格式 */
  numeric: boolean;
};

/** 底表列定义。顺序即列顺序，改动会影响下游复核习惯，需同步 README。 */
export const BOTTOM_COLUMNS: BottomColumn[] = [
  { key: "period", header: "期间", width: 10, numeric: false },
  { key: "system_id", header: "系统", width: 14, numeric: false },
  { key: "report_id", header: "报表", width: 16, numeric: false },
  { key: "dept_code", header: "科室编码", width: 12, numeric: false },
  { key: "dept_name_raw", header: "科室名称", width: 20, numeric: false },
  { key: "metric", header: "指标", width: 22, numeric: false },
  { key: "value", header: "金额", width: 16, numeric: true },
  { key: "unit", header: "单位", width: 8, numeric: false },
  { key: "source_system", header: "来源系统", width: 18, numeric: false },
  { key: "report_name", header: "报表名称", width: 18, numeric: false },
  { key: "filter_desc", header: "筛选条件", width: 30, numeric: false },
  { key: "row_ref", header: "行坐标", width: 10, numeric: false },
  { key: "col_ref", header: "列坐标", width: 10, numeric: false },
  { key: "fetched_at", header: "抓取时刻", width: 26, numeric: false },
  { key: "script_id", header: "脚本", width: 24, numeric: false },
  { key: "script_version", header: "脚本版本", width: 10, numeric: true },
];

/** 解析后的导出主题（全部来自令牌，不含裸色值）。 */
export type XlsxTheme = {
  headerFill: string;
  headerFontColor: string;
  headerFontName: string;
  headerFontSize: number;
  bodyFontColor: string;
  bodyFontName: string;
  bodyFontSize: number;
  borderColor: string;
  zebraFill: string;
  amountNumberFormat: string;
  headerRowHeight: number;
  bodyRowHeight: number;
  freezeHeader: boolean;
  autoFilter: boolean;
  zebra: boolean;
};

/** 取当前主题。 */
export function xlsxTheme(): XlsxTheme {
  return {
    headerFill: hexToArgb(colorToken("primary")),
    headerFontColor: hexToArgb(colorToken("onPrimary")),
    headerFontName: token("export.font.name"),
    headerFontSize: tokenNumber("export.font.size-header"),
    bodyFontColor: hexToArgb(colorToken("foreground")),
    bodyFontName: token("export.font.name"),
    bodyFontSize: tokenNumber("export.font.size-body"),
    borderColor: hexToArgb(colorToken("border")),
    zebraFill: hexToArgb(colorToken("muted")),
    amountNumberFormat: token("export.number-format.amount"),
    headerRowHeight: tokenNumber("export.row-height.header"),
    bodyRowHeight: tokenNumber("export.row-height.body"),
    freezeHeader: tokenBoolean("export.layout.freeze-header"),
    autoFilter: tokenBoolean("export.layout.auto-filter"),
    zebra: tokenBoolean("export.layout.zebra"),
  };
}

/** ExcelJS 的列定义（表头 + 列宽），供写数前先铺好列骨架。 */
export function bottomSheetColumns(): Array<{ header: string; key: string; width: number }> {
  return BOTTOM_COLUMNS.map((column) => ({
    header: column.header,
    key: column.key,
    width: column.width,
  }));
}

/**
 * 给底表 sheet 上主题：表头填充 + 冻结首行 + 自动筛选 + 数值列右对齐 + 斑马纹。
 *
 * 只做视觉，不碰数据：行数、列顺序、单元格值由调用方负责。
 * 必须在数据行写入**之后**调用：斑马纹与行分隔线是逐行画的。
 */
export function applyBottomSheetTheme(sheet: ExcelJS.Worksheet, dataRowCount: number): void {
  const theme = xlsxTheme();

  // 列级样式先铺：字体、垂直居中；数值列右对齐 + 金额格式。
  // 顺序有讲究 —— 列样式会落到列里的每个格子上，所以必须排在表头样式**之前**，
  // 否则表头的反白字会被列的正文字色盖掉，深青底上就成了一片看不清的深色字。
  for (const column of BOTTOM_COLUMNS) {
    const target = sheet.getColumn(column.key);
    target.font = { name: theme.bodyFontName, size: theme.bodyFontSize, color: { argb: theme.bodyFontColor } };
    target.alignment = { vertical: "middle", horizontal: column.numeric ? "right" : "left" };
    if (column.numeric) target.numFmt = theme.amountNumberFormat;
  }

  // 表头：主色底 + 反白字 + 居中 + 行高（后铺，压过列样式）
  const header = sheet.getRow(1);
  header.height = theme.headerRowHeight;
  header.font = {
    name: theme.headerFontName,
    size: theme.headerFontSize,
    bold: true,
    color: { argb: theme.headerFontColor },
  };
  header.alignment = { vertical: "middle", horizontal: "center" };
  header.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: theme.headerFill } };
    cell.border = { bottom: { style: "thin", color: { argb: theme.borderColor } } };
  });

  // 正文行高 + 斑马纹 + 行分隔线
  for (let index = 2; index <= dataRowCount + 1; index += 1) {
    const row = sheet.getRow(index);
    row.height = theme.bodyRowHeight;
    const zebra = theme.zebra && index % 2 === 0;
    row.eachCell((cell) => {
      if (zebra) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: theme.zebraFill } };
      }
      cell.border = { bottom: { style: "hair", color: { argb: theme.borderColor } } };
    });
  }

  if (theme.freezeHeader) {
    sheet.views = [{ state: "frozen", ySplit: 1 }];
  }
  if (theme.autoFilter) {
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: BOTTOM_COLUMNS.length } };
  }
}
