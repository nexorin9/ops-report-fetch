/**
 * 设计令牌回归：CSS 镜像与 JSON 真源必须同名同值；代码里不准出现裸色值。
 *
 * 这组断言守的是「换色只改一处」这条纪律：
 *   1. tokens.css 与 tokens.json 一一对应（不多不少、值相等）；
 *   2. src/ 与 scripts/ 下不出现裸色值（色值只允许出现在令牌文件里）；
 *   3. 状态标记是 ASCII，不拿 emoji 当图标；
 *   4. 终端语义色与 xlsx 主题取的是同一批令牌（两个载体语义一致）；
 *   5. 令牌取不到时报稳定错误码，不返回空串糊弄。
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  colorToken,
  hexToArgb,
  hexToRgb,
  token,
  tokenBoolean,
  tokenNumber,
} from "../src/core/tokens.ts";
import { STATUS_MARKERS, formatTokenHelp, paint, statusLine } from "../src/cli/tokens.ts";
import { BOTTOM_COLUMNS, applyBottomSheetTheme, bottomSheetColumns, xlsxTheme } from "../src/export/xlsx-theme.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const TOKENS_DIR = path.join(PROJECT_ROOT, "design-system", "default");
const TOKENS_JSON = path.join(TOKENS_DIR, "tokens.json");
const TOKENS_CSS = path.join(TOKENS_DIR, "tokens.css");

/**
 * CSS 变量名 → JSON 路径规则。CSS 名按段拼成，JSON 名带分组，
 * 所以这里显式列出「前缀怎么落到 JSON 路径」。
 * concat = 前缀 + 变量名剩余段；fixed = 整名固定路径。
 */
const CSS_TO_JSON: Array<[string, string, "concat" | "fixed"]> = [
  ["--color-", "color.", "concat"],
  ["--font-family-", "font.family.", "concat"],
  ["--font-size-", "font.size.", "concat"],
  ["--font-weight-", "font.weight.", "concat"],
  ["--line-height-", "font.line-height.", "concat"],
  ["--space-", "space.", "concat"],
  ["--radius-", "radius.", "concat"],
  ["--shadow-", "shadow.", "concat"],
  ["--motion-dur-", "motion.dur-", "concat"],
  ["--motion-ease-", "motion.ease-", "concat"],
  ["--export-number-format-", "export.number-format.", "concat"],
  ["--export-font-name", "export.font.name", "fixed"],
  ["--export-font-size-", "export.font.size-", "concat"],
  ["--export-row-height-", "export.row-height.", "concat"],
  ["--export-layout-", "export.layout.", "concat"],
];

/** 归一化：去引号、压空白，让「同一值不同写法」也能对上。 */
function normalize(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .replace(/(\d)\.0\b/g, "$1");
}

/** rem 归一到 px（基准 16），让字号能与 JSON 的 px 值对齐。 */
function toPx(value: string): string {
  const rem = value.match(/^(-?[\d.]+)rem$/);
  if (!rem) return value;
  return `${Number(rem[1]) * 16}px`;
}

function cssVariables(): Map<string, string> {
  const text = readFileSync(TOKENS_CSS, "utf8");
  // 只取第一个 :root 块 —— 后面的 @media (prefers-reduced-motion) 里会覆盖动效时长，
  // 那是降级值，不是基线值。
  const start = text.indexOf(":root");
  assert.ok(start >= 0, "tokens.css 里找不到 :root 令牌块");
  const end = text.indexOf("}", start);
  const block = text.slice(start, end);
  const found = new Map<string, string>();
  const pattern = /--([a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let match = pattern.exec(block);
  while (match) {
    found.set(`--${match[1] ?? ""}`, (match[2] ?? "").trim());
    match = pattern.exec(block);
  }
  return found;
}

/** JSON 令牌树 → 扁平路径表（叶子为 $value）。 */
function jsonLeaves(node: unknown, prefix = ""): Map<string, string> {
  const leaves = new Map<string, string>();
  if (typeof node !== "object" || node === null) return leaves;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key.startsWith("$")) continue;
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "object" && value !== null && "$value" in (value as Record<string, unknown>)) {
      leaves.set(full, String((value as { $value: unknown }).$value));
    } else if (typeof value === "object" && value !== null) {
      for (const [path, leaf] of jsonLeaves(value, full)) leaves.set(path, leaf);
    }
  }
  return leaves;
}

function jsonPathFor(cssName: string): string | null {
  for (const [prefix, jsonPrefix, kind] of CSS_TO_JSON) {
    if (!cssName.startsWith(prefix)) continue;
    if (kind === "fixed") return jsonPrefix;
    return `${jsonPrefix}${cssName.slice(prefix.length)}`;
  }
  return null;
}

/** 去 ANSI 序列，便于断言纯文本。 */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function listFiles(dir: string, extensions: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFiles(full, extensions));
    } else if (extensions.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

test("tokens.css 与 tokens.json 一一对应且同名同值", () => {
  const css = cssVariables();
  const json = jsonLeaves(JSON.parse(readFileSync(TOKENS_JSON, "utf8")));
  assert.ok(css.size >= 40, `CSS 令牌过少：${css.size}`);

  for (const [name, value] of css) {
    const jsonPath = jsonPathFor(name);
    assert.ok(jsonPath, `CSS 令牌 ${name} 没有对应的 JSON 路径规则`);
    const jsonValue = json.get(jsonPath);
    assert.ok(jsonValue !== undefined, `CSS 令牌 ${name} 在 JSON 里找不到 ${jsonPath}`);
    assert.equal(toPx(normalize(value)), toPx(normalize(jsonValue)), `${name} 与 ${jsonPath} 的值不一致`);
  }

  // 反向：JSON 里的每个叶子都得在 CSS 里有对应，否则改了一边就漏了另一边
  const cssPaths = new Set([...css.keys()].map((name) => jsonPathFor(name)));
  for (const jsonPath of json.keys()) {
    assert.ok(cssPaths.has(jsonPath), `JSON 令牌 ${jsonPath} 在 tokens.css 里没有对应项`);
  }
});

test("src/ 与 scripts/ 下不出现裸色值（色值只允许在令牌文件里）", () => {
  const files = [
    ...listFiles(path.join(PROJECT_ROOT, "src"), [".ts"]),
    ...listFiles(path.join(PROJECT_ROOT, "scripts"), [".ts"]),
  ];
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const hits = text.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g);
    if (hits) offenders.push(`${path.relative(PROJECT_ROOT, file)}: ${hits.join(" ")}`);
  }
  assert.deepEqual(offenders, [], `以下文件出现裸色值：\n${offenders.join("\n")}`);
});

test("状态标记是 ASCII，不拿 emoji 当图标", () => {
  const markers = Object.values(STATUS_MARKERS);
  assert.deepEqual(markers.sort(), ["[OK]", "[SKIP]", "[X]", "[!]"].sort());
  for (const marker of markers) {
    // eslint-disable-next-line no-control-regex
    assert.match(marker, /^[\x20-\x7e]+$/, `标记含非 ASCII 字符：${marker}`);
  }
  const help = formatTokenHelp();
  assert.match(help, /状态标记/);
  for (const marker of markers) assert.ok(help.includes(marker), `图例缺标记 ${marker}`);
});

test("终端语义色与 xlsx 主题取的是同一批令牌", () => {
  const theme = xlsxTheme();
  assert.equal(theme.headerFill, hexToArgb(colorToken("primary")));
  assert.equal(theme.headerFontColor, hexToArgb(colorToken("onPrimary")));
  assert.equal(theme.zebraFill, hexToArgb(colorToken("muted")));
  assert.equal(theme.amountNumberFormat, token("export.number-format.amount"));
  assert.equal(theme.freezeHeader, tokenBoolean("export.layout.freeze-header"));
  assert.equal(theme.headerRowHeight, tokenNumber("export.row-height.header"));
});

test("底表列定义与主题一致：数值列右对齐且带金额格式", () => {
  const columns = bottomSheetColumns();
  assert.equal(columns.length, BOTTOM_COLUMNS.length);
  assert.deepEqual(
    columns.map((column) => column.key),
    BOTTOM_COLUMNS.map((column) => column.key),
  );
  const amount = BOTTOM_COLUMNS.find((column) => column.key === "value");
  assert.ok(amount?.numeric, "金额列必须标记为数值列");
  const theme = xlsxTheme();
  assert.match(theme.amountNumberFormat, /#,##0\.00/);
  // 主题可安全应用到 sheet（列骨架 + 样式函数不抛错）
  assert.equal(typeof applyBottomSheetTheme, "function");
});

/** 取单元格填充色（ExcelJS 的 Fill 是联合类型，这里收窄到 pattern 填充）。 */
function fillArgb(cell: { fill?: unknown }): string | undefined {
  const fill = cell.fill as { fgColor?: { argb?: string } } | undefined;
  return fill?.fgColor?.argb;
}

test("主题真的落到 sheet 上：表头填充 + 冻结首行 + 自动筛选 + 数值列右对齐 + 斑马纹", async () => {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("his-ops");
  sheet.columns = bottomSheetColumns();
  sheet.addRow({
    period: "2026-10",
    system_id: "his-ops",
    report_id: "dept-income",
    dept_code: "D0101",
    dept_name_raw: "内科",
    metric: "床位费(元)",
    value: 1234.5,
    unit: "CNY",
    source_system: "HIS 运营模块",
    report_name: "科室收入表",
    filter_desc: "期间=2026-10",
    row_ref: "R4",
    col_ref: "C3",
    fetched_at: "2026-11-20T09:00:00+08:00",
    script_id: "his-ops.dept-income",
    script_version: 1,
  });
  sheet.addRow({
    period: "2026-10",
    system_id: "his-ops",
    report_id: "dept-income",
    dept_code: "D0102",
    dept_name_raw: "外科",
    metric: "诊察费(元)",
    value: 88,
    unit: "CNY",
    source_system: "HIS 运营模块",
    report_name: "科室收入表",
    filter_desc: "期间=2026-10",
    row_ref: "R5",
    col_ref: "C3",
    fetched_at: "2026-11-20T09:00:00+08:00",
    script_id: "his-ops.dept-income",
    script_version: 1,
  });

  const theme = xlsxTheme();
  applyBottomSheetTheme(sheet, 2);

  const header = sheet.getRow(1);
  assert.equal(header.height, theme.headerRowHeight);
  assert.equal(header.font?.color?.argb, theme.headerFontColor);
  assert.equal(fillArgb(header.getCell(1)), theme.headerFill);

  assert.equal(sheet.views?.[0]?.state, "frozen");
  assert.equal(sheet.views?.[0]?.ySplit, 1);
  assert.ok(sheet.autoFilter, "自动筛选未开启");

  const amountColumn = sheet.getColumn("value");
  assert.equal(amountColumn.numFmt, "#,##0.00");
  assert.equal(amountColumn.alignment?.horizontal, "right");

  // 斑马纹：第 2 行（偶数行号）有底色，第 3 行没有
  assert.equal(fillArgb(sheet.getRow(2).getCell(1)), theme.zebraFill);
  assert.equal(sheet.getRow(3).getCell(1).fill, undefined);
});

test("颜色令牌可换算 RGB / ARGB，取不到时报稳定错误码", () => {
  const { r, g, b } = hexToRgb(colorToken("success"));
  assert.deepEqual([r, g, b], [6, 118, 71]);
  assert.equal(hexToArgb(colorToken("success")), "FF067647");
  assert.throws(
    () => token("color.not-a-token"),
    (error: unknown) => (error as { code?: string }).code === "ERR_TOKEN_MISSING",
  );
});

test("终端上色可开关：管道输出不上色，强制上色时带 ANSI 序列", () => {
  const originalNoColor = process.env.NO_COLOR;
  const originalForce = process.env.FORCE_COLOR;
  try {
    process.env.NO_COLOR = "1";
    delete process.env.FORCE_COLOR;
    assert.equal(paint("x", "success"), "x");
    assert.equal(statusLine("ok", "已完成"), "[OK] 已完成");

    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = "1";
    const painted = paint("x", "success");
    assert.match(painted, /\u001b\[38;2;6;118;71m/);
    assert.equal(stripAnsi(statusLine("error", "失败")), "[X] 失败");
  } finally {
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
    if (originalForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = originalForce;
  }
});
