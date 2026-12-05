/**
 * 判定内核：输出四值**互斥**结论。
 *
 *   same        同口径   —— 归一后与口径基线一致，可采信
 *   different   不同口径 —— 同名但口径修饰语冲突，**绝不归并**
 *   reject      应拒     —— 关键字段缺失 / 金额不可解析 / 空值
 *   undecidable 不可判定 —— 字面差异大且无规则依据，不猜
 *
 * 本轮（竖切）只实现确定性规则路径，**完全不依赖模型**：模型不可达时主路径照常出判定。
 * AI 语义判定接入点在任务 20 落地，且只对 undecidable 生效，只出候选、不推进状态。
 *
 * 改写自源产品 `src/element-resolver.test.mjs` 的歧义拒绝行为：
 * 命中多个不挑一个（这里表现为「同名不同义 → different，不归并」），
 * 零命中不静默取空（这里表现为「undecidable，带出候选与理由」）。
 */

import type { VerdictResult } from "../core/types.ts";
import { BASELINE_ENTRIES, findBaseline, type BaselineEntry } from "./aliases.ts";
import { editDistance, parseHeader, type ParsedHeader } from "./normalize.ts";

/** 近似匹配的编辑距离上限：超过就不算「同名」。 */
const NEAR_DISTANCE = 2;

/**
 * 口径级判定：给一个列头，判它与口径基线的关系。
 * 不涉及金额与科室，纯粹是「这个指标口径认不认得」。
 */
export function judgeHeader(
  header: ParsedHeader,
  entries: BaselineEntry[] = BASELINE_ENTRIES,
): VerdictResult {
  const exact = findBaseline(header.stem, entries);
  if (exact) {
    if (header.modifiers.length === 0) {
      return {
        verdict: "same",
        basis: `原始列名「${header.raw}」归一后与口径基线「${exact.canonical}」一致（${exact.id}；依据：${exact.basis}）`,
        matched_by: "alias_exact",
        score: 1,
        need_human: false,
      };
    }
    const conflict = header.modifiers.join("、");
    return {
      verdict: "different",
      basis: `原始列名「${header.raw}」与口径基线「${exact.canonical}」同名但口径修饰语冲突（${conflict}），按规则不归并`,
      matched_by: "modifier_conflict",
      score: 1,
      need_human: true,
    };
  }

  // 同名不同义：主干与某条基线近似（编辑距离 ≤ 2），但本列多了修饰语。
  // 这是「科室收入」与「科室业务收入(含药品)」这类坑，必须判 different 而不是 same。
  const near = entries
    .map((entry) => ({ entry, distance: editDistance(header.stem, entry.metric) }))
    .filter((candidate) => candidate.distance > 0 && candidate.distance <= NEAR_DISTANCE)
    .sort((a, b) => a.distance - b.distance)[0];
  if (near && header.modifiers.length > 0) {
    return {
      verdict: "different",
      basis: `原始列名「${header.raw}」与口径基线「${near.entry.canonical}」仅差修饰语（${header.modifiers.join("、")}）但口径范围不同，按规则不归并（${near.entry.id}）`,
      matched_by: "modifier_conflict",
      score: 1,
      need_human: true,
    };
  }

  return {
    verdict: "undecidable",
    basis: `原始列名「${header.raw}」归一后为「${header.stem}」，未命中口径基线，字面差异大且无规则依据，待人工确认`,
    matched_by: "rule_miss",
    score: 0,
    need_human: true,
  };
}

/** 取数阶段被拒的格子 → 统一的 reject 判定。 */
export function rejectCell(code: string, reason: string, needHuman = false): VerdictResult {
  return {
    verdict: "reject",
    basis: reason,
    matched_by: code,
    score: 0,
    need_human: needHuman,
  };
}

/** 便捷入口：直接给原始列头字符串判定。 */
export function judgeHeaderText(raw: string, entries: BaselineEntry[] = BASELINE_ENTRIES): VerdictResult {
  return judgeHeader(parseHeader(raw), entries);
}
