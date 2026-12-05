/**
 * 七态皮肤表：终端回显与导出包 xlsx 共用同一张表。
 *
 * 按 `uis/UI_BASELINE.md` §16「七态齐备」：默认、悬停、按下、焦点可见、禁用、
 * 加载、空与错 —— **少一态就是没做完**。本产品没有指针与浏览器，
 * 悬停 / 按下 / 焦点可见三态在终端侧**不适用**，但必须显式写出来：
 * 不写清楚，读者会以为「忘了做」；写清楚，才知道它落在哪个载体上。
 *
 * 所以本表按 **7 个槽位 × 8 个变体** 组织：
 *   槽位 1 默认 / 2 悬停 / 3 按下 / 4 焦点可见 / 5 禁用 / 6 加载 / 7 空与错
 *   槽位 7 有两个变体：空态（empty）与错态（error）—— 二者颜色不同，不能合并。
 *
 * 每个变体同时给出两套落点：
 *   terminal：终端怎么写这一态（标记 + 语义色 + 一句说明）
 *   workbook：导出包 xlsx 怎么写这一态（单元格填充 + 字体色 + 粗斜体）
 *
 * 颜色一律是令牌键，不写死色值 —— 与 `src/core/tokens.ts` 的约定一致。
 */

import type { ColorTokenKey } from "./tokens.ts";

/** 七态槽位里的具体变体。 */
export type UiState =
  | "default"
  | "hover"
  | "press"
  | "focus"
  | "disabled"
  | "loading"
  | "empty"
  | "error";

/** 一个状态的皮肤。 */
export type StateSkin = {
  /** 变体名 */
  state: UiState;
  /** 槽位号 1–7（空与错共用槽位 7） */
  slot: number;
  /** 中文态名（回显与文档里的说法） */
  label: string;
  /** 终端标记（ASCII；终端不适用该态时留空串） */
  marker: string;
  /** 终端侧怎么表达这一态 */
  terminalNote: string;
  /** 终端着色令牌 */
  color: ColorTokenKey;
  /** 导出包 xlsx 单元格填充令牌 */
  fill: ColorTokenKey;
  /** 导出包 xlsx 字体色令牌 */
  font: ColorTokenKey;
  /** 导出包 xlsx 字体是否加粗 */
  bold: boolean;
  /** 导出包 xlsx 字体是否倾斜 */
  italic: boolean;
};

/**
 * 七态皮肤表。
 *
 * 终端侧：默认 / 禁用 / 加载 / 空 / 错 有标记；
 * 悬停 / 按下 / 焦点可见在终端无指针无键盘焦点，明确标注「不适用」，
 * 由导出包 xlsx 承载（填充 + 字体 + 边框）。
 */
export const STATE_SKINS: readonly StateSkin[] = [
  {
    state: "default",
    slot: 1,
    label: "默认",
    marker: "",
    terminalNote: "普通信息行：无标记，靠正文承载语义",
    color: "foreground",
    fill: "surface",
    font: "foreground",
    bold: false,
    italic: false,
  },
  {
    state: "hover",
    slot: 2,
    label: "悬停",
    marker: "",
    terminalNote: "终端无指针，悬停态由导出包承载（淡主色底）",
    color: "mutedForeground",
    fill: "primarySoft",
    font: "foreground",
    bold: false,
    italic: false,
  },
  {
    state: "press",
    slot: 3,
    label: "按下",
    marker: "",
    terminalNote: "终端无指针，按下态由导出包承载（主色深底 + 反白字）",
    color: "mutedForeground",
    fill: "primaryStrong",
    font: "onPrimary",
    bold: true,
    italic: false,
  },
  {
    state: "focus",
    slot: 4,
    label: "焦点可见",
    marker: "",
    terminalNote: "终端无键盘焦点，焦点可见态由导出包承载（焦点环色字 + 加粗）",
    color: "mutedForeground",
    fill: "surface",
    font: "ring",
    bold: true,
    italic: false,
  },
  {
    state: "disabled",
    slot: 5,
    label: "禁用",
    marker: "[SKIP]",
    terminalNote: "不可用项：灰字 + [SKIP]，动作不执行",
    color: "mutedForeground",
    fill: "muted",
    font: "mutedForeground",
    bold: false,
    italic: true,
  },
  {
    state: "loading",
    slot: 6,
    label: "加载",
    marker: "[...]",
    terminalNote: "进行中：进度行，超过 2 秒才打一行",
    color: "info",
    fill: "primarySoft",
    font: "info",
    bold: false,
    italic: true,
  },
  {
    state: "empty",
    slot: 7,
    label: "空态",
    marker: "[SKIP]",
    terminalNote: "空态：给一句说明 + 一个下一步动作，不给空白页",
    color: "mutedForeground",
    fill: "surface",
    font: "mutedForeground",
    bold: false,
    italic: true,
  },
  {
    state: "error",
    slot: 7,
    label: "错态",
    marker: "[X]",
    terminalNote: "错态：稳定错误码 + 定位点（计划项 / 行列）",
    color: "danger",
    fill: "surface",
    font: "danger",
    bold: true,
    italic: false,
  },
];

/** 七态槽位数（空与错共用一槽）。 */
export const STATE_SLOT_COUNT = 7;

/** 按变体名取皮肤。 */
export function stateSkin(state: UiState): StateSkin {
  const found = STATE_SKINS.find((skin) => skin.state === state);
  if (!found) {
    throw new Error(`未知状态变体：${state}`);
  }
  return found;
}

/** 按槽位分组（空与错同槽）。 */
export function skinsBySlot(): Map<number, StateSkin[]> {
  const grouped = new Map<number, StateSkin[]>();
  for (const skin of STATE_SKINS) {
    const list = grouped.get(skin.slot) ?? [];
    list.push(skin);
    grouped.set(skin.slot, list);
  }
  return grouped;
}
