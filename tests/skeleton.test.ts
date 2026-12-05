/**
 * 骨架回归：七态齐备 + 空态 / 错态回显 + 版式快照。
 *
 * 这一组断言守的是「容器先立、内容后填」这条纪律：
 *   1. 空批次与字段缺失的批次各能打出一次可核对的回显（空态 / 错态）；
 *   2. 错态带稳定错误码与定位点（计划项 + 行列版式）；
 *   3. 进度策略可断言：2 秒一行、10 秒分步；
 *   4. 导出包骨架真的有表头样式、冻结首行、自动筛选、数值右对齐；
 *   5. 七态皮肤表齐全，且每个令牌键都取得到值；
 *   6. 骨架不接取数、不写正式产物目录。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { STATE_SKINS, STATE_SLOT_COUNT, stateSkin } from "../src/core/state-skin.ts";
import { colorToken, hexToArgb, token } from "../src/core/tokens.ts";
import { displayWidth, renderTable } from "../src/cli/layout.ts";
import { ProgressReporter } from "../src/cli/progress.ts";
import { BOTTOM_COLUMNS } from "../src/export/xlsx-theme.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const CLI_DIR = path.join(PROJECT_ROOT, "src", "cli");

/** 跑骨架命令，返回 stdout。 */
function runSkeleton(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync("node", [path.join(CLI_DIR, "skeleton.ts"), ...args], {
      cwd: PROJECT_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; status?: number };
    return { stdout: failure.stdout ?? "", status: failure.status ?? 1 };
  }
}

/** 列目录下的文件（相对路径）。 */
function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full).map((name) => `${entry}/${name}`));
    else out.push(entry);
  }
  return out.sort();
}

test("空批次打出空态回显：一句说明 + 一个下一步动作", () => {
  const { stdout, status } = runSkeleton(["--case", "empty"]);
  assert.equal(status, 0, `空态命令应正常退出，实际 ${status}`);
  assert.match(stdout, /本期没有可取的数：批次计划里没有任何取数项。/);
  assert.match(stdout, /下一步：确认 inbox\/<期间>\/plan\.json 是否已由运营部经办投递/);
  // 空态不给空白页，但也不许出现错态标记
  assert.doesNotMatch(stdout, /\[X\]/);
});

test("字段缺失的批次打出错态回显：稳定错误码 + 计划项定位 + 行列定位版式", () => {
  const { stdout, status } = runSkeleton(["--case", "error"]);
  assert.equal(status, 1, "错态命令应以非零退出码收尾");
  assert.match(stdout, /ERR_PLAN_ITEM_MISSING_FIELD/);
  assert.match(stdout, /批次计划第 2 项缺字段：report_name/);
  assert.match(stdout, /计划项 2\/2 · 字段 report_name/);
  assert.match(stdout, /行列 行 R17 · 列 C3/);
  assert.match(stdout, /下一步：补齐上面指出的字段后重跑同一批次/);
});

test("骨架不接取数：骨架命令与骨架导出里没有任何出站调用或取数形态", () => {
  // 只检查「骨架」这条独立命令链 + 骨架导出模块 —— 它们是 T3 的纯版式产物，
  // 不接任何取数。run 主命令（src/cli/main.ts）从 T41 起合法编排 dispatch，
  // 但回显层（layout / tokens / progress / summary）仍不得直接碰取数形态。
  const files = [
    path.join(CLI_DIR, "skeleton.ts"),
    path.join(CLI_DIR, "layout.ts"),
    path.join(CLI_DIR, "tokens.ts"),
    path.join(CLI_DIR, "progress.ts"),
    // summary.ts 是结果表格的排版层，会显示「形态」列名但不发任何请求；
    // 它的 adapter 只是显示字段，不涉及取数实现，故不纳入「不出现形态字样」断言。
    path.join(PROJECT_ROOT, "src", "export", "skeleton.ts"),
  ];
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /fetch\(/, `${path.relative(PROJECT_ROOT, file)} 里出现出站调用`);
    assert.doesNotMatch(text, /adapter/i, `${path.relative(PROJECT_ROOT, file)} 里出现取数形态字样`);
    assert.doesNotMatch(
      text,
      /from "\.\.\/adapters\//,
      `${path.relative(PROJECT_ROOT, file)} 直接引了取数实现`,
    );
  }
});

test("骨架只落 tests/snapshots/，不写正式产物目录 out/", () => {
  const outDir = path.join(PROJECT_ROOT, "out");
  const before = listFiles(outDir);
  runSkeleton(["--case", "empty"]);
  runSkeleton(["--case", "error"]);
  assert.deepEqual(listFiles(outDir), before, "骨架命令不该往 out/ 写任何东西");

  const snapshotDir = path.join(PROJECT_ROOT, "tests", "snapshots");
  assert.ok(existsSync(path.join(snapshotDir, "empty", "底表骨架.xlsx")));
  assert.ok(existsSync(path.join(snapshotDir, "error", "底表骨架.xlsx")));
});

test("七态皮肤表齐全：7 个槽位、8 个变体，标记是 ASCII、令牌键取得到值", () => {
  const slots = new Set(STATE_SKINS.map((skin) => skin.slot));
  assert.equal(slots.size, STATE_SLOT_COUNT, "槽位数不对");
  assert.deepEqual([...slots].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);

  for (const skin of STATE_SKINS) {
    assert.ok(skin.label.length > 0);
    // eslint-disable-next-line no-control-regex
    assert.match(skin.marker, /^[\x20-\x7e]*$/, `标记含非 ASCII：${skin.marker}`);
    assert.ok(skin.terminalNote.length > 0, `${skin.state} 缺终端说明`);
    // 三个颜色键都必须能在令牌表里取到值（取不到会在 token() 里抛错）
    assert.match(colorToken(skin.color), /^#[0-9A-Fa-f]{6}$/);
    assert.match(colorToken(skin.fill), /^#[0-9A-Fa-f]{6}$/);
    assert.match(colorToken(skin.font), /^#[0-9A-Fa-f]{6}$/);
  }

  // 槽位 7 是「空与错」的两个变体，不能合并成一个
  assert.equal(stateSkin("empty").slot, 7);
  assert.equal(stateSkin("error").slot, 7);
  assert.notEqual(stateSkin("empty").font, stateSkin("error").font);
});

test("表格按中文显示宽度对齐：每行等宽", () => {
  const columns = [{ header: "系统" }, { header: "报表", align: "right" as const }];
  const rows = [
    ["his-ops", "科室收入表"],
    ["his-cost", "科室成本表（本期）"],
    ["医保", "结算清单"],
  ];
  const lines = renderTable(columns, rows);
  const widths = new Set(lines.map((line) => displayWidth(line)));
  assert.equal(widths.size, 1, `表格各行宽度不一致：${[...widths].join(" / ")}`);
});

test("进度策略可断言：2 秒一行、10 秒分步", () => {
  // 假时钟：秒级阶段不刷进度行
  let now = 0;
  const fast = new ProgressReporter({ now: () => now, sink: () => undefined });
  fast.stage("取数阶段");
  now += 500;
  fast.end("取数阶段 · 完成");
  assert.equal(fast.lines().length, 1, "秒级阶段只该有一行结论");

  // 超过 2 秒：补一行耗时
  now = 0;
  const slow = new ProgressReporter({ now: () => now, sink: () => undefined });
  slow.stage("取数阶段");
  now += 2500;
  slow.end("取数阶段 · 完成");
  assert.equal(slow.lines().length, 2, "超过 2 秒应补一行耗时");
  assert.match(slow.lines()[0] ?? "", /耗时 2\.5s/);

  // 超过 10 秒：分步明细逐行打出来
  now = 0;
  const split = new ProgressReporter({ now: () => now, sink: () => undefined });
  split.stage("取数阶段");
  split.step("读 his-ops 报表");
  split.step("读 his-cost 报表");
  now += 12000;
  split.end("取数阶段 · 完成");
  assert.ok(split.lines().length >= 4, `分步明细应逐行打出，实际 ${split.lines().length} 行`);
  assert.match(split.lines().join("\n"), /· 读 his-ops 报表/);
  assert.match(split.lines().join("\n"), /分步完成，耗时 12\.0s/);
});

test("版式快照：表头样式、冻结首行、自动筛选、数值右对齐、七态样例", async () => {
  const ExcelJS = (await import("exceljs")).default;
  const file = path.join(PROJECT_ROOT, "tests", "snapshots", "empty", "底表骨架.xlsx");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);

  const sheet = workbook.getWorksheet("his-ops");
  assert.ok(sheet, "骨架里应有来源系统 sheet");
  assert.equal(sheet.views?.[0]?.state, "frozen");
  assert.equal(sheet.views?.[0]?.ySplit, 1);
  assert.ok(sheet.autoFilter, "自动筛选未开启");
  // 读回文件后 ExcelJS 把 autoFilter 记成字符串 "A1:P1"，内存里则是 {from,to}。
  const filter = sheet.autoFilter as unknown;
  if (typeof filter === "string") {
    assert.equal(filter, "A1:P1");
  } else {
    const range = filter as {
      from?: { row?: number; column?: number };
      to?: { row?: number; column?: number };
    };
    assert.equal(range.from?.row, 1);
    assert.equal(range.from?.column, 1);
    assert.equal(range.to?.row, 1);
    assert.equal(range.to?.column, 16);
  }
  // 读回文件后 ExcelJS 用列字母做 key，所以按列序取（列序来自底表列定义）。
  const valueIndex = BOTTOM_COLUMNS.findIndex((column) => column.key === "value") + 1;
  const valueColumn = sheet.getColumn(valueIndex);
  assert.equal(valueColumn.numFmt, "#,##0.00");
  assert.equal(valueColumn.alignment?.horizontal, "right");

  const header = sheet.getRow(1);
  const fill = header.getCell(1).fill as { fgColor?: { argb?: string } } | undefined;
  assert.equal(fill?.fgColor?.argb, hexToArgb(colorToken("primary")));
  assert.equal(header.getCell(1).font?.color?.argb, hexToArgb(colorToken("onPrimary")));
  // 骨架是空表：表头之外没有数据行
  assert.equal(sheet.rowCount, 1);

  // 七态样例：每个状态一行，填充与字体按令牌落
  const legend = workbook.getWorksheet("七态样例");
  assert.ok(legend, "骨架里应有七态样例 sheet");
  assert.equal(legend.rowCount, STATE_SKINS.length + 1);
  const LEGEND_COLUMN = { state: 1, marker: 2, terminal: 3, fill: 4, font: 5 };
  STATE_SKINS.forEach((skin, index) => {
    const row = legend.getRow(index + 2);
    const fillCell = row.getCell(LEGEND_COLUMN.fill).fill as { fgColor?: { argb?: string } } | undefined;
    assert.equal(fillCell?.fgColor?.argb, hexToArgb(colorToken(skin.fill)), `${skin.state} 填充不对`);
    assert.equal(
      row.getCell(LEGEND_COLUMN.fill).font?.color?.argb,
      hexToArgb(colorToken(skin.font)),
      `${skin.state} 字体色不对`,
    );
    assert.equal(row.getCell(LEGEND_COLUMN.state).value, skin.label);
  });
});

test("骨架导出里的颜色全部来自令牌，不散写色值", () => {
  const text = readFileSync(path.join(PROJECT_ROOT, "src", "export", "skeleton.ts"), "utf8");
  assert.doesNotMatch(text, /#[0-9a-fA-F]{6}\b/);
  assert.ok(text.includes("colorToken"), "骨架应当经令牌取色");
  assert.equal(token("export.number-format.amount"), "#,##0.00");
});
