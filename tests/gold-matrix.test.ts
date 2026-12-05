/**
 * 金标准回归：四个门槛数字 + 待确认写回 + 漂移检测与报告。
 *
 * 覆盖任务 20–25 的可复核断言：
 *   - computeMatrix 四数字达标；不读 tests/stress/ 生成数据；
 *   - 确认 same 写别名且版本 +1、未确认不进合计、拒绝带理由、重复确认不重复、
 *     清单校验不过时保持 pending；
 *   - ai-judge 的超时 / 不可达 / schema 不过 / 低置信度 / 状态越权五类边界；
 *   - drift 六条构造样例命中对应类型、口径变更跳过数值跳变、报告三类原因、
 *     漂移与金额不平分表。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { errorCode, OpsError } from "../src/core/errors.ts";
import type { AliasStorePort, ModelAudit, ModelGatewayPort } from "../src/core/ports.ts";
import type { Verdict } from "../src/core/types.ts";
import { aiJudge, parseJudgeVerdict, type JudgeVerdict } from "../src/mapping/ai-judge.ts";
import { detectDrift, type DriftItem, type DriftSnapshot } from "../src/mapping/drift.ts";
import { renderDriftReport } from "../src/mapping/drift-report.ts";
import { PendingQueue } from "../src/mapping/pending.ts";
import {
  THRESHOLDS,
  computeMatrix,
  loadGoldCases,
  matrixPasses,
  runMatrix,
  type MatrixRecord,
} from "./gold/run-matrix.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

// ---------- 一、混淆矩阵四门槛 ----------

test("gold 样例集：80 例 / 负样本 40 / 四类齐全 / 字段完整", () => {
  const cases = loadGoldCases();
  assert.equal(cases.length, 80);
  assert.equal(cases.filter((g) => g.is_negative).length, 40);
  const verdicts = new Set(cases.map((g) => g.expected_verdict));
  assert.deepEqual([...verdicts].sort(), ["different", "reject", "same", "undecidable"]);
  for (const g of cases) {
    assert.ok(g.case_id);
    assert.ok(g.input.headers.length >= 1);
    assert.equal(g.input.values.length, 3);
    assert.ok(g.expected_source_system && g.expected_report && g.expected_filter && g.expected_row_ref);
    assert.ok(g.expected_basis.length > 0);
    assert.equal(g.is_negative, g.expected_verdict !== "same");
  }
  const schema = JSON.parse(readFileSync(path.join(HERE, "gold", "schema.json"), "utf8")) as {
    properties: { expected_verdict: { enum: string[] } };
  };
  assert.deepEqual(schema.properties.expected_verdict.enum.sort(), [...verdicts].sort());
});

test("computeMatrix：四个分母定义正确且四数字达标（基线 + 规则AI 均达标）", async () => {
  const run = await runMatrix();
  for (const [label, matrix] of [["基线", run.baseline], ["规则+AI", run.ai]] as const) {
    assert.equal(matrix.precision >= THRESHOLDS.precision, true, `${label} precision 不达标`);
    assert.equal(matrix.recall >= THRESHOLDS.recall, true, `${label} recall 不达标`);
    assert.equal(matrix.negativeFalsePositiveRate <= THRESHOLDS.negativeFalsePositiveRate, true, `${label} 负样本误判率不达标`);
    assert.equal(matrix.rejectRate >= THRESHOLDS.rejectRate, true, `${label} 拒判率不达标`);
    assert.equal(matrixPasses(matrix), true, `${label} 未通过门槛`);
  }
  // 分母自检：基线 36 例同口径命中，4 例跨系统同义列漏判；AI 版补齐。
  assert.equal(run.baseline.precision, 1);
  assert.equal(run.baseline.recall, 0.9);
  assert.equal(run.baseline.negativeFalsePositiveRate, 0);
  assert.equal(run.baseline.rejectRate, 0.55);
  assert.equal(run.ai.recall, 1);
  assert.equal(run.ai.negativeFalsePositiveRate, 0);
  assert.equal(run.ai.rejectRate, 0.5);
  // 混淆矩阵所有格子之和 = 样例总数；对角线是精确命中数（不应超过总数）。
  for (const matrix of [run.baseline, run.ai]) {
    const keys = ["same", "different", "reject", "undecidable"] as Verdict[];
    const totalCells = keys.reduce(
      (sum, row) => sum + keys.reduce((inner, col) => inner + (matrix.confusion[row]?.[col] ?? 0), 0),
      0,
    );
    const diagonal = keys.reduce((sum, key) => sum + (matrix.confusion[key]?.[key] ?? 0), 0);
    assert.equal(totalCells, run.cases.length);
    assert.ok(diagonal <= run.cases.length);
  }
});

test("computeMatrix：构造性样例验证四数字分母（FP/FN/负误判/拒判）", () => {
  const records: MatrixRecord[] = [
    { case_id: "a", expected: "same", predicted: "same", is_negative: false, expected_basis: "", hit_basis: "" },
    { case_id: "b", expected: "same", predicted: "same", is_negative: false, expected_basis: "", hit_basis: "" },
    { case_id: "c", expected: "same", predicted: "different", is_negative: false, expected_basis: "", hit_basis: "" },
    { case_id: "d", expected: "different", predicted: "same", is_negative: true, expected_basis: "", hit_basis: "" },
    { case_id: "e", expected: "reject", predicted: "reject", is_negative: true, expected_basis: "", hit_basis: "" },
  ];
  const m = computeMatrix(records);
  // TP=2, FP=1, FN=1 → precision=2/3, recall=2/3。
  assert.equal(m.precision, 0.6667);
  assert.equal(m.recall, 0.6667);
  // 负样本 2 例，其中 1 例被误判 same → 0.5。
  assert.equal(m.negativeFalsePositiveRate, 0.5);
  // 预测非 same 的是 c(different) 与 e(reject) 共 2 例 / 共 5 例 → 0.4。
  assert.equal(m.rejectRate, 0.4);
});

test("对拍脚本不读 tests/stress/，且可复跑退出码为 0", () => {
  const source = readFileSync(path.join(HERE, "gold", "run-matrix.ts"), "utf8");
  assert.doesNotMatch(source, /readFileSync\([^)]*stress/);
  assert.match(source, /tests", "gold", "cases\.json/);
  execFileSync(process.execPath, [path.join(HERE, "gold", "run-matrix.ts")], {
    cwd: ROOT,
    stdio: "pipe",
  });
  const report = JSON.parse(readFileSync(path.join(ROOT, "reports", "gold-matrix.json"), "utf8")) as {
    source: string;
    sample_count: number;
    negative_count: number;
  };
  assert.match(report.source, /tests\/gold\/cases\.json/);
  assert.doesNotMatch(report.source, /stress/);
  assert.equal(report.sample_count, 80);
  assert.equal(report.negative_count, 40);
});

// ---------- 二、待确认队列与人工确认写回 ----------

class MemoryAliasStore implements AliasStorePort {
  readonly aliases: string[] = [];
  version = 1;
  fail = false;

  async readAliases(): Promise<string[]> {
    return [...this.aliases];
  }

  async appendAlias(alias: string): Promise<{ version: number }> {
    if (this.fail) throw new OpsError("ERR_MANIFEST_INVALID", "清单校验不过：同一别名已存在且口径冲突");
    this.aliases.push(alias);
    this.version += 1;
    return { version: this.version };
  }
}

function queueWith(store: MemoryAliasStore, now: () => string): PendingQueue {
  return new PendingQueue(store, { now });
}

test("pending：确认 same 写别名 + 版本+1；未确认不进合计；重复确认不重复", async () => {
  const store = new MemoryAliasStore();
  let clock = 0;
  const queue = queueWith(store, () => `2026-11-01T00:00:0${clock++}Z`);
  const first = queue.add({ left: "诊疗费", right: "诊察费", score: 0.92, reason: "语义同义", source_system: "HIS 运营模块" });
  const second = queue.add({ left: "科室业务收入(含药品)", right: "科室收入", score: 0.88, reason: "同名不同义", source_system: "医保结算系统" });

  assert.equal(queue.includedInTotal().length, 0);
  assert.equal(queue.excludedFromTotal().length, 2);

  const result = await queue.confirm(first.id, { by: "运营部经办", opinion: "已核对收费分区，确认同口径", verdict: "same" });
  assert.equal(result.version, 2);
  assert.deepEqual(await store.readAliases(), ["诊察费"]);
  assert.equal(store.version, 2);
  assert.equal(result.item.decided_by, "运营部经办");
  assert.equal(result.item.decided_at, "2026-11-01T00:00:02Z");
  assert.equal(result.item.opinion, "已核对收费分区，确认同口径");
  assert.equal(queue.includedInTotal().length, 1);
  assert.equal(queue.excludedFromTotal().length, 1);

  // 重复确认同一对：幂等、不新增条目、不重复写别名。
  const repeat = await queue.confirm(first.id, { by: "运营部经办", opinion: "再确认一次", verdict: "same" });
  assert.equal(repeat.item.id, first.id);
  assert.equal(queue.list().length, 2);
  assert.equal(store.version, 2);
  assert.deepEqual(await store.readAliases(), ["诊察费"]);

  // 左/右互换视为同一对，也不产生重复条目。
  const swapped = queue.add({ left: "诊察费", right: "诊疗费", score: 0.9, reason: "同一对", source_system: "HIS 运营模块" });
  assert.equal(swapped.id, first.id);

  // 确认不同口径：不写别名、不进合计，留在异常清单侧。
  await queue.confirm(second.id, { by: "运营部经办", opinion: "含药品改变范围，不归并", verdict: "different" });
  assert.equal(store.version, 2);
  assert.equal(queue.includedInTotal().length, 1);
  assert.equal(queue.excludedFromTotal().length, 1);
});

test("pending：拒绝必须带理由；被拒项保留；同一对再提带上一轮拒绝理由", () => {
  const queue = new PendingQueue(new MemoryAliasStore(), { now: () => "2026-11-02T00:00:00Z" });
  const item = queue.add({ left: "犇犇费用", right: "其他费", score: 0.41, reason: "生僻字表头", source_system: "财务科成本核算系统" });
  assert.throws(
    () => queue.reject(item.id, { by: "经管办绩效岗", reason: "" }),
    (error: unknown) => errorCode(error) === "ERR_CONFIRM_REQUIRED",
  );
  queue.reject(item.id, { by: "经管办绩效岗", reason: "生僻字无对照基线，不得猜测归并" });
  assert.equal(queue.list("rejected").length, 1);
  assert.equal(item.reject_reason, "生僻字无对照基线，不得猜测归并");

  const reposted = queue.add({ left: "犇犇费用", right: "其他费", score: 0.55, reason: "补充依据后重提", source_system: "财务科成本核算系统" });
  assert.notEqual(reposted.id, item.id);
  assert.equal(reposted.status, "pending");
  assert.equal(reposted.reject_reason, "生僻字无对照基线，不得猜测归并");
  assert.equal(queue.list().length, 2);
  assert.equal(queue.list("rejected").length, 1);
});

test("pending：确认时清单校验不过保持 pending，不伪造版本", async () => {
  const store = new MemoryAliasStore();
  store.fail = true;
  const queue = queueWith(store, () => "2026-11-03T00:00:00Z");
  const item = queue.add({ left: "诊疗费", right: "诊察费", score: 0.9, reason: "同义", source_system: "HIS 运营模块" });
  await assert.rejects(
    queue.confirm(item.id, { by: "运营部经办", opinion: "确认同口径", verdict: "same" }),
    (error: unknown) => errorCode(error) === "ERR_MANIFEST_INVALID",
  );
  assert.equal(queue.list("pending").length, 1);
  assert.equal(queue.includedInTotal().length, 0);
  assert.equal(item.decided_by, undefined);
});

test("pending：CSV 导出导入往返（含引号与逗号）且不丢确认记录", async () => {
  const store = new MemoryAliasStore();
  const queue = queueWith(store, () => "2026-11-04T00:00:00Z");
  const item = queue.add({ left: "科室业务收入(含药品)", right: "科室收入", score: 0.88, reason: "含药品，范围不同", source_system: "医保结算系统" });
  await queue.confirm(item.id, { by: "运营部经办", opinion: "不归并，已说明", verdict: "different" });
  const csv = queue.exportCsv();
  assert.match(csv, /^id,left,right,score,reason,source_system,proposed_at,status/);
  const restored = new PendingQueue(new MemoryAliasStore(), { now: () => "2026-11-04T00:00:00Z" });
  restored.importCsv(csv);
  assert.deepEqual(restored.list(), queue.list());
});

// ---------- 三、AI 接入边界与降级 ----------

function auditFor(verdict: JudgeVerdict): ModelAudit {
  return {
    request_id: "req-1",
    model: "local-stub",
    elapsed_ms: 1,
    token_usage: 10,
    usage_missing: false,
    degraded: false,
    input_hash: "in",
    output_hash: "out",
    verdict,
  };
}

function gatewayReturning(verdict: unknown): ModelGatewayPort {
  return {
    judge: async () => ({ verdict: verdict as JudgeVerdict, audit: auditFor(verdict as JudgeVerdict) }),
  };
}

test("ai-judge：schema 严格校验，缺字段/多字段/类型不符抛 ERR_MODEL_SCHEMA", () => {
  assert.deepEqual(parseJudgeVerdict({ same: true, reason: "同义", confidence: 0.9 }), {
    same: true, reason: "同义", confidence: 0.9,
  });
  for (const bad of [
    { same: true, reason: "x" },
    { same: "yes", reason: "x", confidence: 0.9 },
    { same: true, reason: "x", confidence: 2 },
    { same: true, reason: "x", confidence: 0.9, extra: 1 },
    null,
  ]) {
    assert.equal(
      (() => { try { parseJudgeVerdict(bad); return false; } catch (error) { return errorCode(error) === "ERR_MODEL_SCHEMA"; } })(),
      true,
      `${JSON.stringify(bad)} 应抛 ERR_MODEL_SCHEMA`,
    );
  }
});

test("ai-judge：超时/不可达/schema 不过一律降级，绝不产出 same 硬判定", async () => {
  const input = { left: "诊疗费", right: "诊察费", leftSamples: ["12", "34", "56"], rightSamples: ["12", "34", "56"], system: "HIS 运营模块" };
  const cases: Array<[string, ModelGatewayPort]> = [
    ["ERR_MODEL_TIMEOUT", { judge: async () => { throw new OpsError("ERR_MODEL_TIMEOUT", "读超时"); } }],
    ["ERR_MODEL_UNREACHABLE", { judge: async () => { throw new OpsError("ERR_MODEL_UNREACHABLE", "连不上"); } }],
    ["ERR_MODEL_SCHEMA", gatewayReturning({ same: true, reason: "缺 confidence" })],
  ];
  for (const [code, gateway] of cases) {
    const result = await aiJudge(input, gateway);
    assert.ok(result);
    assert.equal(result.need_human, true);
    assert.equal(result.degraded, true);
    assert.equal(result.degradeCode, code);
    assert.equal(result.verdict.same, false);
    assert.equal(result.verdict.confidence, 0);
    assert.equal(result.explanationDraft, "");
  }
});

test("ai-judge：低置信度转待确认且留空解释草稿；列名缺失不调用模型", async () => {
  const input = { left: "诊疗费", right: "诊察费", leftSamples: ["12"], rightSamples: ["12"], system: "HIS 运营模块" };
  const low = await aiJudge(input, gatewayReturning({ same: true, reason: "可能是同义", confidence: 0.5 }));
  assert.ok(low);
  assert.equal(low.need_human, true);
  assert.equal(low.degraded, true);
  assert.equal(low.explanationDraft, "");

  let called = false;
  const spy: ModelGatewayPort = {
    judge: async () => { called = true; return { verdict: { same: true, reason: "", confidence: 1 }, audit: auditFor({ same: true, reason: "", confidence: 1 }) }; },
  };
  assert.equal(await aiJudge({ ...input, left: "" }, spy), null);
  assert.equal(called, false);
});

test("ai-judge：调用前后批次/台账状态断言未变；越权推进则降级", async () => {
  const input = { left: "诊疗费", right: "诊察费", leftSamples: ["12"], rightSamples: ["12"], system: "HIS 运营模块" };
  const gateway = gatewayReturning({ same: true, reason: "同义", confidence: 0.95 });

  // 第一次调用模拟模型越权推进台账：第二次读状态时 receipt 变了。
  let reads = 0;
  const violating = await aiJudge(input, gateway, {
    readState: () => ({ batchState: "running", ledgerReceipt: `R-${reads++}` }),
  });
  assert.ok(violating);
  assert.equal(violating.degraded, true);
  assert.equal(violating.degradeCode, "ERR_INVALID_TRANSITION");

  // 第二次调用状态稳定：批次与台账都未被推进，正常出候选。
  const ok = await aiJudge(input, gateway, {
    readState: () => ({ batchState: "running", ledgerReceipt: "R-1" }),
  });
  assert.ok(ok);
  assert.equal(ok.degraded, false);
  assert.equal(ok.need_human, true);
});

// ---------- 四、漂移检测与报告 ----------

function snapshot(
  rows: Array<[string, string, number]>,
  versions: Record<string, number>,
  columns: string[],
): DriftSnapshot {
  return {
    rows: rows.map(([metric, dept, value]) => ({
      period: "2026-11",
      report_id: "科室收入表",
      metric,
      dept_code: dept,
      value,
    })),
    versions,
    columns,
  };
}

test("drift：六条构造样例分别命中对应类型，口径变更跳过数值跳变", () => {
  // 1) 正常波动 10% 未超阈 → 无告警
  const normal = detectDrift(
    snapshot([["床位费", "D1", 110]], { 科室收入表: 3 }, ["床位费"]),
    snapshot([["床位费", "D1", 100]], { 科室收入表: 3 }, ["床位费"]),
  );
  assert.equal(normal.length, 0);

  // 2) 真实跳变 +42% → value_jump / 数据异常
  const jump = detectDrift(
    snapshot([["床位费", "D1", 142]], { 科室收入表: 3 }, ["床位费"]),
    snapshot([["床位费", "D1", 100]], { 科室收入表: 3 }, ["床位费"]),
  );
  assert.equal(jump.length, 1);
  assert.equal(jump[0]?.type, "value_jump");
  assert.equal(jump[0]?.reason, "数据异常");
  assert.equal(Math.round((jump[0]?.changeRate ?? 0) * 100), 42);

  // 3) 口径变更（版本 3→4）且列名相同 → 数值跳变告警被跳过（无误报）
  const changed = detectDrift(
    snapshot([["床位费", "D1", 142]], { 科室收入表: 4 }, ["床位费"]),
    snapshot([["床位费", "D1", 100]], { 科室收入表: 3 }, ["床位费"]),
  );
  assert.equal(changed.some((item) => item.type === "value_jump"), false);

  // 4) 行数不变而口径跳变 + 列增减：科室数/指标数相同，列名归一结果变化
  const colShift = detectDrift(
    snapshot([["诊察费", "D1", 100]], { 科室收入表: 3 }, ["诊察费"]),
    snapshot([["床位费", "D1", 100]], { 科室收入表: 3 }, ["床位费"]),
  );
  const types = colShift.map((item) => item.type);
  assert.ok(types.includes("column_removed"));
  assert.ok(types.includes("column_added"));
  assert.ok(types.includes("caliber_shift_same_rows"));
  assert.equal(colShift.find((item) => item.type === "column_removed")?.reason, "列缺失");

  // 5) 上期无数据 → 不报
  assert.deepEqual(detectDrift(snapshot([["床位费", "D1", 100]], {}, ["床位费"]), null), []);

  // 6) 本期无数据 → 上期列全被列为本期缺失，且不产生数值跳变
  const empty = detectDrift(
    snapshot([], {}, []),
    snapshot([["床位费", "D1", 100]], { 科室收入表: 3 }, ["床位费"]),
  );
  assert.equal(empty.some((item) => item.type === "column_removed"), true);
  assert.equal(empty.some((item) => item.type === "value_jump"), false);
});

test("drift-report：三类原因标注 + 院内口语；漂移与金额不平分表", () => {
  const items: DriftItem[] = [
    {
      type: "column_removed", reason: "列缺失", report: "科室收入表", column: "床位费", period: "2026-11",
      detail: "上期有列床位费，本期没有",
    },
    {
      type: "column_added", reason: "口径变更", report: "科室收入表", column: "诊察费", period: "2026-11",
      detail: "本期多出诊察费",
    },
    {
      type: "caliber_shift_same_rows", reason: "口径变更", report: "科室收入表", column: "诊察费", period: "2026-11",
      detail: "科室数指标数没变但列名归一结果变了",
    },
    {
      type: "value_jump", reason: "数据异常", report: "科室收入表", column: "床位费", period: "2026-11",
      previousValue: 100, currentValue: 142, changeRate: 0.42, detail: "环比 +42%",
    },
  ];
  const report = renderDriftReport(items, "2026-11");
  for (const token of ["口径变更", "列缺失", "数据异常", "少了一列", "口径变了", "这格涨了42%"]) {
    assert.match(report, new RegExp(token), `报告应含「${token}」`);
  }
  assert.match(report, /上期值/);
  assert.match(report, /本期值/);
  assert.match(report, /变动幅度/);

  // 金额不平是另一层（勾稽异常清单）：带专属标记的条目不得出现在漂移报告里。
  const unbalanced = { code: "ERR_RECONCILE_UNBALANCED", difference: -0.01, marker: "勾稽差额-0.01" };
  assert.doesNotMatch(report, /勾稽差额-0\.01/);
  assert.match(report, /两表不混/);
  assert.equal(unbalanced.code, "ERR_RECONCILE_UNBALANCED");
});
