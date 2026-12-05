/**
 * 批次计划：运营部经办每月把本期要跑的口径投进 inbox/<期间>/plan.json，
 * 本产品照计划跑取数矩阵。计划里写明「哪个系统、哪张报表、用哪种取数形态、什么筛选条件」。
 *
 * 计划是本产品与「月度跑一次就退出的脚本」的分界：计划、口径清单、批次状态、台账登记
 * 状态都跨期留存，下个月同一口径直接沿用上一版取数脚本。
 */

import { readFile } from "node:fs/promises";
import path from "node:path";

import { OpsError } from "./errors.ts";
import type { AdapterName, BatchPlan, BatchPlanItem } from "./types.ts";

const ADAPTERS: AdapterName[] = ["http-report", "sql-view", "xlsx-drop", "cdp-snapshot"];

const ITEM_FIELDS: Array<keyof BatchPlanItem> = [
  "system_id",
  "report_id",
  "report_name",
  "source_system",
  "adapter",
  "script_id",
  "script_version",
  "filter",
  "filter_desc",
];

/** 批次计划默认位置：inbox/<批次>/plan.json。 */
export function defaultPlanPath(root: string, batch: string): string {
  return path.join(root, "inbox", batch, "plan.json");
}

/** 读并校验批次计划。字段缺失、类型不符、adapter 未知一律给稳定错误码。 */
export async function loadBatchPlan(planPath: string): Promise<BatchPlan> {
  let raw: string;
  try {
    raw = await readFile(planPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new OpsError("ERR_PLAN_INVALID", `找不到批次计划：${planPath}`, { plan: planPath });
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new OpsError("ERR_PLAN_INVALID", `批次计划不是合法 JSON：${planPath}`, {
      plan: planPath,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new OpsError("ERR_PLAN_INVALID", "批次计划必须是一个 JSON 对象", { plan: planPath });
  }
  const plan = parsed as Partial<BatchPlan>;
  if (typeof plan.batch !== "string" || typeof plan.period !== "string") {
    throw new OpsError("ERR_PLAN_INVALID", "批次计划缺少 batch / period", { plan: planPath });
  }
  if (!Array.isArray(plan.items) || plan.items.length === 0) {
    throw new OpsError("ERR_PLAN_INVALID", "批次计划的 items 为空", { plan: planPath });
  }

  plan.items.forEach((item, index) => {
    const record = item as Record<string, unknown>;
    for (const field of ITEM_FIELDS) {
      if (record[field] === undefined || record[field] === null || record[field] === "") {
        throw new OpsError(
          "ERR_PLAN_ITEM_MISSING_FIELD",
          `批次计划第 ${index + 1} 项缺字段：${field}`,
          { plan: planPath, index: index + 1, field },
        );
      }
    }
    if (!ADAPTERS.includes(record.adapter as AdapterName)) {
      throw new OpsError(
        "ERR_PLAN_ITEM_MISSING_FIELD",
        `批次计划第 ${index + 1} 项的 adapter 不认识：${String(record.adapter)}`,
        { plan: planPath, index: index + 1, field: "adapter" },
      );
    }
  });

  return plan as BatchPlan;
}

/** 按系统 id 过滤计划项；不传 --only 时返回全部。 */
export function filterPlanItems(plan: BatchPlan, only?: string[]): BatchPlanItem[] {
  if (!only || only.length === 0) return plan.items;
  const wanted = new Set(only);
  return plan.items.filter((item) => wanted.has(item.system_id));
}
