/**
 * 终端语义色与状态标记。
 *
 * 终端回显是本产品唯一的「界面」：运营部看跑批过程、财务科看导出结果，
 * 都从这套标记与配色读状态。标记用 ASCII（`[OK]` / `[!]` / `[X]` / `[SKIP]`），
 * **不用 emoji 当图标** —— 院内机器的终端字体与编码不可控，emoji 会变豆腐块。
 *
 * 颜色只取自 `design-system/default/tokens.json`（见 src/core/tokens.ts），
 * 与导出包 xlsx 的表头/填充用同一批令牌，两个载体语义一一对应。
 *
 * 参考能力：源产品 `src/help-runtime.ts` 的 `help()` / `formatHelp()` ——
 * **帮助文本从真源生成，而不是手写一份会漂移的说明**。这里改写为
 * 「状态标记图例从令牌表生成」：改了令牌，图例自动跟着变；
 * 同一套写法落到后续任务的 `scripts --explain`（口径自描述）上。
 */

import { colorToken, hexToRgb, type ColorTokenKey } from "../core/tokens.ts";

/** 四种回显状态。含义与配色分离：含义由标记承载，配色只是强化。 */
export type StatusKind = "ok" | "warn" | "error" | "skip";

/** 状态标记（ASCII，非 emoji）。 */
export const STATUS_MARKERS: Record<StatusKind, string> = {
  ok: "[OK]",
  warn: "[!]",
  error: "[X]",
  skip: "[SKIP]",
};

/** 状态 → 语义色令牌键。 */
export const STATUS_COLORS: Record<StatusKind, ColorTokenKey> = {
  ok: "success",
  warn: "warning",
  error: "danger",
  skip: "mutedForeground",
};

/** 状态 → 一句人话（帮助文本与图例共用）。 */
export const STATUS_MEANING: Record<StatusKind, string> = {
  ok: "本步已通过",
  warn: "需要人工确认",
  error: "本步失败",
  skip: "本步跳过",
};

/**
 * 终端是否上色。
 * 管道重定向、写日志、CI 里一律不上色 —— 回显要能被 grep 与 diff。
 */
export function colorEnabled(): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR !== undefined) return process.env.FORCE_COLOR !== "0";
  return Boolean(process.stdout.isTTY);
}

/** 给一段文字上色（真彩 24 位）。不上色时原样返回。 */
export function paint(text: string, key: ColorTokenKey): string {
  if (!colorEnabled()) return text;
  const { r, g, b } = hexToRgb(colorToken(key));
  return `\u001b[38;2;${r};${g};${b}m${text}\u001b[0m`;
}

/** 一行状态回显：`[OK] 文本`（标记上色，文本不着，保持可读）。 */
export function statusLine(kind: StatusKind, text: string): string {
  return `${paint(STATUS_MARKERS[kind], STATUS_COLORS[kind])} ${text}`;
}

/**
 * 状态标记图例：从令牌表生成，不手写。
 *
 * 改写自源产品 `formatHelp()` 的做法 —— 说明文本由真源推导，
 * 因此令牌一改，帮助里的色名与含义必然跟着改，不会出现两处说法不一致。
 */
export function formatTokenHelp(): string {
  const lines: string[] = ["状态标记："];
  const kinds: StatusKind[] = ["ok", "warn", "error", "skip"];
  for (const kind of kinds) {
    const colorKey = STATUS_COLORS[kind];
    lines.push(
      `  ${STATUS_MARKERS[kind]}  ${STATUS_MEANING[kind]}（色令牌 ${colorKey}）`,
    );
  }
  lines.push("  颜色只作强化：含义由标记承载，终端不上色时同样可读。");
  return lines.join("\n");
}
