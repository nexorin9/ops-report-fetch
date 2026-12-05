/**
 * 幂等键与同键重投：台账登记的唯一真实写路径前的安全闸门。
 *
 * 键 = sha256(批次号 + 口径清单版本 + 期间) 的规范拼接；
 * 口径版本 +1 即换键 —— 口径变了就是新的一笔，绝不覆盖旧登记。
 */

import { createHash } from "node:crypto";

import { OpsError } from "../core/errors.ts";
import type { BatchStore } from "./store.ts";

/**
 * 计算幂等键。
 *
 * 组成成分（规范拼接顺序固定，便于事后解释）：
 *   1. batch            批次号，如 2026-10
 *   2. glossaryVersion  口径清单版本，如 1
 *   3. period           期间，如 2026-10
 * 以竖线 "|" 连接后取 sha256 十六进制摘要。任一分量变化都产生不同的键。
 */
export function idempotencyKey(batch: string, period: string, glossaryVersion: number): string {
  if (typeof batch !== "string" || batch.trim() === "") {
    throw new OpsError("ERR_PLAN_INVALID", "幂等键缺少批次号", { field: "batch" });
  }
  if (typeof period !== "string" || period.trim() === "") {
    throw new OpsError("ERR_PLAN_INVALID", "幂等键缺少期间", { field: "period" });
  }
  if (!Number.isInteger(glossaryVersion) || glossaryVersion < 0) {
    throw new OpsError("ERR_PLAN_INVALID", "幂等键的口径版本必须是非负整数", {
      field: "glossaryVersion",
      value: glossaryVersion,
    });
  }
  const canonical = `${batch}|${glossaryVersion}|${period}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type RegisterOnceInput = {
  batch: string;
  period: string;
  glossaryVersion: number;
  receiptNo: string;
  rows: number;
  at?: string;
};

export type RegisterResult = {
  receipt_no: string;
  created: boolean;
};

/**
 * 同键重投：命中已有键直接返回原 receipt_no，不产生第二份登记。
 * 唯一约束挡住并发重复写入；store 的进程内 FIFO 写队列保证同时只有一个真实写入。
 */
export async function registerOnce(store: BatchStore, input: RegisterOnceInput): Promise<RegisterResult> {
  const key = idempotencyKey(input.batch, input.period, input.glossaryVersion);

  const existing = store.getLedgerByKey(key);
  if (existing) {
    return { receipt_no: existing.receipt_no, created: false };
  }

  try {
    await store.addLedger({
      batch: input.batch,
      key,
      receipt_no: input.receiptNo,
      at: input.at ?? new Date().toISOString(),
      rows: input.rows,
      state: "registered",
    });
    return { receipt_no: input.receiptNo, created: true };
  } catch (error) {
    // 唯一约束冲突：另一个并发请求刚写入，回读拿它的回执。
    const winner = store.getLedgerByKey(key);
    if (winner) {
      return { receipt_no: winner.receipt_no, created: false };
    }
    throw error;
  }
}
