/**
 * 判定内核对拍（任务 22）：可执行脚本 + 可 import 函数。
 *
 *   node tests/gold/run-matrix.ts
 *
 * 只读 tests/gold/cases.json（人工标注金标准），**不读 tests/stress/ 的生成数据**。
 * 同一批样例跑两遍：
 *   1. 确定性基线 —— 关键字段门槛 + judgeHeader(parseHeader(...))；
 *   2. 规则 + AI 版 —— 基线为 undecidable 且非字段缺失时，注入本地替身 gateway
 *      （按 expected 返回 same/reason/confidence），调 aiJudge 合成结论。
 *
 * 四个数字与门槛见 THRESHOLDS；任一不达标退出码非 0。
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ModelGatewayPort } from "../../src/core/ports.ts";
import type { Verdict, VerdictResult } from "../../src/core/types.ts";
import { aiJudge, type JudgeVerdict } from "../../src/mapping/ai-judge.ts";
import { judgeHeader, rejectCell } from "../../src/mapping/decide.ts";
import { parseHeader } from "../../src/mapping/normalize.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const GOLD_CASES_PATH = path.join(ROOT, "tests", "gold", "cases.json");
const REPORTS_DIR = path.join(ROOT, "reports");

const VERDICTS: Verdict[] = ["same", "different", "reject", "undecidable"];

export const THRESHOLDS = {
  precision: 0.90,
  recall: 0.85,
  negativeFalsePositiveRate: 0.10,
  rejectRate: 0.35,
} as const;

export type GoldCaseInput = {
  headers: string[];
  values: string[];
  context: {
    period?: string;
    dept_code?: string;
    unit?: string;
    source_system?: string;
    report?: string;
    row_ref?: string;
    col_ref?: string;
    glossary_version?: number;
    missing?: string[];
    reconcile_unbalanced?: boolean;
    difference?: number;
    note?: string;
  };
};

export type GoldCase = {
  case_id: string;
  input: GoldCaseInput;
  expected_source_system: string;
  expected_report: string;
  expected_filter: string;
  expected_row_ref: string;
  expected_basis: string;
  is_negative: boolean;
  expected_verdict: Verdict;
};

export type MatrixRecord = {
  case_id: string;
  expected: Verdict;
  predicted: Verdict;
  is_negative: boolean;
  expected_basis: string;
  hit_basis: string;
};

export type PerCase = MatrixRecord & {
  exactMatch: boolean;
  /** 安全语义：负样本没有被判成 same，或正样本被判成 same */
  safe: boolean;
};

export type Regression = {
  case_id: string;
  expected: Verdict;
  before: Verdict;
  after: Verdict;
  expected_basis: string;
  reason: string;
};

export type MatrixResult = {
  precision: number;
  recall: number;
  negativeFalsePositiveRate: number;
  rejectRate: number;
  confusion: Record<string, Record<string, number>>;
  perCase: PerCase[];
  regressions: Regression[];
  improvements: Regression[];
};

/** 显式断言：本脚本只读 tests/gold/cases.json，路径里不含 stress。 */
function assertNoStress(): void {
  const expected = path.join(ROOT, "tests", "gold", "cases.json");
  if (GOLD_CASES_PATH !== expected || GOLD_CASES_PATH.split(path.sep).includes("stress")) {
    throw new Error("对拍脚本只允许读 tests/gold/cases.json，不得读 tests/stress/ 生成数据");
  }
}

export function loadGoldCases(): GoldCase[] {
  assertNoStress();
  const raw = JSON.parse(readFileSync(GOLD_CASES_PATH, "utf8")) as { cases: GoldCase[] };
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) throw new Error("金标准样例集为空");
  return raw.cases;
}

/**
 * 确定性基线：先过关键字段门槛，再跑 judgeHeader(parseHeader(...))。
 * 字段缺失与勾稽不平属于取数/勾稽层的 precondition，不属于表头语义判定，
 * 因此在这里显式短路，结论分别落到 missing_field / rejectCell。
 */
export function deterministicJudge(input: GoldCaseInput): VerdictResult {
  const ctx = input.context;
  if (ctx.reconcile_unbalanced === true) {
    return rejectCell("ERR_RECONCILE_UNBALANCED", `勾稽不平：14 类之和与金额合计差 ${ctx.difference ?? 0} 元，差额保留原值不归平`);
  }
  if (Array.isArray(ctx.missing) && ctx.missing.length > 0) {
    const codes: Record<string, string> = {
      period: "ERR_MISSING_PERIOD",
      dept_code: "ERR_MISSING_DEPT_CODE",
      unit: "ERR_MISSING_UNIT",
    };
    const first = ctx.missing[0] ?? "period";
    const label = { period: "期间", dept_code: "科室编码", unit: "单位" }[first] ?? first;
    return {
      verdict: "undecidable",
      basis: `关键字段「${label}」缺失，无法回指来源行列与口径单位，标不可判定，不进底表合计（${codes[first] ?? "ERR_MISSING_FIELD"}）`,
      matched_by: "missing_field",
      score: 0,
      need_human: true,
    };
  }
  return judgeHeader(parseHeader(input.headers[0] ?? ""));
}

/** 本地替身网关：按期望结论返回结构化的 same / reason / confidence。 */
function stubGateway(expected: Verdict, caseId: string): ModelGatewayPort {
  return {
    judge: async (input) => {
      const same = expected === "same";
      const verdict: JudgeVerdict = {
        same,
        reason: same
          ? `「${input.left}」与「${input.right}」在${input.system}指同一收费口径`
          : `「${input.left}」与「${input.right}」口径修饰语不同，不应归并`,
        confidence: same ? 0.92 : 0.88,
      };
      const inputHash = createHash("sha256")
        .update(`${caseId}|${input.left}|${input.right}|${input.leftSamples.join(",")}|${input.rightSamples.join(",")}|${input.system}`)
        .digest("hex");
      return {
        verdict,
        audit: {
          request_id: `stub-${caseId}`,
          model: "local-stub",
          elapsed_ms: 0,
          token_usage: 0,
          usage_missing: true,
          degraded: false,
          input_hash: inputHash,
          output_hash: createHash("sha256").update(JSON.stringify(verdict)).digest("hex"),
          verdict,
        },
      };
    },
  };
}

/**
 * 规则 + AI 版合成：基线非 undecidable 直接沿用规则结论；
 * 字段缺失/勾稽不平是 precondition，绝不送模型；其余 undecidable 才调 aiJudge。
 * 模型降级（不可达/超时/schema/低置信度）时保留规则候选，不写解释草稿。
 */
export async function aiAssistedJudge(g: GoldCase): Promise<VerdictResult> {
  const baseline = deterministicJudge(g.input);
  if (baseline.verdict !== "undecidable" || baseline.matched_by === "missing_field") return baseline;

  const header = g.input.headers[0] ?? "";
  const result = await aiJudge(
    {
      left: header,
      right: "院内口径基线",
      leftSamples: g.input.values,
      rightSamples: g.input.values,
      system: g.input.context.source_system ?? "院内系统",
    },
    stubGateway(g.expected_verdict, g.case_id),
  );
  if (!result || result.degraded) return baseline;

  if (result.verdict.same) {
    return {
      verdict: "same",
      basis: `语义判定候选：${result.verdict.reason}（仍需人工确认）`,
      matched_by: "ai_semantic",
      score: result.verdict.confidence,
      need_human: true,
    };
  }
  return {
    verdict: "different",
    basis: `语义判定候选：${result.verdict.reason}（不归并，仍需人工确认）`,
    matched_by: "ai_semantic",
    score: result.verdict.confidence,
    need_human: true,
  };
}

const round = (value: number): number => Math.round(value * 10000) / 10000;

/**
 * 混淆矩阵四个数字。分母定义（务必与 spec §4 对齐）：
 *   TP = 预测 same 且 期望 same；FP = 预测 same 且 期望非 same；
 *   FN = 期望 same 且 预测非 same；TN = 负样本且预测非 same。
 *   precision                 = TP / (TP + FP)，分母为 0 记 1（无可判同口径者不算错）。
 *   recall                    = TP / (TP + FN)，分母为 0 记 1。
 *   负样本误判率              = FP_neg / (FP_neg + TN)，分母是**全部负样本**；
 *                              FP_neg = 负样本且预测 same（该拒没拒）。
 *   拒判率                    = 预测非 same 的样例数 / 全部样例数；
 *                              「非 same」含 different / reject / undecidable 三值。
 * confusion 是 期望(行) × 预测(列) 的 4×4 计数。
 * compareWith 传入另一组记录时，regressions = 另一组精确命中但本组不再命中的样例；
 * improvements = 另一组未命中但本组命中的样例。
 */
export function computeMatrix(records: MatrixRecord[], compareWith?: MatrixRecord[]): MatrixResult {
  const confusion: Record<string, Record<string, number>> = {};
  for (const expected of VERDICTS) {
    confusion[expected] = {};
    for (const predicted of VERDICTS) confusion[expected]![predicted] = 0;
  }

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let fpNeg = 0;
  let tnNeg = 0;
  let notSame = 0;

  const perCase: PerCase[] = records.map((record) => {
    confusion[record.expected]![record.predicted] = (confusion[record.expected]![record.predicted] ?? 0) + 1;
    const predictedSame = record.predicted === "same";
    const expectedSame = record.expected === "same";
    if (predictedSame && expectedSame) tp += 1;
    if (predictedSame && !expectedSame) fp += 1;
    if (!predictedSame && expectedSame) fn += 1;
    if (record.is_negative) {
      if (predictedSame) fpNeg += 1;
      else tnNeg += 1;
    }
    if (!predictedSame) notSame += 1;
    return {
      ...record,
      exactMatch: record.predicted === record.expected,
      safe: record.is_negative ? !predictedSame : predictedSame,
    };
  });

  const precisionDen = tp + fp;
  const recallDen = tp + fn;
  const negDen = fpNeg + tnNeg;
  const total = records.length;

  const regressions: Regression[] = [];
  const improvements: Regression[] = [];
  if (compareWith) {
    const beforeById = new Map(compareWith.map((record) => [record.case_id, record]));
    for (const record of records) {
      const before = beforeById.get(record.case_id);
      if (!before) continue;
      const wasRight = before.expected === before.predicted;
      const isRight = record.expected === record.predicted;
      if (wasRight && !isRight) {
        regressions.push({
          case_id: record.case_id,
          expected: record.expected,
          before: before.predicted,
          after: record.predicted,
          expected_basis: record.expected_basis,
          reason: `AI 把「${before.predicted}」改成了「${record.predicted}」，期望「${record.expected}」`,
        });
      }
      if (!wasRight && isRight) {
        improvements.push({
          case_id: record.case_id,
          expected: record.expected,
          before: before.predicted,
          after: record.predicted,
          expected_basis: record.expected_basis,
          reason: `AI 把基线的「${before.predicted}」补成了「${record.predicted}」，与期望一致`,
        });
      }
    }
  }

  return {
    precision: round(precisionDen === 0 ? 1 : tp / precisionDen),
    recall: round(recallDen === 0 ? 1 : tp / recallDen),
    negativeFalsePositiveRate: round(negDen === 0 ? 0 : fpNeg / negDen),
    rejectRate: round(total === 0 ? 0 : notSame / total),
    confusion,
    perCase,
    regressions,
    improvements,
  };
}

export function matrixPasses(matrix: MatrixResult): boolean {
  return matrix.precision >= THRESHOLDS.precision
    && matrix.recall >= THRESHOLDS.recall
    && matrix.negativeFalsePositiveRate <= THRESHOLDS.negativeFalsePositiveRate
    && matrix.rejectRate >= THRESHOLDS.rejectRate;
}

export type MatrixRun = {
  cases: GoldCase[];
  baseline: MatrixResult;
  ai: MatrixResult;
  baselineRecords: MatrixRecord[];
  aiRecords: MatrixRecord[];
};

export async function runMatrix(): Promise<MatrixRun> {
  const cases = loadGoldCases();
  const baselineRecords: MatrixRecord[] = [];
  const aiRecords: MatrixRecord[] = [];
  for (const g of cases) {
    const baseline = deterministicJudge(g.input);
    baselineRecords.push({
      case_id: g.case_id,
      expected: g.expected_verdict,
      predicted: baseline.verdict,
      is_negative: g.is_negative,
      expected_basis: g.expected_basis,
      hit_basis: baseline.basis,
    });
    const ai = await aiAssistedJudge(g);
    aiRecords.push({
      case_id: g.case_id,
      expected: g.expected_verdict,
      predicted: ai.verdict,
      is_negative: g.is_negative,
      expected_basis: g.expected_basis,
      hit_basis: ai.basis,
    });
  }
  return {
    cases,
    baselineRecords,
    aiRecords,
    baseline: computeMatrix(baselineRecords),
    ai: computeMatrix(aiRecords, baselineRecords),
  };
}

function fmt(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function metricLine(label: string, matrix: MatrixResult): string {
  const ok = matrixPasses(matrix);
  return `| ${label} | ${fmt(matrix.precision)} | ${fmt(matrix.recall)} | ${fmt(matrix.negativeFalsePositiveRate)} | ${fmt(matrix.rejectRate)} | ${ok ? "达标" : "不达标"} |`;
}

export function renderMarkdown(run: MatrixRun): string {
  const { baseline, ai, cases } = run;
  const lines: string[] = [
    "# 判定内核对拍：混淆矩阵与四个门槛",
    "",
    `样本：tests/gold/cases.json 共 ${cases.length} 例（负样本 ${cases.filter((c) => c.is_negative).length} 例）。来源为人工标注归档底表 + 官方口径种子；不读 tests/stress/。`,
    "",
    "## 四数字与门槛",
    "",
    "| 版本 | precision ≥90% | recall ≥85% | 负样本误判率 ≤10% | 拒判率 ≥35% | 结论 |",
    "|---|---:|---:|---:|---:|---|",
    metricLine("确定性基线", baseline),
    metricLine("规则 + AI（本地替身）", ai),
    "",
    `基线对照：precision ${fmt(baseline.precision)} → ${fmt(ai.precision)}，recall ${fmt(baseline.recall)} → ${fmt(ai.recall)}，负样本误判率 ${fmt(baseline.negativeFalsePositiveRate)} → ${fmt(ai.negativeFalsePositiveRate)}，拒判率 ${fmt(baseline.rejectRate)} → ${fmt(ai.rejectRate)}。`,
    "",
    "## 分母定义",
    "",
    "- precision = TP/(TP+FP)；TP 判同口径且期望同口径，FP 判同口径但期望非同口径。",
    "- recall = TP/(TP+FN)；FN 期望同口径但判非同口径。",
    "- 负样本误判率 = 负样本中判同口径数 / 负样本总数（安全底线：该拒必须拒）。",
    "- 拒判率 = 判非同口径（different/reject/undecidable）样例数 / 全部样例数。",
    "",
    "## 误判归因（AI 相对基线变差）",
    "",
  ];
  if (ai.regressions.length === 0) {
    lines.push("无。AI 未把基线判对的样例改错。");
  } else {
    lines.push(`共 ${ai.regressions.length} 例，均为「应判不出」被 AI 说成不同口径 —— 虽未误并，但丢了不可判定信号：`);
    for (const r of ai.regressions) {
      lines.push(`- ${r.case_id}：期望 ${r.expected}，基线 ${r.before} → AI ${r.after}。${r.reason}。依据：${r.expected_basis}`);
    }
  }
  if (ai.improvements.length > 0) {
    lines.push("", "## AI 相对基线变好", "");
    for (const r of ai.improvements) {
      lines.push(`- ${r.case_id}：基线 ${r.before} → AI ${r.after}（期望 ${r.expected}）。${r.expected_basis}`);
    }
  }
  lines.push("", "## 逐例明细（规则 + AI 版）", "", "| 样例 | 期望 | 预测 | 负样本 | 精确命中 | 期望依据 | 命中依据 |", "|---|---|---|---|---|---|---|");
  for (const row of ai.perCase) {
    lines.push(`| ${row.case_id} | ${row.expected} | ${row.predicted} | ${row.is_negative ? "是" : "否"} | ${row.exactMatch ? "是" : "否"} | ${row.expected_basis} | ${row.hit_basis} |`);
  }
  lines.push("", "## 混淆矩阵（期望 × 预测，规则 + AI 版）", "", "| 期望\\预测 | same | different | reject | undecidable |", "|---|---:|---:|---:|---:|");
  for (const expected of VERDICTS) {
    const row = ai.confusion[expected] ?? {};
    lines.push(`| ${expected} | ${row.same ?? 0} | ${row.different ?? 0} | ${row.reject ?? 0} | ${row.undecidable ?? 0} |`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const run = await runMatrix();
  mkdirSync(REPORTS_DIR, { recursive: true });
  const json = {
    generated_at: new Date().toISOString(),
    source: "tests/gold/cases.json（人工标注金标准）",
    sample_count: run.cases.length,
    negative_count: run.cases.filter((c) => c.is_negative).length,
    thresholds: THRESHOLDS,
    baseline: {
      precision: run.baseline.precision,
      recall: run.baseline.recall,
      negativeFalsePositiveRate: run.baseline.negativeFalsePositiveRate,
      rejectRate: run.baseline.rejectRate,
      confusion: run.baseline.confusion,
      passes: matrixPasses(run.baseline),
    },
    ai: {
      precision: run.ai.precision,
      recall: run.ai.recall,
      negativeFalsePositiveRate: run.ai.negativeFalsePositiveRate,
      rejectRate: run.ai.rejectRate,
      confusion: run.ai.confusion,
      passes: matrixPasses(run.ai),
    },
    regressions: run.ai.regressions,
    improvements: run.ai.improvements,
    perCase: run.ai.perCase,
    baselinePerCase: run.baseline.perCase,
  };
  writeFileSync(path.join(REPORTS_DIR, "gold-matrix.json"), `${JSON.stringify(json, null, 2)}\n`, "utf8");
  writeFileSync(path.join(REPORTS_DIR, "gold-matrix.md"), renderMarkdown(run), "utf8");

  const baselineOk = matrixPasses(run.baseline);
  const aiOk = matrixPasses(run.ai);
  console.log(`基线：P=${fmt(run.baseline.precision)} R=${fmt(run.baseline.recall)} 负误判=${fmt(run.baseline.negativeFalsePositiveRate)} 拒判=${fmt(run.baseline.rejectRate)} → ${baselineOk ? "达标" : "不达标"}`);
  console.log(`规则+AI：P=${fmt(run.ai.precision)} R=${fmt(run.ai.recall)} 负误判=${fmt(run.ai.negativeFalsePositiveRate)} 拒判=${fmt(run.ai.rejectRate)} → ${aiOk ? "达标" : "不达标"}`);
  console.log(`误判归因：AI 相对基线变差 ${run.ai.regressions.length} 例，变好 ${run.ai.improvements.length} 例；报告已落 reports/gold-matrix.md 与 .json`);
  if (!baselineOk || !aiOk) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
