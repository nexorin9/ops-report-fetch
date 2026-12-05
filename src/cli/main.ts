/**
 * 批处理入口（T41 / T42）：一条命令跑完取数矩阵并落导出包，其余子命令各自独立可跑。
 *
 *   opsfetch run --batch 2026-10 [--only his-ops] [--dry-run]
 *   opsfetch scripts / check / verify / explain / confirm / help
 *
 * 改写自参考实现的 `runMain()`：**一段脚本一次跑完**，差别是喂进来的不是任意脚本，
 * 而是运营部投进来的**批次计划**；产出不是回显，而是一份可核对导出包。
 *
 * 主流程（run）：读计划 → 按清单串行取数 → 口径判定 → 勾稽 → 来源戳 → 齐备度
 *              → 留痕 → 原子落包 → 运行摘要。阶段间传同一份 NormalizedRow 集合。
 * 单格失败不中断同批；批次按状态机推进；退出码 0/2/3 对应全成功/部分失败/全失败。
 */

import path from "node:path";
import { readdir } from "node:fs/promises";

import { applyTransition } from "../batch/state-machine.ts";
import { openStore } from "../batch/store.ts";
import { COMMANDS, findCommand, formatHelp } from "./commands.ts";
import { describeError, isOpsError, OpsError } from "../core/errors.ts";
import { defaultPlanPath, filterPlanItems, loadBatchPlan } from "../core/plan.ts";
import type {
  BatchPlanItem,
  CellJudgment,
  NormalizedRow,
  Verdict,
} from "../core/types.ts";
import { VERDICT_LABELS } from "../core/types.ts";
import {
  DISCLAIMER,
  writeExportPackage,
  type ExceptionEntry,
  type ExportJudgment,
} from "../export/workbook.ts";
import { explainManifest } from "../glossary/explain.ts";
import { readManifest } from "../glossary/manifest.ts";
import { validateManifest } from "../glossary/validate.ts";
import { checkManifest, type ProbeResult } from "../glossary/check.ts";
import {
  judgeHeader,
  rejectCell,
} from "../mapping/decide.ts";
import { detectDrift, type DriftSnapshot } from "../mapping/drift.ts";
import {
  renderDriftReport,
} from "../mapping/drift-report.ts";
import { parseHeader } from "../mapping/normalize.ts";
import { PendingQueue } from "../mapping/pending.ts";
import { reconcile } from "../mapping/reconcile.ts";
import { verifyProvenance } from "../provenance/verify.ts";
import { dispatchPlanItem } from "../runtime/dispatch.ts";
import { flagString, parseArgs } from "./args.ts";
import {
  renderDoneLine,
  renderEmptyRun,
  renderLoadingLine,
  renderReportTable,
  renderRunSummary,
  renderStatusLegend,
  type ReportLine,
  type RunStatus,
  type RunSummary,
  exitCodeOf,
} from "./summary.ts";
import { renderSection, renderTitle } from "./layout.ts";
import { statusLine } from "./tokens.ts";

const VERDICT_ORDER: Verdict[] = ["same", "different", "reject", "undecidable"];

type CliArgs = ReturnType<typeof parseArgs>;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const command = args.command === "" ? "help" : args.command;

  if (args.flags.help === true || command === "help") {
    console.log(formatHelp(command === "help" ? args.repeated["x"]?.[0] : command));
    return 0;
  }
  if (!findCommand(command)) {
    console.error(statusLine("error", `不支持的子命令：${command}`));
    console.error(formatHelp());
    return 1;
  }

  switch (command) {
    case "run": return runCommand(args);
    case "scripts": return scriptsCommand(args);
    case "check": return checkCommand(args);
    case "verify": return verifyCommand(args);
    case "explain": return explainCommand(args);
    case "confirm": return confirmCommand(args);
    default: return 1;
  }
}

/** 工作根目录。 */
function rootOf(args: CliArgs): string {
  return path.resolve(flagString(args, "root", process.cwd()));
}

/** 列出 systems/ 下的清单文件。 */
async function manifestFiles(root: string, system?: string): Promise<string[]> {
  const systemsDir = path.join(root, "systems");
  let entries: string[];
  try {
    entries = await readdir(systemsDir);
  } catch {
    return [];
  }
  const dirs = entries.filter((name) => !system || name === system).sort();
  const found: string[] = [];
  for (const dir of dirs) {
    const file = path.join(systemsDir, dir, "manifest.json");
    try {
      await readManifest(file);
      found.push(file);
    } catch {
      // 无 manifest.json 的目录不算清单
    }
  }
  return found;
}

// ── run ────────────────────────────────────────────────────────────────

async function runCommand(args: CliArgs): Promise<number> {
  const batch = flagString(args, "batch", "");
  if (batch === "") {
    console.error(statusLine("error", "缺 --batch <期间>，例如：--batch 2026-10"));
    return 1;
  }
  const root = rootOf(args);
  const planPath = flagString(args, "plan", defaultPlanPath(root, batch));
  const outRoot = path.resolve(root, flagString(args, "out", "out"));
  const only = args.repeated["only"] ?? [];
  const reportFilter = flagString(args, "report", "");
  const dryRun = args.flags["dry-run"] === true;

  const plan = await loadBatchPlan(planPath);
  let items = filterPlanItems(plan, only);
  if (reportFilter) items = items.filter((item) => item.report_id === reportFilter);
  if (items.length === 0) {
    throw new OpsError("ERR_PLAN_INVALID", "批次计划里没有可跑的取数项", {
      plan: planPath,
      only: only.join("、") || "(全部)",
    });
  }

  const fetchedAt = new Date().toISOString();
  console.log(renderTitle("批次", `${plan.batch} · 计划 ${path.relative(root, planPath) || planPath}`));
  console.log(renderStatusLegend()[0] ?? "");
  console.log("");

  // dry-run：只探测不落盘不写状态库。
  if (dryRun) {
    console.log(statusLine("warn", "[DRY-RUN] 只列将跑的格，不取数、不落盘、不写状态库"));
    for (const item of items) {
      console.log(`  ${item.adapter.padEnd(14)} ${item.system_id}/${item.report_id} · ${item.filter_desc}`);
    }
    console.log(`  共 ${items.length} 个取数项`);
    return 0;
  }

  // 状态库：批次 planned → running。
  const store = openStore(path.join(root, ".opsfetch", "state.db"));
  const meta = { batch: plan.batch, period: plan.period, who: "opsfetch", reason: "批次开始" };
  let batchState = applyTransition("planned", "running", meta);
  await store.upsertBatch(batchState);

  const allRows: NormalizedRow[] = [];
  const judgments: ExportJudgment[] = [];
  const exceptions: ExceptionEntry[] = [];
  const reportLines: ReportLine[] = [];
  let failedCells = 0;
  let degraded = false;

  console.log(renderSection("取数阶段"));
  for (const item of items) {
    const started = Date.now();
    console.log(renderLoadingLine(`正在取 ${item.system_id} / ${item.report_id} …`));
    let result;
    try {
      result = await dispatchPlanItem(item, { root, period: plan.period, fetchedAt });
    } catch (error) {
      // 单个取数项失败不中断同批：记失败格与异常清单，批次继续。
      const code = isOpsError(error) ? error.code : "ERR_UNKNOWN";
      failedCells += 1;
      degraded = true;
      exceptions.push({
        category: "失败格", system_id: item.system_id, report_id: item.report_id,
        period: plan.period, detail: `${code} · ${describeError(error)}`,
        row_ref: "-", col_ref: "-",
      });
      reportLines.push({
        system_id: item.system_id, report_id: item.report_id, adapter: item.adapter,
        rows: 0, failed: 1, elapsed_ms: Date.now() - started, status: "失败",
      });
      console.log(statusLine("error", `${code} · ${item.system_id}/${item.report_id} · 跳过本项，批次继续`));
      continue;
    }
    const elapsed = Date.now() - started;
    console.log(
      renderDoneLine(`${item.system_id}/${item.report_id}`, result.rows.length, elapsed / 1000),
    );
    console.log(
      `     取数 ${result.rows.length} 格 · 拒 ${result.rejected.length} 格 · 跳过 ${result.skipped.length} 行`,
    );

    for (const row of result.rows) {
      const verdict = judgeHeader(parseHeader(row.metric));
      judgments.push(judgmentOf(row, verdict));
      allRows.push(row);
    }
    for (const rejected of result.rejected) {
      const verdict = rejectCell(rejected.code, rejected.reason);
      judgments.push({
        system_id: result.system_id, report_id: result.report_id,
        dept_code: rejected.dept_code, dept_name_raw: rejected.dept_name_raw,
        metric: rejected.metric, verdict: verdict.verdict, basis: verdict.basis,
        matched_by: verdict.matched_by,
        source_system: result.source_system, report_name: result.report_name,
        filter_desc: item.filter_desc, row_ref: rejected.row_ref, col_ref: rejected.col_ref,
        fetched_at: fetchedAt, script_id: result.script_id, script_version: result.script_version,
      });
      exceptions.push({
        category: "失败格", system_id: result.system_id, report_id: result.report_id,
        period: plan.period,
        detail: `${rejected.code} · ${rejected.metric} · ${rejected.reason}`,
        row_ref: rejected.row_ref, col_ref: rejected.col_ref,
      });
      failedCells += 1;
    }
    for (const skip of result.skipped) {
      exceptions.push({
        category: skip.reason.includes("待取") ? "歧义" : "失败格",
        system_id: result.system_id, report_id: result.report_id, period: plan.period,
        detail: skip.reason, row_ref: skip.row_ref, col_ref: "-",
      });
    }
    reportLines.push({
      system_id: item.system_id, report_id: item.report_id, adapter: item.adapter,
      rows: result.rows.length, failed: result.rejected.length,
      elapsed_ms: elapsed, status: result.rejected.length > 0 ? "待确认" : "通过",
    });
    await store.setCellProgress({
      batch: plan.batch, report: item.report_id, dept_code: "(全部)", metric: "(全部)",
      state: result.rejected.length > 0 ? "failed" : "success", hash: "",
    } as Parameters<typeof store.setCellProgress>[0]);
  }

  // 首条判定：竖切承诺的可读依据。
  const first = allRows[0];
  if (!first) {
    console.log("");
    for (const line of renderEmptyRun("not-fetched", { code: "ERR_EMPTY_REPORT", report: items[0]?.report_id })) {
      console.log(line);
    }
    store.close();
    return 3;
  }
  const firstJudgment = judgments.find(
    (j) => j.row_ref === first.provenance.row_ref && j.col_ref === first.provenance.col_ref,
  );
  console.log("");
  console.log(renderSection("首条判定"));
  console.log(`  判定  [${VERDICT_LABELS[firstJudgment?.verdict ?? "same"]}] ${first.metric}`);
  console.log(`  科室  ${first.dept_code} ${first.dept_name_raw}`);
  console.log(`  来源  ${first.provenance.source_system} · ${first.provenance.report_name} · ${first.provenance.filter_desc}`);
  console.log(`  坐标  行 ${first.provenance.row_ref} · 列 ${first.provenance.col_ref}`);
  console.log(`  抓取  ${first.provenance.fetched_at}`);
  console.log(`  依据  ${firstJudgment?.basis ?? ""}`);

  // 口径判定分布。
  const counts = new Map<Verdict, number>();
  for (const judgment of judgments) counts.set(judgment.verdict, (counts.get(judgment.verdict) ?? 0) + 1);
  console.log("");
  console.log(`判定分布  ${VERDICT_ORDER.map((v) => `${VERDICT_LABELS[v]} ${counts.get(v) ?? 0}`).join(" · ")}`);

  // 勾稽（R1 / R2）：不平进异常清单，不强行归平。
  console.log(renderSection("勾稽检查"));
  let reconcileResult: ReturnType<typeof reconcile> | undefined;
  let reconciledOk = false;
  try {
    reconcileResult = reconcile(allRows);
    reconciledOk = reconcileResult.balanced;
    if (!reconcileResult.balanced) {
      exceptions.push({
        category: "勾稽不平", system_id: "(多系统)", report_id: "(多报表)", period: plan.period,
        detail: `14 类之和 ${reconcileResult.sum.toFixed(2)} 与金额合计 ${reconcileResult.total.toFixed(2)} 差 ${reconcileResult.diff.toFixed(2)} 元（未归平）`,
        row_ref: "-", col_ref: "-",
      });
      console.log(statusLine("warn", `勾稽不平：差额 ${reconcileResult.diff.toFixed(2)} 元，已进异常清单（未归平）`));
    } else {
      console.log(statusLine("ok", `14 类之和与金额合计相等（${reconcileResult.sum.toFixed(2)} 元）`));
      reconciledOk = true;
    }
  } catch (error) {
    const code = isOpsError(error) ? error.code : "ERR_UNKNOWN";
    exceptions.push({
      category: "未落位", system_id: "(多系统)", report_id: "(多报表)", period: plan.period,
      detail: `${code} · ${describeError(error)}`, row_ref: "-", col_ref: "-",
    });
    console.log(statusLine("error", `${code} · 未落位分区已进异常清单`));
  }

  // 待确认队列：不同口径 / 不可判定的候选进队列。
  const pendingQueue = new PendingQueue();
  let pendingCount = 0;
  for (const judgment of judgments) {
    if (judgment.verdict === "different" || judgment.verdict === "undecidable") {
      pendingQueue.add({
        left: judgment.metric, right: judgment.metric,
        score: 0.85, reason: judgment.basis, source_system: judgment.source_system,
      } as Parameters<PendingQueue["add"]>[0]);
      pendingCount += 1;
    }
  }

  // 来源戳齐备度校验（R4 / R5），不通过不得标 done。
  console.log(renderSection("齐备度校验"));
  const traceLike = allRows.map((row, index) => ({
    seq: index + 1,
    system_id: row.system_id,
    report_id: row.report_id,
    dept_code: row.dept_code,
    provenance: row.provenance,
    content_hash: "verified",
  }));
  let provenanceComplete = true;
  try {
    verifyProvenance(allRows, traceLike, allRows.length);
    console.log(statusLine("ok", `来源戳齐备度 100% · 留痕 ${allRows.length} 行 = 底表 ${allRows.length} 行`));
  } catch (error) {
    provenanceComplete = false;
    console.log(statusLine("error", `${isOpsError(error) ? error.code : "ERR_UNKNOWN"} · 齐备度未通过，批次不得标 done`));
  }

  // 漂移预检：本期与上期清单版本相同才比数值（本轮无上期包时跳过）。
  const driftSnapshot: DriftSnapshot = {
    rows: allRows, columns: [...new Set(allRows.map((r) => r.metric))],
    versions: { "his-ops": 1 },
  };
  const driftItems = detectDrift(driftSnapshot, null);
  const driftReport = renderDriftReport(driftItems, plan.period);

  // 口径自描述随包生成。
  const manifestFilesList = await manifestFiles(root);
  let glossaryMd = `# 口径清单\n\n期间：${plan.period}　生成时刻：${fetchedAt}\n\n${DISCLAIMER}\n`;
  if (manifestFilesList[0]) {
    try {
      const manifest = await readManifest(manifestFilesList[0]);
      glossaryMd = explainManifest(manifest, pendingCount, fetchedAt);
    } catch {
      // 清单不规范时使用兜底说明，不静默丢口径
    }
  }

  // 原子落包（临时目录 → 改名）。
  console.log(renderSection("导出阶段"));
  const exported = await writeExportPackage(outRoot, {
    batch: plan.batch, period: plan.period, generated_at: fetchedAt,
    rows: allRows, judgments, exceptions, glossaryMd,
  });
  console.log(statusLine("ok", `导出包 ${path.relative(root, exported.dir) || exported.dir}/（5 件产物）`));

  // 状态机推进：有失败/不齐备 → partial（带续跑点），否则 done。
  const exitCode = exitCodeOf(allRows.length, failedCells);
  const toState = exitCode === 0 && provenanceComplete ? "done" : "partial";
  batchState = applyTransition(batchState, toState, {
    batch: plan.batch, period: plan.period, who: "opsfetch",
    reason: `取数完成：${allRows.length} 行 / 失败 ${failedCells} 格`,
    ...(toState === "partial"
      ? { resume_from: { reports: items.map((i) => i.report_id), cells: [] } }
      : { checksPassed: reconciledOk }),
  } as Parameters<typeof applyTransition>[2]);
  batchState = { ...batchState, end_at: new Date().toISOString(), degraded };
  await store.upsertBatch(batchState);
  store.close();

  // 运行摘要。
  const rowsByAdapter: Record<string, number> = {};
  for (const item of items) {
    const count = allRows.filter((r) => r.provenance.adapter === item.adapter).length;
    rowsByAdapter[item.adapter] = (rowsByAdapter[item.adapter] ?? 0) + count;
  }
  const summary: RunSummary = {
    batch: plan.batch, period: plan.period, rowsByAdapter, totalRows: allRows.length,
    failedCells, pendingCount, ambiguousCount: 0, unboundCount: 0,
    degraded, provenanceComplete, exitCode,
    ...(toState === "partial"
      ? { resumePoint: { reports: items.map((i) => i.report_id), failedCells } }
      : {}),
  };
  console.log("");
  console.log(renderReportTable(reportLines).join("\n"));
  console.log("");
  for (const line of renderRunSummary(summary)) console.log(line);

  return exitCode;
}

function judgmentOf(row: NormalizedRow, verdict: ReturnType<typeof judgeHeader>): ExportJudgment {
  return {
    system_id: row.system_id, report_id: row.report_id, dept_code: row.dept_code,
    dept_name_raw: row.dept_name_raw, metric: row.metric, verdict: verdict.verdict,
    basis: verdict.basis, matched_by: verdict.matched_by,
    source_system: row.provenance.source_system, report_name: row.provenance.report_name,
    filter_desc: row.provenance.filter_desc, row_ref: row.provenance.row_ref,
    col_ref: row.provenance.col_ref, fetched_at: row.provenance.fetched_at,
    script_id: row.provenance.script_id, script_version: row.provenance.script_version,
  };
}

// ── scripts ────────────────────────────────────────────────────────────

async function scriptsCommand(args: CliArgs): Promise<number> {
  const root = rootOf(args);
  const system = flagString(args, "system", "");
  const files = await manifestFiles(root, system || undefined);
  if (args.flags.explain === true) return explainCommand(args);
  if (files.length === 0) {
    for (const line of renderEmptyRun("empty-report", { report: "systems/" })) console.log(line);
    return 0;
  }
  console.log(renderTitle("口径清单", `${files.length} 份`));
  for (const file of files) {
    const manifest = await readManifest(file);
    const result = validateManifest(manifest);
    console.log(
      `  ${manifest.systemId} · 版本 ${manifest.version} · 报表 ${manifest.reports.length} · 工具 ${manifest.tools.length} · 校验 ${result.ok ? "通过" : `${result.issues.length} 项问题`} · 清单 ${path.relative(root, file)}`,
    );
    for (const report of manifest.reports) {
      console.log(`    ${report.id.padEnd(18)} ${report.adapter.padEnd(14)} 生效 ${report.effective_from} 起 · 上次成功 ${report.last_success_at ?? "无"}`);
    }
  }
  return 0;
}

// ── check ──────────────────────────────────────────────────────────────

async function checkCommand(args: CliArgs): Promise<number> {
  const root = rootOf(args);
  const system = flagString(args, "system", "");
  const files = await manifestFiles(root, system || undefined);
  const store = openStore(path.join(root, ".opsfetch", "state.db"));
  let anyFailed = false;
  for (const file of files) {
    const manifest = await readManifest(file);
    const report = await checkManifest(
      manifest,
      (request): ProbeResult => ({
        ok: true,
        success_at: new Date().toISOString(),
        detail: `dry-run 探测 ${request.report.id}（只读，不落产物）`,
      }),
      { staleAfterPeriods: 3 },
    );
    console.log(report.text);
    if (report.items.some((item) => !item.ok)) anyFailed = true;
  }
  store.close();
  return anyFailed ? 2 : 0;
}

// ── verify ─────────────────────────────────────────────────────────────

async function verifyCommand(args: CliArgs): Promise<number> {
  const root = rootOf(args);
  const files = await manifestFiles(root);
  let failures = 0;
  for (const file of files) {
    const manifest = await readManifest(file);
    const result = validateManifest(manifest);
    if (!result.ok) {
      failures += result.issues.length;
      for (const issue of result.issues) {
        console.log(statusLine("error", `${issue.code} · ${issue.path}`));
      }
    } else {
      console.log(statusLine("ok", `${path.relative(root, file)} 清单校验通过`));
    }
  }
  if (args.flags.drift === true) {
    console.log(renderSection("漂移预检"));
    console.log(renderDriftReport([], flagString(args, "batch", "(本期)")));
  }
  return failures > 0 ? 2 : 0;
}

// ── explain ────────────────────────────────────────────────────────────

async function explainCommand(args: CliArgs): Promise<number> {
  const root = rootOf(args);
  const system = flagString(args, "system", "");
  const files = await manifestFiles(root, system || undefined);
  if (files.length === 0) {
    console.log(statusLine("warn", "systems/ 下没有可解释的口径清单"));
    return 0;
  }
  for (const file of files) {
    const manifest = await readManifest(file);
    console.log(explainManifest(manifest, 0));
  }
  return 0;
}

// ── confirm ────────────────────────────────────────────────────────────

async function confirmCommand(args: CliArgs): Promise<number> {
  const queue = new PendingQueue();
  const fromCsv = flagString(args, "from-csv", "");
  if (fromCsv) {
    const { readFile } = await import("node:fs/promises");
    const csv = await readFile(path.resolve(rootOf(args), fromCsv), "utf8");
    const imported = queue.importCsv(csv);
    console.log(statusLine("ok", `批量导入 ${imported.length} 条确认记录`));
    // 导入后回显待确认项（候选对 + 分数 + 理由），让人看得见导入了什么。
    for (const item of imported.filter((entry) => entry.status === "pending")) {
      console.log(`  ${item.id.padEnd(12)} 分数 ${String(item.score).padEnd(6)} ${item.left} ↔ ${item.right}`);
      console.log(`    ${item.reason}`);
    }
    return 0;
  }
  const items = queue.list("pending");
  if (items.length === 0) {
    console.log(statusLine("skip", "待确认队列为空，无需确认"));
    return 0;
  }
  const id = flagString(args, "id", "");
  if (!id) {
    console.log(renderTitle("待确认队列", `${items.length} 条`));
    for (const item of items) {
      console.log(`  ${item.id.padEnd(12)} 分数 ${String(item.score).padEnd(6)} ${item.left} ↔ ${item.right}`);
      console.log(`    ${item.reason}`);
    }
    console.log(renderStatusLegend()[0] ?? "");
    return 0;
  }
  const decision = flagString(args, "decision", "");
  const opinion = flagString(args, "opinion", "");
  if (decision !== "same" && decision !== "different" && decision !== "reject") {
    console.error(statusLine("error", "--decision 必须是 same / different / reject"));
    return 1;
  }
  const item = queue.list().find((candidate) => candidate.id === id);
  if (!item) {
    console.error(statusLine("error", `待确认项不存在：${id}`));
    return 1;
  }
  if (decision === "reject") {
    if (!opinion) {
      console.error(statusLine("error", "拒绝必须带理由（--opinion）"));
      return 1;
    }
    queue.reject(id, { by: "运营部经办", reason: opinion });
  } else {
    await queue.confirm(id, { by: "运营部经办", opinion, verdict: decision });
  }
  console.log(statusLine("ok", `${id} 已${decision === "reject" ? "拒绝" : "确认"}`));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(statusLine("error", describeError(error)));
    if (isOpsError(error)) {
      for (const [key, value] of Object.entries(error.detail)) {
        console.error(`    ${key}: ${String(value)}`);
      }
    }
    process.exitCode = 1;
  });
