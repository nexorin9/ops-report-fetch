/**
 * 口径归并前置：列名候选对生成（确定性基线）。
 *
 * 三级命中，分数由强到弱：
 *   别名精确 / 归一相同 → 1.00；归一包含 → ≤ 0.85；编辑距离 → 1 - d/maxLen 且 ≥ 0.85 才出候选。
 *
 * 关键闸门：两侧 modifier 不一致时**不产生归并候选**。
 * 「科室收入」与「科室业务收入(含药品)」只差修饰语但口径范围不同，
 * 这类坑由 decide.ts 判 different，本模块绝不把它们塞进 same 候选。
 */

import { BASELINE_ENTRIES } from "./aliases.ts";
import { editDistance, normalizeForCompare, parseHeader, toHalfWidth, type ParsedHeader } from "./normalize.ts";

/** 候选对：左右两侧原始列名 + 分数 + 命中路径 + 中文理由。 */
export type Candidate = {
  left: string;
  right: string;
  score: number;
  matched_by: "alias_exact" | "normalize_contains" | "edit_distance";
  reason: string;
};

/** 归一包含 tier 的分数上限。 */
const CONTAINS_CAP = 0.85;

/** 编辑距离 tier 的入选下限：低于它字面差异过大，不出候选。 */
const EDIT_DISTANCE_FLOOR = 0.85;

/** 折叠表头为可比较的主干串。 */
function stemOf(raw: string): string {
  return toHalfWidth(String(raw ?? "")).replace(/\s+/g, "");
}

/** 把一份表头归一为「主干|修饰语」比较串（幂等）。 */
export function normalizedHeader(raw: string): string {
  return normalizeForCompare(parseHeader(raw));
}

/** 建别名规范映射：基线 metric/canonical + 调用方补充的等价组。 */
function buildAliasCanon(aliases: string[]): Map<string, string> {
  const canon = new Map<string, string>();
  for (const entry of BASELINE_ENTRIES) {
    const target = stemOf(entry.canonical);
    canon.set(stemOf(entry.metric), target);
    canon.set(target, target);
  }
  // aliases 里用「甲|乙」表示等价组；单个名字只登记自身。
  for (const alias of aliases) {
    const parts = alias.split(/[|＝=]/).map(stemOf).filter((part) => part !== "");
    const target = parts[0] ?? stemOf(alias);
    for (const part of parts) canon.set(part, target);
  }
  return canon;
}

/** 修饰语是否兼容：任一侧带修饰语且两侧修饰语集合不同 → 不兼容。 */
function modifiersCompatible(left: ParsedHeader, right: ParsedHeader): boolean {
  const l = [...left.modifiers].sort().join(",");
  const r = [...right.modifiers].sort().join(",");
  return l === r;
}

/** 修饰语差异的人读片段，用于 reason。 */
function modifierText(header: ParsedHeader): string {
  return header.modifiers.length === 0 ? "无修饰语" : `修饰语「${header.modifiers.join("、")}」`;
}

/** 生成一对列名的归并候选（最多一条 alias_exact / 一条 contains / 一条 edit_distance）。 */
export function generateCandidates(left: string, right: string, aliases: string[] = []): Candidate[] {
  const out: Candidate[] = [];
  const L = parseHeader(left);
  const R = parseHeader(right);
  const lStem = stemOf(L.stem);
  const rStem = stemOf(R.stem);

  if (lStem === "" || rStem === "") return out;
  // 闸门：口径修饰语不同就不是同一候选，交给判定内核判 different。
  if (!modifiersCompatible(L, R)) return out;

  const canon = buildAliasCanon(aliases);
  const lCanon = canon.get(lStem) ?? lStem;
  const rCanon = canon.get(rStem) ?? rStem;

  // 一级：别名表精确命中（含归一后完全相同）。
  if (lCanon === rCanon) {
    out.push({
      left: String(left ?? ""),
      right: String(right ?? ""),
      score: 1,
      matched_by: "alias_exact",
      reason: lStem === rStem
        ? `归一后「${lStem}」完全相同，且${modifierText(L)}一致，命中同一口径`
        : `别名表精确命中：「${L.stem}」与「${R.stem}」归一后同指「${lCanon}」，且${modifierText(L)}一致`,
    });
    return out;
  }

  // 二级：归一后主干包含。
  const shorter = lStem.length <= rStem.length ? lStem : rStem;
  const longer = lStem.length <= rStem.length ? rStem : lStem;
  const at = longer.indexOf(shorter);
  if (at >= 0) {
    const rest = `${longer.slice(0, at)}${longer.slice(at + shorter.length)}`;
    out.push({
      left: String(left ?? ""),
      right: String(right ?? ""),
      score: CONTAINS_CAP,
      matched_by: "normalize_contains",
      reason: `归一后「${shorter}」包含于「${longer}」，仅差口径修饰语「${rest}」，列为候选待人工确认`,
    });
    return out;
  }

  // 三级：编辑距离。1 - d/maxLen，且必须达到 0.85 下限才出候选。
  const maxLen = Math.max(lStem.length, rStem.length);
  const distance = editDistance(lStem, rStem);
  const score = 1 - distance / maxLen;
  if (score >= EDIT_DISTANCE_FLOOR) {
    out.push({
      left: String(left ?? ""),
      right: String(right ?? ""),
      score,
      matched_by: "edit_distance",
      reason: `归一后「${lStem}」与「${rStem}」编辑距离 ${distance}/${maxLen}（折算 ${score.toFixed(3)} ≥ ${EDIT_DISTANCE_FLOOR}），字面相近，列为候选待人工确认`,
    });
  }
  return out;
}

/** 稳定比较：先按分数降序，再按左列名、右列名升序（码点序，避免 ICU 差异）。 */
function stableCompare(a: Candidate, b: Candidate): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.left !== b.left) return a.left < b.left ? -1 : 1;
  if (a.right !== b.right) return a.right < b.right ? -1 : 1;
  if (a.matched_by !== b.matched_by) return a.matched_by < b.matched_by ? -1 : 1;
  return 0;
}

/**
 * 候选排序与截断：按分数降序、同分按列名稳定排序；
 * 以 left 为锚点列，每列最多保留 max 个候选，避免候选爆炸。
 */
export function rankCandidates(list: Candidate[], max = 3): Candidate[] {
  const sorted = [...list].sort(stableCompare);
  const used = new Map<string, number>();
  const kept: Candidate[] = [];
  for (const candidate of sorted) {
    const count = used.get(candidate.left) ?? 0;
    if (count >= max) continue;
    used.set(candidate.left, count + 1);
    kept.push(candidate);
  }
  return kept;
}
