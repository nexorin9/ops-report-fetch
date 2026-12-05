/**
 * 批次状态机：planned → running → partial → done。
 *
 * 状态只能由本产品按规则推进，不允许被静默改写。本模块只做「判定 + 生成新状态」，
 * 落库由 src/batch/store.ts 负责；每次迁移都会产生一条可审计的留痕事件。
 */

import { OpsError } from "../core/errors.ts";
import type { BatchState } from "../core/types.ts";

/** 合法迁移表。done 是终态。 */
export const TRANSITIONS: Record<BatchState, BatchState[]> = {
  planned: ["running"],
  running: ["partial", "done"],
  partial: ["running", "done"],
  done: [],
};

/** 续跑点中某个 report 的未完成格子范围。 */
export type ResumeCellRange = {
  report: string;
  dept_codes?: string[];
  metrics?: string[];
  from_seq?: number;
  to_seq?: number;
};

/**
 * 续跑点：下次要从哪里接上。
 * reports = 未完成的 report；cells = 每个未完成 report 的格子范围。
 */
export type ResumePoint = {
  reports: string[];
  cells: ResumeCellRange[];
  note?: string;
};

/** 迁移时的前置条件。 */
export type TransitionOptions = {
  /** 进入 partial 必填：未完成的 report 与格子范围。 */
  resume_from?: ResumePoint;
  /** 进入 done 必填且必须为 true：齐备度与勾稽均已通过。 */
  checksPassed?: boolean;
};

/** 一次状态迁移的留痕事件。 */
export type TransitionEvent = {
  from: BatchState;
  to: BatchState;
  /** ISO8601 时间戳 */
  at: string;
  /** 操作者（人或子系统标识） */
  who: string;
  /** 一句可读原因 */
  reason: string;
  /** 进入 partial 时同时记下续跑点 */
  resume_from?: ResumePoint;
};

/** 批次状态记录；history 按发生顺序保留全部迁移。 */
export type BatchRecord = {
  batch: string;
  period: string;
  state: BatchState;
  start_at?: string;
  end_at?: string;
  glossary_version?: number;
  degraded?: boolean;
  resume_from?: ResumePoint;
  history: TransitionEvent[];
};

/** 生成新状态所需的元信息。 */
export type TransitionMeta = TransitionOptions & {
  batch: string;
  period: string;
  who: string;
  reason: string;
  at?: string;
  glossary_version?: number;
  degraded?: boolean;
};

/** 非法迁移统一报错，消息里打印当前态与目标态。 */
function invalid(from: BatchState, to: BatchState, reason: string): OpsError {
  return new OpsError("ERR_INVALID_TRANSITION", `非法状态迁移：当前态=${from}，目标态=${to}；${reason}`, {
    from,
    to,
    allowed: TRANSITIONS[from],
  });
}

/**
 * 校验一次迁移是否合法。不合法一律抛 ERR_INVALID_TRANSITION。
 * - 迁移关系必须在 TRANSITIONS 里；
 * - 进入 partial 必须携带 resume_from（未完成 report 与格子范围）；
 * - 进入 done 必须 checksPassed === true（齐备度 + 勾稽均通过）。
 */
export function assertTransition(
  from: BatchState,
  to: BatchState,
  opts: TransitionOptions = {},
): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw invalid(from, to, "该迁移不在合法迁移表中");
  }
  if (to === "partial") {
    const point = opts.resume_from;
    if (!point || !Array.isArray(point.reports) || point.reports.length === 0) {
      throw invalid(from, to, "进入 partial 必须携带续跑点 resume_from（未完成的 report 与格子范围）");
    }
  }
  if (to === "done" && opts.checksPassed !== true) {
    throw invalid(from, to, "进入 done 必须先通过齐备度与勾稽检查（checksPassed=true）");
  }
}

/**
 * 应用一次迁移，返回新的 BatchRecord（不改动入参），并追加一条留痕事件。
 * state 既可是完整记录，也可是裸状态字符串（此时 batch/period 取自 meta）。
 */
export function applyTransition(
  state: BatchRecord | BatchState,
  to: BatchState,
  meta: TransitionMeta,
): BatchRecord {
  const current: BatchRecord =
    typeof state === "string"
      ? { batch: meta.batch, period: meta.period, state, history: [] }
      : state;

  assertTransition(current.state, to, meta);

  const at = meta.at ?? new Date().toISOString();
  const event: TransitionEvent = {
    from: current.state,
    to,
    at,
    who: meta.who,
    reason: meta.reason,
  };
  if (to === "partial") {
    event.resume_from = structuredClone(meta.resume_from);
  }

  return {
    ...current,
    state: to,
    start_at: current.start_at ?? (to === "running" ? at : undefined),
    end_at: to === "done" ? at : current.end_at,
    resume_from:
      to === "partial" ? structuredClone(meta.resume_from) : to === "done" ? undefined : current.resume_from,
    glossary_version: meta.glossary_version ?? current.glossary_version,
    degraded: meta.degraded ?? current.degraded,
    history: [...current.history, event],
  };
}
