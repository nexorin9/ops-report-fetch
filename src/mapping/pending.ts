/**
 * 待确认队列（任务 21）：口径归并的第一处人工确认点。
 *
 * 纪律：
 *   - 候选对进队列后状态为 pending；只有 confirm 且 verdict=same 才通过
 *     AliasStorePort.appendAlias 写进口径清单别名表并让版本 +1。
 *   - 未确认项不进口径清单、不进底表合计，只在异常清单单列（见 excludedFromTotal）。
 *   - reject 必须写明理由；被拒项保留并标 rejected，同一对可再次提出，
 *     但新条目要带上一轮拒绝理由，供经办人看清楚为什么又提了一次。
 *   - 同一对重复确认不产生重复条目（幂等）；确认记录含确认人 / 时间 / 意见。
 */

import { OpsError } from "../core/errors.ts";
import type { AliasStorePort } from "../core/ports.ts";

export type PendingStatus = "pending" | "confirmed" | "rejected";
export type ConfirmVerdict = "same" | "different";

export type PendingItem = {
  id: string;
  left: string;
  right: string;
  score: number;
  reason: string;
  source_system: string;
  proposed_at: string;
  status: PendingStatus;
  decided_by?: string;
  decided_at?: string;
  opinion?: string;
  reject_reason?: string;
  /** 确认时给出的归并结论；pending 时为空 */
  verdict?: ConfirmVerdict;
};

export type AddPendingInput = {
  left: string;
  right: string;
  score: number;
  reason: string;
  source_system: string;
};

export type ConfirmInput = {
  by: string;
  opinion: string;
  verdict: ConfirmVerdict;
};

export type RejectInput = {
  by: string;
  reason: string;
};

export type PendingQueueOptions = {
  /** 可注入时钟，便于测试确认时间 */
  now?: () => string;
};

export type ConfirmResult = {
  item: PendingItem;
  /** 仅 verdict=same 且本次真的写回别名表时才有值 */
  version?: number;
};

const CSV_COLUMNS = [
  "id",
  "left",
  "right",
  "score",
  "reason",
  "source_system",
  "proposed_at",
  "status",
  "decided_by",
  "decided_at",
  "opinion",
  "reject_reason",
  "verdict",
] as const;

/** 候选对的方向无关键：left/right 互换视为同一对。 */
function pairKey(left: string, right: string): string {
  return [left, right].sort().join("\u0001");
}

/** CSV 字段转义：双引号包裹，内部双引号翻倍。 */
function csvCell(value: string | number | undefined): string {
  const text = value === undefined ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

/** 把一行 CSV 拆成字段（支持引号内逗号与换行）。 */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      cells.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

/** 把整份 CSV（表头 + 若干行）按解析器切行，兼容引号内的换行。 */
function splitCsvRows(csv: string): string[][] {
  const rows: string[][] = [];
  let line = "";
  let quoted = false;
  const text = csv.replace(/\r\n/g, "\n");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === '"') {
      // 双引号内的 "" 是转义，不改变 quoted 状态。
      if (quoted && text[i + 1] === '"') {
        line += '""';
        i += 1;
        continue;
      }
      quoted = !quoted;
      line += ch;
    } else if (ch === "\n" && !quoted) {
      rows.push(parseCsvLine(line));
      line = "";
    } else {
      line += ch;
    }
  }
  if (line.length > 0) rows.push(parseCsvLine(line));
  return rows;
}

export class PendingQueue {
  private readonly items: PendingItem[] = [];
  private readonly aliasStore?: AliasStorePort;
  private readonly now: () => string;
  private sequence = 0;

  constructor(aliasStore?: AliasStorePort, options: PendingQueueOptions = {}) {
    this.aliasStore = aliasStore;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * 提出候选对。
   *   - 已有 pending / confirmed 的同一对：直接返回原条目，不重复入队。
   *   - 已有 rejected 的同一对：新建 pending 条目，并带上上一轮拒绝理由。
   */
  add(input: AddPendingInput): PendingItem {
    const key = pairKey(input.left, input.right);
    const existing = [...this.items].reverse().find((item) => pairKey(item.left, item.right) === key);
    if (existing && existing.status !== "rejected") return existing;

    this.sequence += 1;
    const item: PendingItem = {
      id: `P-${String(this.sequence).padStart(4, "0")}`,
      left: input.left,
      right: input.right,
      score: input.score,
      reason: input.reason,
      source_system: input.source_system,
      proposed_at: this.now(),
      status: "pending",
      ...(existing?.reject_reason ? { reject_reason: existing.reject_reason } : {}),
    };
    this.items.push(item);
    return item;
  }

  /**
   * 确认候选。by / opinion / verdict 必填。
   *   - verdict=same 且首次确认：写别名表并 version+1。
   *   - 重复确认同一结论：幂等返回，不再写别名表（不产生重复条目）。
   *   - 清单校验不过（appendAlias 抛错）：保持 pending 并把错误抛给调用方。
   */
  async confirm(id: string, input: ConfirmInput): Promise<ConfirmResult> {
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) throw new OpsError("ERR_PLAN_INVALID", `待确认项 ${id} 不存在`);
    if (!input.by || !input.opinion) {
      throw new OpsError("ERR_CONFIRM_REQUIRED", "确认必须填写确认人与确认意见");
    }
    if (item.status === "confirmed") {
      if (item.verdict === input.verdict) return { item };
      throw new OpsError("ERR_INVALID_TRANSITION", `待确认项 ${id} 已确认过不同结论，不能改判`);
    }
    if (item.status === "rejected") {
      throw new OpsError("ERR_INVALID_TRANSITION", `待确认项 ${id} 已拒绝，请重新提出后再确认`);
    }

    let version: number | undefined;
    if (input.verdict === "same") {
      // 未注入别名表时只记录确认结论，不伪造版本号（调用方必须显式接入）。
      if (this.aliasStore) {
        const written = await this.aliasStore.appendAlias(item.right);
        version = written.version;
      }
    }
    item.status = "confirmed";
    item.decided_by = input.by;
    item.decided_at = this.now();
    item.opinion = input.opinion;
    item.verdict = input.verdict;
    return { item, ...(version !== undefined ? { version } : {}) };
  }

  /** 拒绝候选：理由必填；被拒项保留标 rejected，可再次提出。 */
  reject(id: string, input: RejectInput): PendingItem {
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) throw new OpsError("ERR_PLAN_INVALID", `待确认项 ${id} 不存在`);
    if (!input.reason) throw new OpsError("ERR_CONFIRM_REQUIRED", "拒绝必须写明拒绝理由");
    if (item.status === "confirmed") {
      throw new OpsError("ERR_INVALID_TRANSITION", `待确认项 ${id} 已确认，不能再拒绝`);
    }
    item.status = "rejected";
    item.decided_by = input.by;
    item.decided_at = this.now();
    item.reject_reason = input.reason;
    return item;
  }

  /** 列出队列，可按状态过滤；返回副本，外部改不到内部状态。 */
  list(status?: PendingStatus): PendingItem[] {
    return this.items.filter((item) => status === undefined || item.status === status).map((item) => ({ ...item }));
  }

  /** 进底表合计：只有确认且判 same 的候选。 */
  includedInTotal(): PendingItem[] {
    return this.list("confirmed").filter((item) => item.verdict === "same");
  }

  /** 不进合计、在异常清单单列：pending / rejected / 确认但判不同口径。 */
  excludedFromTotal(): PendingItem[] {
    return this.list().filter((item) => !(item.status === "confirmed" && item.verdict === "same"));
  }

  exportCsv(): string {
    const head = CSV_COLUMNS.join(",");
    const body = this.items.map((item) =>
      CSV_COLUMNS.map((column) => csvCell(item[column])).join(","),
    );
    return [head, ...body].join("\n");
  }

  /** 批量导入：按 id 合并（已存在则更新状态/确认记录，否则追加）。 */
  importCsv(csv: string): PendingItem[] {
    const rows = splitCsvRows(csv);
    if (rows.length === 0) return this.list();
    const head = rows[0] ?? [];
    const index = new Map<string, number>();
    head.forEach((column, position) => index.set(column, position));

    for (const row of rows.slice(1)) {
      if (row.length === 1 && (row[0] ?? "").trim() === "") continue;
      const read = (column: (typeof CSV_COLUMNS)[number]): string => {
        const position = index.get(column);
        return position === undefined ? "" : (row[position] ?? "");
      };
      const status = read("status") as PendingStatus;
      if (status !== "pending" && status !== "confirmed" && status !== "rejected") {
        throw new OpsError("ERR_PLAN_INVALID", `CSV 中出现未知状态「${status}」`);
      }
      const verdict = read("verdict");
      const item: PendingItem = {
        id: read("id"),
        left: read("left"),
        right: read("right"),
        score: Number(read("score")),
        reason: read("reason"),
        source_system: read("source_system"),
        proposed_at: read("proposed_at"),
        status,
        ...(read("decided_by") ? { decided_by: read("decided_by") } : {}),
        ...(read("decided_at") ? { decided_at: read("decided_at") } : {}),
        ...(read("opinion") ? { opinion: read("opinion") } : {}),
        ...(read("reject_reason") ? { reject_reason: read("reject_reason") } : {}),
        ...(verdict === "same" || verdict === "different" ? { verdict } : {}),
      };
      const found = this.items.findIndex((candidate) => candidate.id === item.id);
      if (found >= 0) this.items[found] = item;
      else this.items.push(item);
    }
    return this.list();
  }
}
