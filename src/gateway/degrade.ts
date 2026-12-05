/**
 * 降级路径与审计留痕。
 *
 * 模型不可达时，主路径照常出规则候选对：解释草稿留空（不编造），批次标 partial
 * 且带 degraded；台账登记绝不自动推进，须人工确认后手动登记。每次调用的元数据
 * 逐条写进取数留痕，缺 usage 或 usage 畸形都不猜数。
 */

import type { ModelAudit } from "../core/ports.ts";
import type { JudgeVerdict } from "./model-gateway.ts";

/** 取数留痕中的一行模型审计元数据（不含患者明细）。 */
export type TraceRow = {
  request_id: string;
  model: string;
  elapsed_ms: number;
  token_usage: number;
  usage_missing: boolean;
  degraded: boolean;
  input_hash: string;
  output_hash: string;
  verdict: JudgeVerdict | null;
  same: boolean | null;
  confidence: number | null;
  reason: string;
};

/** 降级结果：只出规则候选，批次 partial，台账不自动推进（由调用方保证不登记）。 */
export type DegradeOutcome = {
  degraded: true;
  explanationDraft: "";
  batchState: "partial";
};

/**
 * 模型失败（或降级判定结果）时给出降级处置。
 * 入参只用于调用方表达「发生了什么」，本函数不从中派生任何解释草稿。
 */
export function degradeOnModelFailure(_cause: unknown): DegradeOutcome {
  return { degraded: true, explanationDraft: "", batchState: "partial" };
}

/** 合法的有限非负数值，否则 null（畸形 usage 不猜）。 */
function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 判定结果的防御式归一：缺字段或类型错就记为 null，不伪造判定。 */
function normalizeVerdict(value: unknown): JudgeVerdict | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as Partial<JudgeVerdict>;
  if (typeof candidate.same !== "boolean" || typeof candidate.reason !== "string") return null;
  const confidence = nonNegativeFinite(candidate.confidence);
  if (confidence === null || confidence > 1) return null;
  return { same: candidate.same, reason: candidate.reason, confidence };
}

/** 取字符串字段，畸形时留空而不是塞 undefined。 */
function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 把一次模型调用的审计元数据追加到取数留痕（返回新数组，不改入参）。
 * 兼容 usage 缺失 / 畸形：token_usage 记 0 并标 usage_missing=true。
 */
export function withAudit(audit: ModelAudit, traceRows: readonly TraceRow[]): TraceRow[] {
  const source = (audit ?? {}) as Partial<ModelAudit>;
  const token = nonNegativeFinite(source.token_usage);
  const verdict = normalizeVerdict(source.verdict);
  const row: TraceRow = {
    request_id: stringField(source.request_id),
    model: stringField(source.model),
    elapsed_ms: nonNegativeFinite(source.elapsed_ms) ?? 0,
    token_usage: token ?? 0,
    usage_missing: source.usage_missing === true || token === null,
    degraded: source.degraded === true,
    input_hash: stringField(source.input_hash),
    output_hash: stringField(source.output_hash),
    verdict,
    same: verdict?.same ?? null,
    confidence: verdict?.confidence ?? null,
    reason: verdict?.reason ?? "",
  };
  return [...traceRows, row];
}
