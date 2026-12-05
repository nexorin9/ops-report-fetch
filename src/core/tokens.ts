/**
 * 令牌装载与解析：程序侧读设计令牌的**唯一**入口。
 *
 * 真源是 `design-system/default/tokens.json`（机器可读），`tokens.css` 是它的
 * CSS 镜像（同名同值）。两者一致性由 `tests/tokens.test.ts` 的同步用例守住 ——
 * 换色只改这两个文件，代码里不出现任何裸色值。
 *
 * 为什么要单独一层：终端回显与 xlsx 导出包是两套载体，但**语义必须一一对应**
 * （同一个「成功」在终端是绿色标记，在底表表头是同一个色）。如果两处各写一份
 * 色值，改色就会漏一处，财务科看到的表和运营部看到的回显对不上。
 */

import { readFileSync } from "node:fs";

import { OpsError } from "./errors.ts";

/** 令牌树节点：叶子带 `$value`，分组不带。 */
export type TokenNode = {
  $value?: string | number | boolean;
  $type?: string;
  [key: string]: unknown;
};

/** 令牌文件相对本模块的位置（src/core/tokens.ts → design-system/default/tokens.json）。 */
const TOKENS_FILE = new URL("../../design-system/default/tokens.json", import.meta.url);

let cache: TokenNode | null = null;

/** 读令牌文件（带进程内缓存）。 */
export function loadTokens(): TokenNode {
  if (cache) return cache;
  let raw: string;
  try {
    raw = readFileSync(TOKENS_FILE, "utf8");
  } catch (error) {
    throw new OpsError(
      "ERR_TOKEN_MISSING",
      `读不到令牌文件：design-system/default/tokens.json（${error instanceof Error ? error.message : String(error)}）`,
      { file: "design-system/default/tokens.json" },
    );
  }
  try {
    cache = JSON.parse(raw) as TokenNode;
  } catch (error) {
    throw new OpsError("ERR_TOKEN_MISSING", "令牌文件不是合法 JSON", {
      file: "design-system/default/tokens.json",
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  return cache;
}

/** 按路径取原始节点（不做引用解析）。 */
function lookup(root: TokenNode, path: string): unknown {
  let node: unknown = root;
  for (const part of path.split(".")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/** 解析 `{color.primary}` 形式的引用。 */
function resolveReferences(value: string, root: TokenNode, seen: string[]): string {
  return value.replace(/\{([a-z0-9.-]+)\}/gi, (_match, ref: string) => {
    if (seen.includes(ref)) return "";
    const target = lookup(root, ref);
    if (target === undefined) {
      throw new OpsError("ERR_TOKEN_MISSING", `令牌引用指向不存在的节点：{${ref}}`, { ref });
    }
    const raw = (target as TokenNode).$value;
    if (raw === undefined) {
      throw new OpsError("ERR_TOKEN_MISSING", `令牌引用指向的不是叶子节点：{${ref}}`, { ref });
    }
    return typeof raw === "string" ? resolveReferences(raw, root, [...seen, ref]) : String(raw);
  });
}

/**
 * 取令牌值。路径形如 `color.success` / `export.number-format.amount`。
 * 取不到就报稳定错误码，不返回空串糊弄过去。
 */
export function token(path: string): string {
  const root = loadTokens();
  const node = lookup(root, path);
  if (node === undefined || typeof node !== "object" || (node as TokenNode).$value === undefined) {
    throw new OpsError("ERR_TOKEN_MISSING", `令牌不存在：${path}`, { path });
  }
  const raw = (node as TokenNode).$value;
  if (typeof raw === "string") return resolveReferences(raw, root, [path]);
  return String(raw);
}

/** 取令牌值并转成数值。 */
export function tokenNumber(path: string): number {
  const value = Number(token(path));
  if (!Number.isFinite(value)) {
    throw new OpsError("ERR_TOKEN_MISSING", `令牌不是数值：${path}`, { path, value: token(path) });
  }
  return value;
}

/** 取令牌值并转成布尔。 */
export function tokenBoolean(path: string): boolean {
  const value = token(path);
  if (value === "true") return true;
  if (value === "false") return false;
  throw new OpsError("ERR_TOKEN_MISSING", `令牌不是布尔值：${path}`, { path, value });
}

/**
 * 颜色令牌的键名 → 令牌路径。代码里只准用这里的键，不准写死色值。
 */
export const COLOR_TOKENS = {
  primary: "color.primary",
  primaryStrong: "color.primary-strong",
  primarySoft: "color.primary-soft",
  onPrimary: "color.on-primary",
  surface: "color.surface",
  background: "color.background",
  foreground: "color.foreground",
  muted: "color.muted",
  mutedForeground: "color.muted-foreground",
  border: "color.border",
  placeholder: "color.placeholder",
  success: "color.success",
  onSuccess: "color.on-success",
  warning: "color.warning",
  onWarning: "color.on-warning",
  danger: "color.danger",
  onDanger: "color.on-danger",
  info: "color.info",
  onInfo: "color.on-info",
  ring: "color.ring",
} as const;

export type ColorTokenKey = keyof typeof COLOR_TOKENS;

/** 取颜色令牌（返回 #RRGGBB）。 */
export function colorToken(key: ColorTokenKey): string {
  return token(COLOR_TOKENS[key]);
}

/**
 * 十六进制色 → RGB 分量。终端真彩与 xlsx 的 ARGB 都从这里派生，
 * 不在各处重复写转换。
 */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const normalized = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new OpsError("ERR_TOKEN_MISSING", `颜色令牌不是 #RRGGBB：${hex}`, { hex });
  }
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
  };
}

/** 十六进制色 → xlsx 用的 ARGB（不透明）。 */
export function hexToArgb(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  const part = (value: number) => value.toString(16).padStart(2, "0").toUpperCase();
  return `FF${part(r)}${part(g)}${part(b)}`;
}
