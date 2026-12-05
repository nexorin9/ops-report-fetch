/**
 * AI 语义判定接入（任务 20）：判定内核在规则不出确定结论时的唯一模型调用点。
 *
 * 纪律（写在这里，是为了让读代码的人不用翻 spec 就能复核）：
 *   1. 只在规则判「undecidable」时调用；same / different 是规则直判，绝不走模型。
 *      调用方负责保证这一点，本函数再加一道入参检查（两侧列名非空）。
 *   2. 送进模型的输入**只有**两个列名 + 各 3 个取值样例 + 系统名，不含患者可识别明细。
 *   3. 模型输出只接受 {same, reason, confidence} 三个字段，严格校验；缺字段、
 *      多字段、类型不符一律 ERR_MODEL_SCHEMA，不做宽松解析。
 *   4. 模型输出**一律 need_human=true**，只进待确认队列；本函数不改口径、不写台账、
 *      不推进批次状态。
 *   5. 模型不可达 / 超时 / schema 不过 / 低置信度 → 降级：解释草稿留空，
 *      绝不给「same」硬判定（降级结果的 same 恒为 false、confidence 恒为 0）。
 *   6. 若调用方传入 readState，则在调用前后各读一次批次状态与台账登记状态，
 *      发生变化即视为模型越权，按 ERR_INVALID_TRANSITION 降级。
 *
 * 为避免与 src/gateway/model-gateway.ts 形成循环依赖，这里的 JudgeVerdict 用结构类型，
 * 网关通过 ports.ts 的 ModelGatewayPort 注入。
 */

import { OpsError, errorCode, type ErrCode } from "../core/errors.ts";
import type { ModelAudit, ModelGatewayPort } from "../core/ports.ts";

/** 结构化判定。与网关导出的同名类型结构一致，靠结构类型兼容，不 import 具体实现。 */
export type JudgeVerdict = {
  same: boolean;
  reason: string;
  confidence: number;
};

export type AiJudgeInput = {
  left: string;
  right: string;
  leftSamples: string[];
  rightSamples: string[];
  system: string;
};

/** 调用前后要断言「未被模型推进」的两个状态。 */
export type StateSnapshot = {
  batchState: string;
  ledgerReceipt: string;
};

export type AiJudgeOptions = {
  /** 置信度阈值，低于此值转待确认（并降级），默认 0.7 */
  threshold?: number;
  /** 可选：调用前后读批次/台账状态，用于断言模型没有越权推进 */
  readState?: () => StateSnapshot | Promise<StateSnapshot>;
};

export type AiJudgeResult = {
  /** 恒为 true：模型只出候选，必须人工确认 */
  need_human: true;
  verdict: JudgeVerdict;
  /** true 表示本次模型输出不可直接采信（低置信度或失败降级） */
  degraded: boolean;
  /** 人话解释草稿；降级时留空，绝不自动产出 */
  explanationDraft: string;
  /** 降级时携带的稳定错误码，供调用方按 code 分支 */
  degradeCode?: ErrCode | "ERR_UNKNOWN";
  /** 网关返回的审计元数据（请求号 / 模型名 / 耗时 / token 用量 / 哈希） */
  audit?: ModelAudit;
};

const DEFAULT_THRESHOLD = 0.7;
const MAX_SAMPLES = 3;
const ALLOWED_KEYS = ["same", "reason", "confidence"] as const;

/**
 * 严格解析模型输出。缺字段 / 多字段 / 类型不符 / 分数越界都抛 ERR_MODEL_SCHEMA。
 * 单独导出，便于边界用例直接断言错误码。
 */
export function parseJudgeVerdict(raw: unknown): JudgeVerdict {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OpsError("ERR_MODEL_SCHEMA", "模型输出不是对象，无法解析为结构化判定");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.includes(key as (typeof ALLOWED_KEYS)[number])) {
      throw new OpsError("ERR_MODEL_SCHEMA", `模型输出含多余字段「${key}」，按约定不宽松解析`, { key });
    }
  }
  if (typeof obj.same !== "boolean") {
    throw new OpsError("ERR_MODEL_SCHEMA", "模型输出字段 same 缺失或不是布尔值", { field: "same" });
  }
  if (typeof obj.reason !== "string") {
    throw new OpsError("ERR_MODEL_SCHEMA", "模型输出字段 reason 缺失或不是字符串", { field: "reason" });
  }
  if (typeof obj.confidence !== "number" || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    throw new OpsError("ERR_MODEL_SCHEMA", "模型输出字段 confidence 必须是 0–1 之间的数值", {
      field: "confidence",
    });
  }
  return { same: obj.same, reason: obj.reason, confidence: obj.confidence };
}

/** 状态断言：模型调用前后批次状态与台账登记状态必须逐字段相等。 */
function assertStateUnchanged(before: StateSnapshot, after: StateSnapshot): void {
  if (before.batchState !== after.batchState || before.ledgerReceipt !== after.ledgerReceipt) {
    throw new OpsError("ERR_INVALID_TRANSITION", "模型调用前后批次状态或台账登记状态发生变化，按约定拒绝推进", {
      beforeBatch: before.batchState,
      afterBatch: after.batchState,
      beforeReceipt: before.ledgerReceipt,
      afterReceipt: after.ledgerReceipt,
    });
  }
}

/** 降级结果：same 恒 false、置信度 0、解释草稿留空，绝不产生同口径硬判定。 */
function degradedResult(code: ErrCode | "ERR_UNKNOWN"): AiJudgeResult {
  return {
    need_human: true,
    verdict: { same: false, reason: "", confidence: 0 },
    degraded: true,
    explanationDraft: "",
    degradeCode: code,
  };
}

/**
 * 调用模型做语义判定。仅在规则 undecidable 时由调用方触发。
 *
 * 返回 null 只发生在「纪律不允许调用」的场景（如列名缺失）；
 * 其余场景均返回 AiJudgeResult，失败时以 degraded 标记 + 稳定错误码表达。
 */
export async function aiJudge(
  input: AiJudgeInput,
  gateway: ModelGatewayPort,
  options: AiJudgeOptions = {},
): Promise<AiJudgeResult | null> {
  // 纪律检查：两侧列名必须非空，否则不调用模型。
  if (!input.left || !input.right) return null;

  // 输入只带列名 + 各 3 个取值样例 + 系统名，不带任何患者明细。
  const judgeInput = {
    left: input.left,
    right: input.right,
    leftSamples: input.leftSamples.slice(0, MAX_SAMPLES),
    rightSamples: input.rightSamples.slice(0, MAX_SAMPLES),
    system: input.system,
  };

  const before = options.readState ? await options.readState() : undefined;
  try {
    const { verdict: rawVerdict, audit } = await gateway.judge(judgeInput);
    const verdict = parseJudgeVerdict(rawVerdict);

    const after = options.readState ? await options.readState() : undefined;
    if (before && after) assertStateUnchanged(before, after);

    const threshold = options.threshold ?? DEFAULT_THRESHOLD;
    const degraded = verdict.confidence < threshold;
    return {
      need_human: true,
      verdict,
      degraded,
      explanationDraft: degraded ? "" : verdict.reason,
      ...(audit ? { audit } : {}),
    };
  } catch (error) {
    // ERR_MODEL_TIMEOUT / ERR_MODEL_UNREACHABLE / ERR_MODEL_PARSE / ERR_MODEL_SCHEMA /
    // ERR_INVALID_TRANSITION 等一律走同一条降级出口：不硬判、不写解释。
    return degradedResult(errorCode(error));
  }
}
