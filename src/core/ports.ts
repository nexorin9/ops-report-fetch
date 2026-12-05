/**
 * 跨模块接口（ports）：避免模块之间形成具体实现耦合。
 *
 * 业务层（ai-judge / pending / ledger）只依赖这里的接口，不依赖具体实现；
 * 测试可注入本地替身。这样 ModelGateway、manifest、idempotency 的实现可独立替换。
 */

import type { JudgeVerdict } from "../gateway/model-gateway.ts";

/** 语义判定的输入：两侧列名 + 取值样例 + 系统名，绝不含患者可识别明细。 */
export type JudgeInput = {
  left: string;
  right: string;
  leftSamples: string[];
  rightSamples: string[];
  system: string;
};

/** 一次模型调用的审计元数据。 */
export type ModelAudit = {
  request_id: string;
  model: string;
  elapsed_ms: number;
  token_usage: number;
  usage_missing: boolean;
  degraded: boolean;
  input_hash: string;
  output_hash: string;
  verdict: JudgeVerdict;
};

/** ModelGateway 的业务接口。实现见 src/gateway/model-gateway.ts。 */
export interface ModelGatewayPort {
  judge(input: JudgeInput): Promise<{ verdict: JudgeVerdict; audit: ModelAudit }>;
}

/** 口径清单别名表的读写端口（供确认写回使用）。 */
export interface AliasStorePort {
  readAliases(): Promise<string[]>;
  appendAlias(alias: string): Promise<{ version: number }>;
}

/** 幂等键提供端口（供台账写回使用）。 */
export interface IdempotencyPort {
  keyFor(batch: string, period: string, glossaryVersion: number): string;
}
