/**
 * 骨架预览命令：只打印版式，不接任何取数。
 *
 * 用法：
 *   npm run skeleton -- --case empty     空批次：空态回显 + 空表头骨架
 *   npm run skeleton -- --case error     字段缺失：错态回显（稳定错误码 + 定位点）
 *
 * 这个命令存在的意义：让「空态 / 错态 / 进度行 / 表格版式」在没有真实数据、
 * 没有院内凭据的情况下也能被看见、被核对 —— 后面每个功能任务都往这套版式里填。
 *
 * 三条纪律：
 *   1. **不接取数**：本命令不读任何报表、不发任何请求，用的都是 `tests/fixtures/skeleton/` 里的夹具；
 *   2. **不写正式产物**：骨架只落 `tests/snapshots/<case>/`，绝不写 `out/<期间>/`；
 *   3. **不伪造截图**：`docs/screenshots/` 保持为空，真实运行截图由收尾的截图任务采集。
 *
 * 参考能力：源产品 `src/run.ts` 的 `runMain()` —— **一段脚本一次跑完**。
 * 这里保留「一次跑完」的形状，但把产出从「一段回显」换成「一份可核对的版式快照」。
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import { OpsError } from "../core/errors.ts";
import { loadBatchPlan } from "../core/plan.ts";
import { writeSkeletonPackage, type SkeletonSystem } from "../export/skeleton.ts";
import { flagString, parseArgs } from "./args.ts";
import {
  renderEmptyState,
  renderErrorState,
  renderKeyValues,
  renderNote,
  renderSection,
  renderTitle,
} from "./layout.ts";
import { ProgressReporter } from "./progress.ts";
import { statusLine } from "./tokens.ts";

/** 夹具目录。 */
const FIXTURE_DIR = path.join("tests", "fixtures", "skeleton");

/** 骨架快照目录。 */
const SNAPSHOT_DIR = path.join("tests", "snapshots");

/** 骨架计划里额外的字段：本期预期要落的表壳。 */
type SkeletonPlan = {
  batch: string;
  period: string;
  systems?: SkeletonSystem[];
  items?: unknown[];
};

/** 读骨架计划夹具（只做版式需要的最小解析）。 */
async function readSkeletonPlan(planPath: string): Promise<SkeletonPlan> {
  const raw = await readFile(planPath, "utf8");
  return JSON.parse(raw) as SkeletonPlan;
}

/** 计划里的表壳；没有就退回空。 */
function systemsOf(plan: SkeletonPlan): SkeletonSystem[] {
  return Array.isArray(plan.systems) ? plan.systems : [];
}

/**
 * 假时钟：让「2 秒一行、10 秒分步」这条进度策略在骨架里就能被看见，
 * 不必真的等 10 秒。`--simulate-ms` 决定每个阶段推进多少毫秒。
 */
class FakeClock {
  private current = 0;

  now = (): number => this.current;

  advance(ms: number): void {
    this.current += ms;
  }
}

async function main(): Promise<number> {
  // 骨架命令没有子命令：`--case empty` 与 `skeleton --case empty` 两种写法都认。
  const argv = process.argv.slice(2);
  const args = parseArgs(argv[0]?.startsWith("--") ? ["skeleton", ...argv] : argv);
  const scenario = flagString(args, "case", "empty");
  if (scenario !== "empty" && scenario !== "error") {
    console.error(statusLine("error", `--case 只支持 empty 或 error，收到：${scenario}`));
    return 1;
  }

  const root = path.resolve(flagString(args, "root", process.cwd()));
  const planPath = path.resolve(
    root,
    flagString(args, "plan", path.join(FIXTURE_DIR, `${scenario}-plan.json`)),
  );
  const snapshotDir = path.resolve(
    root,
    flagString(args, "out", path.join(SNAPSHOT_DIR, scenario)),
  );
  const simulateMs = Number(flagString(args, "simulate-ms", "0"));

  const plan = await readSkeletonPlan(planPath);
  const systems = systemsOf(plan);
  const relativePlan = path.relative(root, planPath) || planPath;

  const clock = new FakeClock();
  const progress = new ProgressReporter({ now: clock.now });

  console.log(
    renderTitle("批次", `${plan.batch} · 计划 ${relativePlan} · 口径基线 0 条`),
  );
  if (simulateMs > 0) {
    console.log(renderNote(`（骨架演示：每个阶段模拟耗时 ${(simulateMs / 1000).toFixed(1)}s，用于看进度行策略）`));
  }
  console.log("");

  // ── 取数阶段 ────────────────────────────────────────────────
  console.log(renderSection("取数阶段"));
  progress.stage("取数阶段");
  progress.step(`读批次计划 ${relativePlan}`);

  const items = Array.isArray(plan.items) ? plan.items : [];
  if (items.length === 0) {
    clock.advance(simulateMs);
    progress.end("取数阶段 · 批次计划里没有取数项（items 为空）", "skip");
  } else {
    // 有取数项：走正式的批次计划校验，校验不过就是错态。
    try {
      await loadBatchPlan(planPath);
      clock.advance(simulateMs);
      progress.end("取数阶段 · 计划校验通过（骨架不取数）", "ok");
    } catch (error) {
      clock.advance(simulateMs);
      progress.end("取数阶段 · 计划校验未通过", "error");
      console.log("");
      for (const line of renderErrorState(
        codeOf(error),
        messageOf(error),
        await locatorsOf(error, planPath, root),
      )) {
        console.log(line);
      }
      console.log("");
      console.log(renderSection("错态说明"));
      console.log(renderNote("取数阶段在计划校验处停下：没有取任何数据，也没有落正式导出包。"));
      console.log(renderNote("下一步：补齐上面指出的字段后重跑同一批次。"));
      console.log("");
      await writeSnapshot(snapshotDir, systems);
      return 1;
    }
  }
  console.log("");

  // ── 判定阶段 ────────────────────────────────────────────────
  console.log(renderSection("判定阶段"));
  progress.stage("判定阶段");
  clock.advance(simulateMs);
  progress.end("判定阶段 · 没有可判定的金额格（骨架不判定）", "skip");
  console.log("");

  // ── 导出阶段 ────────────────────────────────────────────────
  console.log(renderSection("导出阶段"));
  progress.stage("导出阶段");
  progress.step("搭表头骨架（冻结首行 · 自动筛选 · 数值右对齐）");
  const snapshot = await writeSnapshot(snapshotDir, systems);
  progress.step(`落 ${path.relative(root, snapshot.file) || snapshot.file}`);
  clock.advance(simulateMs);
  progress.end(`导出阶段 · 落 ${path.relative(root, snapshot.file) || snapshot.file}`, "ok");
  console.log("");

  // ── 空态说明 ────────────────────────────────────────────────
  console.log(renderSection("空态说明"));
  for (const line of renderEmptyState("本期没有可取的数：批次计划里没有任何取数项。", [
    "确认 inbox/<期间>/plan.json 是否已由运营部经办投递",
  ])) {
    console.log(line);
  }
  console.log("");

  // ── 版式快照 ────────────────────────────────────────────────
  console.log(renderSection("版式快照"));
  for (const line of renderKeyValues([
    ["文件", path.relative(root, snapshot.file) || snapshot.file],
    ["sheet", snapshot.sheets.join(" · ")],
    ["说明", "版式快照，不是本期经营分析底表；正式产物在 out/<期间>/"],
  ])) {
    console.log(line);
  }

  return 0;
}

/** 落一份版式快照到 tests/snapshots/<case>/。 */
async function writeSnapshot(
  snapshotDir: string,
  systems: SkeletonSystem[],
): Promise<{ file: string; sheets: string[] }> {
  const result = await writeSkeletonPackage(snapshotDir, systems);
  return { file: result.file, sheets: result.sheets };
}

/** 取稳定错误码。 */
function codeOf(error: unknown): string {
  return error instanceof OpsError ? error.code : "ERR_UNKNOWN";
}

/** 取错误文案。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 错态定位点：计划项 / 字段 / 计划文件 + 格级行列定位版式。
 *
 * 计划级错误给「第几项、哪个字段」，格级错误给「行 R17 / 列 C3」——
 * 后者取自骨架夹具（版式样例），所以标注里写明它不是真实取数结果。
 */
async function locatorsOf(
  error: unknown,
  planPath: string,
  root: string,
): Promise<Array<[string, string]>> {
  const locators: Array<[string, string]> = [];

  if (error instanceof OpsError) {
    const index = error.detail["index"];
    const field = error.detail["field"];
    if (index !== undefined && field !== undefined) {
      locators.push(["计划项", `${String(index)}/2 · 字段 ${String(field)}`]);
    }
    locators.push(["计划文件", path.relative(root, planPath) || planPath]);
  }

  try {
    const cell = JSON.parse(
      await readFile(path.join(FIXTURE_DIR, "error-cell.json"), "utf8"),
    ) as { row_ref: string; col_ref: string; metric: string; note: string };
    locators.push(["行列", `行 ${cell.row_ref} · 列 ${cell.col_ref} · 指标 ${cell.metric}`]);
    locators.push(["说明", cell.note]);
  } catch {
    // 夹具不在就不补这一行，不影响主错误的定位。
  }

  return locators;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(statusLine("error", error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
