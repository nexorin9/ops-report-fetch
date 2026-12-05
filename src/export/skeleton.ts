/**
 * 导出包表头骨架（灰度版式，不接任何业务逻辑）。
 *
 * 这一步只搭**容器**：每个来源系统一张 sheet，表头样式、冻结首行、自动筛选、
 * 数值右对齐、斑马纹全部就位，里面**没有一行业务数据**。
 * 后面每个功能任务（取数、判定、勾稽、留痕）都往这套容器里填，
 * 而不是最后才拼表格 —— 拼出来的东西一定不是同一套版式。
 *
 * 另外一张 sheet「七态样例」把七态皮肤表落成可见的单元格：
 * 每个状态一行，一行里能直接看出该态的填充色与字体态。
 *
 * 颜色全部取自 `design-system/default/tokens.json`，本模块不出现裸色值。
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";

import ExcelJS from "exceljs";

import { STATE_SKINS } from "../core/state-skin.ts";
import { colorToken, hexToArgb, token, tokenNumber } from "../core/tokens.ts";
import { applyBottomSheetTheme, bottomSheetColumns } from "./xlsx-theme.ts";

/** 七态样例 sheet 的名字。 */
export const STATE_LEGEND_SHEET_NAME = "七态样例";

/** 一个来源系统的骨架 sheet。 */
export type SkeletonSystem = {
  /** sheet 名（来源系统 id） */
  system_id: string;
  /** 报表中文名（写在表头下方的说明里） */
  report_name: string;
};

/** 骨架导出包落盘结果。 */
export type SkeletonResult = {
  /** 落盘目录 */
  dir: string;
  /** 骨架工作簿路径 */
  file: string;
  /** sheet 名列表 */
  sheets: string[];
};

/**
 * 搭一个骨架工作簿。
 *
 * 每个系统一张 sheet：表头 = 底表列结构（与真实底表同构），
 * 数据行为空 —— 这就是「空态」在导出包里的样子。
 */
export function buildSkeletonWorkbook(systems: SkeletonSystem[]): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ops-report-fetch";
  workbook.created = new Date();

  for (const system of systems) {
    const sheet = workbook.addWorksheet(system.system_id);
    sheet.columns = bottomSheetColumns();
    // 0 行数据：表头样式、冻结首行、自动筛选、数值右对齐全部就位，表格本身是空的。
    applyBottomSheetTheme(sheet, 0);
  }

  addStateLegendSheet(workbook);
  return workbook;
}

/**
 * 七态样例 sheet：每个状态一行，看得见填充与字体态。
 *
 * 这张表是**版式说明**，不是数据 —— 它让「这一态在 Excel 里长什么样」变成可核对的。
 */
export function addStateLegendSheet(workbook: ExcelJS.Workbook): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(STATE_LEGEND_SHEET_NAME);
  sheet.columns = [
    { header: "状态", key: "state", width: 12 },
    { header: "终端标记", key: "marker", width: 12 },
    { header: "终端表达", key: "terminal", width: 46 },
    { header: "单元格填充", key: "fill", width: 14 },
    { header: "字体态", key: "font", width: 16 },
  ];

  for (const skin of STATE_SKINS) {
    sheet.addRow({
      state: skin.label,
      marker: skin.marker === "" ? "（无标记）" : skin.marker,
      terminal: skin.terminalNote,
      fill: skin.fill,
      font: `${skin.font}${skin.bold ? " · 加粗" : ""}${skin.italic ? " · 倾斜" : ""}`,
    });
  }

  const header = sheet.getRow(1);
  header.height = tokenNumber("export.row-height.header");
  header.font = {
    name: token("export.font.name"),
    size: tokenNumber("export.font.size-header"),
    bold: true,
    color: { argb: hexToArgb(colorToken("onPrimary")) },
  };
  header.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: hexToArgb(colorToken("primary")) } };
  });

  // 每一行的「填充预览」格按该态的填充令牌上色，字体态按该态的字体令牌渲染。
  STATE_SKINS.forEach((skin, index) => {
    const row = sheet.getRow(index + 2);
    row.height = tokenNumber("export.row-height.body");
    const fillCell = row.getCell("fill");
    fillCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: hexToArgb(colorToken(skin.fill)) } };
    fillCell.font = {
      name: token("export.font.name"),
      size: tokenNumber("export.font.size-body"),
      color: { argb: hexToArgb(colorToken(skin.font)) },
      bold: skin.bold,
      italic: skin.italic,
    };
    row.getCell("state").font = {
      name: token("export.font.name"),
      size: tokenNumber("export.font.size-body"),
      color: { argb: hexToArgb(colorToken(skin.font)) },
      bold: skin.bold,
      italic: skin.italic,
    };
  });

  return sheet;
}

/**
 * 落一个骨架导出包到指定目录。
 *
 * 与正式导出包不同：骨架包只落在 `tests/snapshots/` 一类**版式快照目录**里，
 * 绝不写 `out/<期间>/` —— 骨架不是一期的经营分析底表，不能混进正式产物。
 */
export async function writeSkeletonPackage(
  dir: string,
  systems: SkeletonSystem[],
  fileName = "底表骨架.xlsx",
): Promise<SkeletonResult> {
  await mkdir(dir, { recursive: true });
  const workbook = buildSkeletonWorkbook(systems);
  const file = path.join(dir, fileName);
  await workbook.xlsx.writeFile(file);
  return {
    dir,
    file,
    sheets: workbook.worksheets.map((sheet) => sheet.name),
  };
}
