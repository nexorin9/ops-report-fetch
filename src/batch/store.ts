/**
 * 批次状态库：node:sqlite 跨期留存。
 *
 * 表：batches / batch_history / cell_progress / resume_points / confirmations / ledger_registrations。
 * 版本：meta.schema_version；首次建库直接建到当前版本，旧库只做增量迁移，绝不重建。
 * 兜底：损坏库一律报 ERR_STATE_DB_CORRUPT 并保留现场文件，不静默重建丢历史。
 */

import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

import { isOpsError, OpsError } from "../core/errors.ts";
import type { BatchState } from "../core/types.ts";
import type { BatchRecord, ResumePoint, TransitionEvent } from "./state-machine.ts";

/** 当前库结构版本。v1 = 基础批次表；v2 = 增加降级标记 / 格级时间 / 留痕 / 续跑 / 确认 / 台账登记。 */
export const SCHEMA_VERSION = 2;

export type CellState = "pending" | "success" | "failed";

export type CellProgressInput = {
  batch: string;
  report: string;
  dept_code: string;
  metric: string;
  state: CellState;
  hash?: string;
  at?: string;
};

export type CellProgress = {
  batch: string;
  report: string;
  dept_code: string;
  metric: string;
  state: CellState;
  hash: string | undefined;
  updated_at: string | undefined;
};

export type ConfirmationInput = {
  batch: string;
  who: string;
  at: string;
  opinion: string;
  scope?: string;
  rows?: number;
};

export type Confirmation = ConfirmationInput & { id: number };

export type LedgerInput = {
  batch: string;
  key: string;
  receipt_no: string;
  at: string;
  rows?: number;
  state?: string;
};

export type LedgerRecord = {
  id: number;
  batch: string;
  key: string;
  receipt_no: string;
  at: string;
  rows: number;
  state: string;
};

export type BatchStore = {
  upsertBatch(record: BatchRecord): Promise<void>;
  getBatch(batch: string): BatchRecord | undefined;
  listByPeriod(period: string): BatchRecord[];
  lastSuccessAt(report: string): string | undefined;
  setCellProgress(input: CellProgressInput): Promise<void>;
  getCellProgress(batch: string, report?: string): CellProgress[];
  saveResume(batch: string, payload: ResumePoint): Promise<void>;
  loadResume(batch: string): ResumePoint | undefined;
  clearResume(batch: string): Promise<void>;
  addConfirmation(input: ConfirmationInput): Promise<void>;
  hasConfirmation(batch: string): boolean;
  addLedger(input: LedgerInput): Promise<void>;
  getLedgerByKey(key: string): LedgerRecord | undefined;
  countLedger(key?: string): number;
  close(): void;
};

/** 进程内 FIFO 写队列：所有写操作走同一条链，避免并发交错。 */
let writeTail: Promise<void> = Promise.resolve();

function enqueueWrite<T>(task: () => T): Promise<T> {
  const result = writeTail.then(task, task);
  writeTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

/** 建表与增量迁移。CREATE TABLE IF NOT EXISTS 保证重复初始化幂等。 */
function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    | { value: string }
    | undefined;
  const version = versionRow ? Number(versionRow.value) : 0;

  if (version > SCHEMA_VERSION) {
    throw new OpsError("ERR_STATE_DB_CORRUPT", `状态库版本 ${version} 高于本程序支持的 ${SCHEMA_VERSION}`, {
      version,
    });
  }

  // v1 及首次建库：基础表。
  db.exec(`
    CREATE TABLE IF NOT EXISTS batches (
      batch TEXT PRIMARY KEY,
      period TEXT NOT NULL,
      state TEXT NOT NULL,
      start_at TEXT,
      end_at TEXT,
      glossary_version INTEGER
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cell_progress (
      batch TEXT NOT NULL,
      report TEXT NOT NULL,
      dept_code TEXT NOT NULL,
      metric TEXT NOT NULL,
      state TEXT NOT NULL,
      hash TEXT,
      PRIMARY KEY (batch, report, dept_code, metric)
    )
  `);

  if (version < 2) {
    // 增量迁移：只补缺失的列与表，不重建库。
    if (!hasColumn(db, "batches", "degraded")) {
      db.exec("ALTER TABLE batches ADD COLUMN degraded INTEGER NOT NULL DEFAULT 0");
    }
    if (!hasColumn(db, "cell_progress", "updated_at")) {
      db.exec("ALTER TABLE cell_progress ADD COLUMN updated_at TEXT");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS batch_history (
        batch TEXT NOT NULL,
        seq INTEGER NOT NULL,
        from_state TEXT NOT NULL,
        to_state TEXT NOT NULL,
        at TEXT NOT NULL,
        who TEXT NOT NULL,
        reason TEXT NOT NULL,
        resume_from_json TEXT,
        PRIMARY KEY (batch, seq)
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS resume_points (
        batch TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS confirmations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch TEXT NOT NULL,
        who TEXT NOT NULL,
        at TEXT NOT NULL,
        opinion TEXT NOT NULL,
        scope TEXT,
        rows INTEGER NOT NULL DEFAULT 0
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_registrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        receipt_no TEXT NOT NULL,
        at TEXT NOT NULL,
        rows INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'registered'
      )
    `);
  }

  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION));
}

/** 打开状态库；文件不存在时建库并建表，已存在时按版本增量迁移。 */
export function openStore(file: string): BatchStore {
  mkdirSync(path.dirname(file), { recursive: true });
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    ensureSchema(db);
    // 探测性读：损坏文件可能能打开，但一读就报错。
    db.prepare("SELECT name FROM sqlite_master LIMIT 1").all();
    return new SqliteBatchStore(db, file);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 关闭失败不影响主错误
    }
    if (isOpsError(error)) throw error;
    throw corrupt(file, "打开或初始化", error);
  }
}

function corrupt(file: string, hint: string, error: unknown): OpsError {
  const reason = error instanceof Error ? error.message : String(error);
  return new OpsError("ERR_STATE_DB_CORRUPT", `状态库损坏或不可读（${hint}），现场文件已保留：${file}`, {
    file,
    reason,
  });
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

class SqliteBatchStore implements BatchStore {
  private readonly db: DatabaseSync;
  private readonly file: string;

  constructor(db: DatabaseSync, file: string) {
    this.db = db;
    this.file = file;
  }

  private guard<T>(hint: string, fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (isOpsError(error)) throw error;
      throw corrupt(this.file, hint, error);
    }
  }

  /** 写事务：BEGIN / COMMIT / ROLLBACK，全部经进程内 FIFO 队列。 */
  private write<T>(task: () => T): Promise<T> {
    return enqueueWrite(() => {
      this.db.exec("BEGIN");
      try {
        const value = task();
        this.db.exec("COMMIT");
        return value;
      } catch (error) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // 回滚失败保留原始错误
        }
        throw error;
      }
    });
  }

  upsertBatch(record: BatchRecord): Promise<void> {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO batches (batch, period, state, start_at, end_at, glossary_version, degraded)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(batch) DO UPDATE SET
             period = excluded.period,
             state = excluded.state,
             start_at = excluded.start_at,
             end_at = excluded.end_at,
             glossary_version = excluded.glossary_version,
             degraded = excluded.degraded`,
        )
        .run(
          record.batch,
          record.period,
          record.state,
          record.start_at ?? null,
          record.end_at ?? null,
          record.glossary_version ?? null,
          record.degraded ? 1 : 0,
        );

      // 留痕追加：按 (batch, seq) 去重，重复 upsert 不会写第二份。
      const insertHistory = this.db.prepare(
        `INSERT OR IGNORE INTO batch_history
           (batch, seq, from_state, to_state, at, who, reason, resume_from_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      record.history.forEach((event, index) => {
        insertHistory.run(
          record.batch,
          index + 1,
          event.from,
          event.to,
          event.at,
          event.who,
          event.reason,
          event.resume_from ? JSON.stringify(event.resume_from) : null,
        );
      });
    });
  }

  getBatch(batch: string): BatchRecord | undefined {
    return this.guard("读取批次", () => {
      const row = this.db.prepare("SELECT * FROM batches WHERE batch = ?").get(batch) as
        | Record<string, unknown>
        | undefined;
      if (!row) return undefined;
      const events = this.db
        .prepare("SELECT * FROM batch_history WHERE batch = ? ORDER BY seq")
        .all(batch) as Array<Record<string, unknown>>;
      const history: TransitionEvent[] = events.map((event) => {
        const item: TransitionEvent = {
          from: event.from_state as BatchState,
          to: event.to_state as BatchState,
          at: String(event.at),
          who: String(event.who),
          reason: String(event.reason),
        };
        const point = text(event.resume_from_json);
        if (point) item.resume_from = JSON.parse(point) as ResumePoint;
        return item;
      });
      const record: BatchRecord = {
        batch: batch,
        period: String(row.period),
        state: row.state as BatchState,
        history,
      };
      const start = text(row.start_at);
      const end = text(row.end_at);
      if (start) record.start_at = start;
      if (end) record.end_at = end;
      if (typeof row.glossary_version === "number") record.glossary_version = row.glossary_version;
      record.degraded = row.degraded === 1;
      const resume = this.loadResume(batch);
      if (resume) {
        record.resume_from = resume;
      } else {
        // 续跑点表未单独落库时，从留痕里最近一次 partial 事件恢复。
        for (let index = history.length - 1; index >= 0; index -= 1) {
          const event = history[index];
          if (event?.resume_from) {
            record.resume_from = event.resume_from;
            break;
          }
        }
      }
      return record;
    });
  }

  listByPeriod(period: string): BatchRecord[] {
    return this.guard("按期间查询批次", () => {
      const rows = this.db.prepare("SELECT batch FROM batches WHERE period = ? ORDER BY batch").all(period) as Array<{
        batch: string;
      }>;
      return rows.flatMap((row) => {
        const record = this.getBatch(row.batch);
        return record ? [record] : [];
      });
    });
  }

  lastSuccessAt(report: string): string | undefined {
    return this.guard("查询最后成功时刻", () => {
      const row = this.db
        .prepare("SELECT MAX(updated_at) AS at FROM cell_progress WHERE report = ? AND state = 'success'")
        .get(report) as { at: unknown } | undefined;
      return text(row?.at);
    });
  }

  setCellProgress(input: CellProgressInput): Promise<void> {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO cell_progress (batch, report, dept_code, metric, state, hash, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(batch, report, dept_code, metric) DO UPDATE SET
             state = excluded.state,
             hash = excluded.hash,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.batch,
          input.report,
          input.dept_code,
          input.metric,
          input.state,
          input.hash ?? null,
          input.at ?? new Date().toISOString(),
        );
    });
  }

  getCellProgress(batch: string, report?: string): CellProgress[] {
    return this.guard("读取格级进度", () => {
      const rows = report
        ? (this.db
            .prepare("SELECT * FROM cell_progress WHERE batch = ? AND report = ? ORDER BY report, dept_code, metric")
            .all(batch, report) as Array<Record<string, unknown>>)
        : (this.db
            .prepare("SELECT * FROM cell_progress WHERE batch = ? ORDER BY report, dept_code, metric")
            .all(batch) as Array<Record<string, unknown>>);
      return rows.map((row) => ({
        batch: String(row.batch),
        report: String(row.report),
        dept_code: String(row.dept_code),
        metric: String(row.metric),
        state: row.state as CellState,
        hash: text(row.hash),
        updated_at: text(row.updated_at),
      }));
    });
  }

  saveResume(batch: string, payload: ResumePoint): Promise<void> {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO resume_points (batch, payload_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(batch) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
        )
        .run(batch, JSON.stringify(payload), new Date().toISOString());
    });
  }

  loadResume(batch: string): ResumePoint | undefined {
    return this.guard("读取续跑点", () => {
      const row = this.db.prepare("SELECT payload_json FROM resume_points WHERE batch = ?").get(batch) as
        | { payload_json: string }
        | undefined;
      if (!row) return undefined;
      try {
        return JSON.parse(row.payload_json) as ResumePoint;
      } catch {
        throw corrupt(this.file, "解析续跑点", new Error("payload_json 不是合法 JSON"));
      }
    });
  }

  clearResume(batch: string): Promise<void> {
    return this.write(() => {
      this.db.prepare("DELETE FROM resume_points WHERE batch = ?").run(batch);
    });
  }

  addConfirmation(input: ConfirmationInput): Promise<void> {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO confirmations (batch, who, at, opinion, scope, rows)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.batch, input.who, input.at, input.opinion, input.scope ?? null, input.rows ?? 0);
    });
  }

  hasConfirmation(batch: string): boolean {
    return this.guard("查询确认记录", () => {
      const row = this.db.prepare("SELECT 1 AS hit FROM confirmations WHERE batch = ? LIMIT 1").get(batch);
      return row !== undefined;
    });
  }

  addLedger(input: LedgerInput): Promise<void> {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO ledger_registrations (batch, key, receipt_no, at, rows, state)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(input.batch, input.key, input.receipt_no, input.at, input.rows ?? 0, input.state ?? "registered");
    });
  }

  getLedgerByKey(key: string): LedgerRecord | undefined {
    return this.guard("查询台账登记", () => {
      const row = this.db.prepare("SELECT * FROM ledger_registrations WHERE key = ?").get(key) as
        | Record<string, unknown>
        | undefined;
      if (!row) return undefined;
      return {
        id: Number(row.id),
        batch: String(row.batch),
        key: String(row.key),
        receipt_no: String(row.receipt_no),
        at: String(row.at),
        rows: Number(row.rows),
        state: String(row.state),
      };
    });
  }

  countLedger(key?: string): number {
    return this.guard("统计台账登记", () => {
      const row = key
        ? (this.db.prepare("SELECT COUNT(*) AS n FROM ledger_registrations WHERE key = ?").get(key) as {
            n: number;
          })
        : (this.db.prepare("SELECT COUNT(*) AS n FROM ledger_registrations").get() as { n: number });
      return Number(row.n);
    });
  }

  close(): void {
    this.guard("关闭状态库", () => this.db.close());
  }
}
