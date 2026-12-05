/**
 * 终端回显版式原语。
 *
 * 终端是本产品唯一的「界面」：运营部看跑批过程、财务科看导出结果，都从这里读状态。
 * 版式只有一条规矩：**一屏一个主角** —— 批次标题行 → 阶段进度行 → 结果表格 → 运行摘要行，
 * 主角是「这批取到了什么、口径判成什么」，辅助信息一律缩进、灰字、折行。
 *
 * 两条硬纪律：
 *   1. **ASCII 边框**：院内机器多是 Windows 控制台，制表符与方框字在 GBK 终端下会错位，
 *      所以表格用 `+---+` / `|` 而不是 `┌─┬─┐`。
 *   2. **中文按两格宽算**：中文列名与英文数字混排时，用字符数对齐必然歪；
 *      `displayWidth()` 按 East Asian Wide 规则算显示宽度，表格才对得齐。
 *
 * 状态标记与语义色取自 `src/cli/tokens.ts` 与 `src/core/state-skin.ts`，
 * 本模块只管**排版**，不碰颜色值。
 */

import { stateSkin, type UiState } from "../core/state-skin.ts";
import { paint } from "./tokens.ts";

/** ANSI 序列：算显示宽度时要先剥掉。 */
const ANSI_PATTERN = /\[[0-9;]*m/g;

/** East Asian Wide / Fullwidth 区段：这些字符占两格。 */
const WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
];

/** 组合字符（零宽）。 */
const ZERO_WIDTH_RANGES: Array<[number, number]> = [
  [0x0300, 0x036f],
  [0x200b, 0x200f],
  [0xfe00, 0xfe0f],
];

function inRanges(code: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => code >= start && code <= end);
}

/**
 * 显示宽度：中文 / 全角按 2 格，组合字符按 0 格，其余按 1 格。
 * ANSI 序列不计入宽度（上色后视觉宽度不变）。
 */
export function displayWidth(text: string): number {
  const plain = text.replace(ANSI_PATTERN, "");
  let width = 0;
  for (const char of plain) {
    const code = char.codePointAt(0) ?? 0;
    if (inRanges(code, ZERO_WIDTH_RANGES)) continue;
    width += inRanges(code, WIDE_RANGES) ? 2 : 1;
  }
  return width;
}

/** 按显示宽度补齐到指定宽度（超出则截断并加 `~`）。 */
export function padText(text: string, width: number, align: "left" | "right" = "left"): string {
  const current = displayWidth(text);
  if (current > width) {
    let out = "";
    let used = 0;
    for (const char of text) {
      const charWidth = displayWidth(char);
      if (used + charWidth > width - 1) break;
      out += char;
      used += charWidth;
    }
    return `${out}~${" ".repeat(Math.max(0, width - used - 1))}`;
  }
  const fill = " ".repeat(Math.max(0, width - current));
  return align === "right" ? `${fill}${text}` : `${text}${fill}`;
}

/** 表格列定义。 */
export type TableColumn = {
  /** 表头文案 */
  header: string;
  /** 对齐方式：数值列右对齐 */
  align?: "left" | "right";
  /** 该列最小宽度（内容比表头长时自动加宽） */
  minWidth?: number;
};

/**
 * 渲染一张 ASCII 表格。
 *
 * 宽度按**内容**自适应（不写死列宽），保证长指标名不折行、中文列头不撑歪。
 */
export function renderTable(columns: TableColumn[], rows: string[][]): string[] {
  const widths = columns.map((column, index) => {
    const contentWidth = rows.reduce(
      (max, row) => Math.max(max, displayWidth(row[index] ?? "")),
      displayWidth(column.header),
    );
    return Math.max(contentWidth, column.minWidth ?? 0);
  });

  const border = `+${widths.map((width) => "-".repeat(width + 2)).join("+")}+`;
  const lines: string[] = [border];

  const headerCells = columns.map((column, index) =>
    padText(column.header, widths[index] ?? 0, "left"),
  );
  lines.push(`| ${headerCells.join(" | ")} |`);
  lines.push(border);

  for (const row of rows) {
    const cells = columns.map((column, index) =>
      padText(row[index] ?? "", widths[index] ?? 0, column.align ?? "left"),
    );
    lines.push(`| ${cells.join(" | ")} |`);
  }
  lines.push(border);
  return lines;
}

/** 批次标题行：主角在最前面，其余是上下文。 */
export function renderTitle(label: string, value: string): string {
  return `${label} ${paint(value, "primaryStrong")}`;
}

/** 章节小标题（缩进两格 + 标题 + 一条 ASCII 分隔线）。 */
export function renderSection(title: string): string {
  const width = 46;
  const dashes = Math.max(2, width - displayWidth(title) - 1);
  return `  ${paint(title, "mutedForeground")} ${"-".repeat(dashes)}`;
}

/** 键值对：左侧固定 10 格，右侧正文。 */
export function renderKeyValues(pairs: Array<[string, string]>): string[] {
  const width = pairs.reduce((max, [key]) => Math.max(max, displayWidth(key)), 0);
  return pairs.map(([key, value]) => `  ${padText(key, width)}  ${value}`);
}

/** 一行状态回显（按状态变体取标记与语义色）。 */
export function renderStateLine(state: UiState, text: string): string {
  const skin = stateSkin(state);
  const marker = skin.marker ? `${paint(skin.marker, skin.color)} ` : "";
  return `${marker}${text}`;
}

/** 缩进的辅助说明行（灰字）。 */
export function renderNote(text: string): string {
  return `  ${paint(text, "mutedForeground")}`;
}

/** 空态块：一句说明 + 下一步动作。空态必须给动作，不能只留一片空白。 */
export function renderEmptyState(headline: string, actions: string[]): string[] {
  const lines = [renderStateLine("empty", headline)];
  for (const action of actions) {
    lines.push(renderNote(`下一步：${action}`));
  }
  return lines;
}

/** 错态块：稳定错误码 + 可定位的信息。 */
export function renderErrorState(
  code: string,
  message: string,
  locators: Array<[string, string]>,
): string[] {
  const lines = [renderStateLine("error", `${code} · ${message}`)];
  for (const [key, value] of locators) {
    lines.push(`    ${paint(key, "mutedForeground")} ${value}`);
  }
  return lines;
}
