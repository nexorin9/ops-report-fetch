/**
 * 续跑点与中断恢复：不重跑已成功格。
 *
 * 已成功格凭格级哈希比对跳过；哈希不一致说明内容变了，必须重取。
 * 只有批次 done 才允许发布到 out/ —— 中断时 tmp 目录被清掉，不留半份产物。
 * 续跑不改变批次 / 期间 / 口径版本，因此幂等键与首次跑批完全一致。
 */

import { idempotencyKey } from "./idempotency.ts";
import type { ResumeCellRange, ResumePoint } from "./state-machine.ts";
import type { BatchRecord } from "./state-machine.ts";
import type { BatchStore } from "./store.ts";

/** 参与续跑比对的最小格子标识。 */
export type ResumeRow = {
  report: string;
  dept_code: string;
  metric: string;
};

export type ResumeOptions = {
  period?: string;
  glossaryVersion?: number;
};

export type ResumePlan = {
  /** 本次仍需执行的范围（未完成 report 与格子范围） */
  resume_from: ResumePoint;
  /** 哈希一致、无需重取的格数 */
  skipCount: number;
  /** 本次实跑格数 */
  runCount: number;
  skipKeys: string[];
  runKeys: string[];
  /** 续跑时口径版本是否已变（变了则全部重取） */
  glossaryChanged: boolean;
  /** 本次续跑沿用的幂等键（口径版本给出时计算） */
  idemKey?: string;
};

/** 格子稳定标识：report + 科室编码 + 指标。 */
export function cellKey(row: ResumeRow): string {
  return `${row.report}|${row.dept_code}|${row.metric}`;
}

/** 该格是否落在续跑点声明的未完成范围内。 */
function inScope(point: ResumePoint | undefined, row: ResumeRow): boolean {
  if (!point || !point.reports.includes(row.report)) return false;
  const ranges = point.cells.filter((cell) => cell.report === row.report);
  if (ranges.length === 0) return true;
  return ranges.some(
    (cell) =>
      (!cell.dept_codes || cell.dept_codes.includes(row.dept_code)) &&
      (!cell.metrics || cell.metrics.includes(row.metric)),
  );
}

/**
 * 规划续跑：读续跑点与格级进度，按哈希决定跳过 / 重取，生成新的续跑范围。
 * 续跑点缺失时退化为「按格级进度重建」，不因此丢掉已成功格。
 */
export function planResume(
  store: BatchStore,
  batch: string,
  currentRows: ResumeRow[],
  hashes: Record<string, string>,
  opts: ResumeOptions = {},
): ResumePlan {
  const record: BatchRecord | undefined = store.getBatch(batch);
  const saved = store.loadResume(batch);
  const successHashes = new Map<string, string>();
  for (const cell of store.getCellProgress(batch)) {
    if (cell.state === "success" && cell.hash) {
      successHashes.set(cellKey(cell), cell.hash);
    }
  }

  const glossaryChanged =
    opts.glossaryVersion !== undefined &&
    record?.glossary_version !== undefined &&
    opts.glossaryVersion !== record.glossary_version;

  const skipKeys: string[] = [];
  const runKeys: string[] = [];
  const runRows: ResumeRow[] = [];

  for (const row of currentRows) {
    const key = cellKey(row);
    const prior = successHashes.get(key);
    const current = hashes[key];
    const hashMatches = prior !== undefined && current !== undefined && prior === current;

    // 口径变了：旧哈希不可比，全部重取；否则已成功且哈希一致才跳过。
    // 落在续跑点范围内的格子属于上次未完成部分，必须实跑。
    const skip = !glossaryChanged && hashMatches && !inScope(saved, row);
    if (skip) {
      skipKeys.push(key);
    } else {
      runKeys.push(key);
      runRows.push(row);
    }
  }

  const reports = [...new Set(runRows.map((row) => row.report))];
  const cells: ResumeCellRange[] = reports.map((report) => ({
    report,
    dept_codes: [...new Set(runRows.filter((row) => row.report === report).map((row) => row.dept_code))],
    metrics: [...new Set(runRows.filter((row) => row.report === report).map((row) => row.metric))],
  }));
  const point: ResumePoint = {
    reports,
    cells,
  };
  if (!saved && record !== undefined) {
    point.note = "续跑点缺失，已按格级进度重建";
  }
  if (glossaryChanged) {
    point.note = "口径版本已变更，本次全部重取";
  }

  const period = opts.period ?? record?.period ?? batch;
  const idemKey =
    opts.glossaryVersion === undefined
      ? undefined
      : idempotencyKey(batch, period, opts.glossaryVersion);

  return {
    resume_from: point,
    skipCount: skipKeys.length,
    runCount: runKeys.length,
    skipKeys,
    runKeys,
    glossaryChanged,
    idemKey,
  };
}

/** 全部格成功后直接收尾：清掉续跑点，允许进入 done 并发布。 */
export async function finishResume(
  store: BatchStore,
  batch: string,
): Promise<{ done: boolean; total: number; succeeded: boolean }> {
  const cells = store.getCellProgress(batch);
  const succeededCount = cells.filter((cell) => cell.state === "success").length;
  const allOk = cells.length > 0 && succeededCount === cells.length;
  if (allOk) await store.clearResume(batch);
  return { done: allOk, total: cells.length, succeeded: allOk };
}

/** 发布闸门：只有 done 批次才允许落 out/。 */
export function isPublishable(record: BatchRecord | undefined): boolean {
  return record?.state === "done";
}
