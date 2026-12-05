/**
 * 批次状态机 / 状态库 / 幂等键 / 续跑 / 原子落盘 的边界测试。
 *
 * 每个用例独立 mkdtemp 临时目录，finally rm 清理；不触碰项目里的 out/ 与真实状态库。
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { atomicWriteDir, serialize, withBatchGate } from "../src/batch/atomic.ts";
import { idempotencyKey, registerOnce } from "../src/batch/idempotency.ts";
import { cellKey, finishResume, isPublishable, planResume } from "../src/batch/resume.ts";
import { SCHEMA_VERSION, openStore } from "../src/batch/store.ts";
import { TRANSITIONS, applyTransition, assertTransition } from "../src/batch/state-machine.ts";
import type { BatchRecord, ResumePoint } from "../src/batch/state-machine.ts";
import { errorCode } from "../src/core/errors.ts";

const AT = "2026-11-20T09:00:00+08:00";

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

function baseRecord(batch = "2026-10", period = "2026-10"): BatchRecord {
  return { batch, period, state: "planned", history: [] };
}

function expectCode(error: unknown, code: string): boolean {
  assert.equal(errorCode(error), code, `期望错误码 ${code}，实际 ${errorCode(error)}`);
  return true;
}

function assertInvalidTransition(error: unknown, from: string, to: string): boolean {
  assert.equal(errorCode(error), "ERR_INVALID_TRANSITION");
  const message = error instanceof Error ? error.message : String(error);
  assert.match(message, new RegExp(`当前态=${from}`));
  assert.match(message, new RegExp(`目标态=${to}`));
  return true;
}

// ---------------------------------------------------------------- 状态机

test("合法迁移全部放行：planned→running→partial→running→done，并逐条留痕", () => {
  assert.deepEqual(TRANSITIONS.planned, ["running"]);
  assert.deepEqual(TRANSITIONS.running, ["partial", "done"]);
  assert.deepEqual(TRANSITIONS.partial, ["running", "done"]);
  assert.deepEqual(TRANSITIONS.done, []);

  let state = applyTransition(baseRecord(), "running", {
    batch: "2026-10",
    period: "2026-10",
    who: "cli",
    reason: "起跑",
    at: AT,
  });
  const point: ResumePoint = { reports: ["report-b"], cells: [{ report: "report-b" }] };
  state = applyTransition(state, "partial", {
    batch: "2026-10",
    period: "2026-10",
    who: "cli",
    reason: "单格失败，断点续跑",
    at: AT,
    resume_from: point,
  });
  state = applyTransition(state, "running", {
    batch: "2026-10",
    period: "2026-10",
    who: "cli",
    reason: "续跑",
    at: AT,
  });
  state = applyTransition(state, "done", {
    batch: "2026-10",
    period: "2026-10",
    who: "cli",
    reason: "齐备度与勾稽通过",
    at: AT,
    checksPassed: true,
  });

  assert.equal(state.state, "done");
  assert.equal(state.history.length, 4);
  assert.deepEqual(
    state.history.map((event) => `${event.from}->${event.to}`),
    ["planned->running", "running->partial", "partial->running", "running->done"],
  );
  assert.equal(state.history[1]?.resume_from?.reports[0], "report-b");
  assert.equal(state.start_at, AT);
  assert.equal(state.end_at, AT);
});

test("非法迁移被拒：planned→done、done→running 打印当前态与目标态", () => {
  assert.throws(() => assertTransition("planned", "done"), (error) =>
    assertInvalidTransition(error, "planned", "done"),
  );
  assert.throws(() => assertTransition("done", "running"), (error) =>
    assertInvalidTransition(error, "done", "running"),
  );
  assert.throws(() => assertTransition("planned", "partial"), (error) =>
    assertInvalidTransition(error, "planned", "partial"),
  );
});

test("进入 partial 缺续跑点（或空 reports）被拒", () => {
  assert.throws(() => assertTransition("running", "partial"), (error) =>
    assertInvalidTransition(error, "running", "partial"),
  );
  assert.throws(
    () =>
      applyTransition(baseRecord(), "partial", {
        batch: "2026-10",
        period: "2026-10",
        who: "cli",
        reason: "失败",
        resume_from: { reports: [], cells: [] },
      }),
    (error) => assertInvalidTransition(error, "planned", "partial"),
  );
});

test("未过齐备度与勾稽不能进 done；checksPassed=true 才放行", () => {
  assert.throws(() => assertTransition("running", "done"), (error) =>
    assertInvalidTransition(error, "running", "done"),
  );
  assert.throws(() => assertTransition("partial", "done", { checksPassed: false }), (error) =>
    assertInvalidTransition(error, "partial", "done"),
  );
  assert.doesNotThrow(() => assertTransition("running", "done", { checksPassed: true }));
  assert.doesNotThrow(() => assertTransition("partial", "done", { checksPassed: true }));
});

test("终态不可再迁移：done→done、done→partial 均拒绝", () => {
  assert.throws(() => assertTransition("done", "done"), (error) =>
    assertInvalidTransition(error, "done", "done"),
  );
  assert.throws(() => assertTransition("done", "partial", { resume_from: { reports: ["r"], cells: [] } }), (error) =>
    assertInvalidTransition(error, "done", "partial"),
  );
});

test("applyTransition 不改动入参，时间戳 / 操作者 / 原因逐条可查", () => {
  const original = baseRecord();
  const next = applyTransition(original, "running", {
    batch: "2026-10",
    period: "2026-10",
    who: "operator-1",
    reason: "人工起跑",
    at: AT,
  });
  assert.equal(original.state, "planned");
  assert.equal(original.history.length, 0);
  assert.equal(next.history.length, 1);
  assert.deepEqual(next.history[0], {
    from: "planned",
    to: "running",
    at: AT,
    who: "operator-1",
    reason: "人工起跑",
  });
});

// ---------------------------------------------------------------- 状态库

test("store 首次建库建表并记版本；重复初始化幂等", async () => {
  const dir = await tempDir("opsfetch-store-init-");
  try {
    const file = path.join(dir, "state.db");
    const first = openStore(file);
    first.close();
    const second = openStore(file);
    second.close();

    const db = new DatabaseSync(file);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>)
      .map((row) => row.name)
      .sort();
    const version = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string };
    db.close();
    assert.equal(version.value, String(SCHEMA_VERSION));
    for (const table of [
      "batches",
      "batch_history",
      "cell_progress",
      "resume_points",
      "confirmations",
      "ledger_registrations",
    ]) {
      assert.ok(tables.includes(table), `应有表 ${table}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store 迁移版本升级：旧库增量升级，不重建且旧数据保留", async () => {
  const dir = await tempDir("opsfetch-store-migrate-");
  try {
    const file = path.join(dir, "state.db");
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE batches (
        batch TEXT PRIMARY KEY, period TEXT NOT NULL, state TEXT NOT NULL,
        start_at TEXT, end_at TEXT, glossary_version INTEGER
      );
      CREATE TABLE cell_progress (
        batch TEXT NOT NULL, report TEXT NOT NULL, dept_code TEXT NOT NULL,
        metric TEXT NOT NULL, state TEXT NOT NULL, hash TEXT,
        PRIMARY KEY (batch, report, dept_code, metric)
      );
    `);
    legacy.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
    legacy
      .prepare("INSERT INTO batches (batch, period, state, end_at, glossary_version) VALUES (?, ?, ?, ?, ?)")
      .run("2026-08", "2026-08", "done", AT, 1);
    legacy.close();

    const store = openStore(file);
    store.close();

    const db = new DatabaseSync(file);
    const batchCols = (db.prepare("PRAGMA table_info(batches)").all() as Array<{ name: string }>).map((row) => row.name);
    const cellCols = (db.prepare("PRAGMA table_info(cell_progress)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    const version = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string };
    const old = db.prepare("SELECT state FROM batches WHERE batch = '2026-08'").get() as { state: string };
    db.close();
    assert.equal(version.value, String(SCHEMA_VERSION));
    assert.equal(old.state, "done");
    assert.ok(batchCols.includes("degraded"));
    assert.ok(cellCols.includes("updated_at"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store 并发写 100 次不交错，读回计数准确", async () => {
  const dir = await tempDir("opsfetch-store-concurrent-");
  let store = openStore(path.join(dir, "state.db"));
  try {
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        store.setCellProgress({
          batch: "2026-10",
          report: `report-${index % 2}`,
          dept_code: `D${index}`,
          metric: "收入",
          state: "success",
          hash: `h-${index}`,
          at: AT,
        }),
      ),
    );
    assert.equal(store.getCellProgress("2026-10").length, 100);
    assert.equal(store.getCellProgress("2026-10", "report-0").length, 50);

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.upsertBatch({
          ...baseRecord(`batch-${index}`, "2026-10"),
          history: [],
        }),
      ),
    );
    assert.equal(store.listByPeriod("2026-10").length, 20);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("store 跨期查询取到上期批次与各 report 最后成功时刻", async () => {
  const dir = await tempDir("opsfetch-store-period-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    await store.upsertBatch({ ...baseRecord("2026-09", "2026-09"), state: "done", history: [] });
    await store.upsertBatch({ ...baseRecord("2026-10", "2026-10"), state: "running", history: [] });
    await store.setCellProgress({
      batch: "2026-09",
      report: "dept-income",
      dept_code: "D0101",
      metric: "收入",
      state: "success",
      hash: "h1",
      at: "2026-09-30T10:00:00+08:00",
    });

    const previous = store.listByPeriod("2026-09");
    assert.equal(previous.length, 1);
    assert.equal(previous[0]?.state, "done");
    assert.equal(store.lastSuccessAt("dept-income"), "2026-09-30T10:00:00+08:00");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("store 状态迁移留痕写入库，重复 upsert 不产生第二份历史", async () => {
  const dir = await tempDir("opsfetch-store-history-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    let record = applyTransition(baseRecord(), "running", {
      batch: "2026-10",
      period: "2026-10",
      who: "cli",
      reason: "起跑",
      at: AT,
    });
    record = applyTransition(record, "partial", {
      batch: "2026-10",
      period: "2026-10",
      who: "cli",
      reason: "失败",
      at: AT,
      resume_from: { reports: ["r2"], cells: [{ report: "r2" }] },
    });
    await store.upsertBatch(record);
    await store.upsertBatch(record);

    const loaded = store.getBatch("2026-10");
    assert.equal(loaded?.state, "partial");
    assert.equal(loaded?.history.length, 2);
    assert.equal(loaded?.history[1]?.who, "cli");
    assert.match(loaded?.history[1]?.reason ?? "", /失败/);
    assert.equal(loaded?.resume_from?.reports[0], "r2");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("store 损坏库抛 ERR_STATE_DB_CORRUPT 且保留现场文件", async () => {
  const dir = await tempDir("opsfetch-store-corrupt-");
  try {
    const file = path.join(dir, "state.db");
    const broken = "this is definitely not a sqlite database";
    await writeFile(file, broken, "utf8");
    assert.throws(() => openStore(file), (error) => expectCode(error, "ERR_STATE_DB_CORRUPT"));
    assert.equal(await readFile(file, "utf8"), broken);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 幂等键

test("幂等键：sha256 规范拼接，同键重投返回同一 receipt_no 且只登记一次", async () => {
  const dir = await tempDir("opsfetch-idem-same-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    const key = idempotencyKey("2026-10", "2026-10", 1);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(key, idempotencyKey("2026-10", "2026-10", 1));

    const first = await registerOnce(store, {
      batch: "2026-10",
      period: "2026-10",
      glossaryVersion: 1,
      receiptNo: "RC-001",
      rows: 10,
      at: AT,
    });
    const again = await registerOnce(store, {
      batch: "2026-10",
      period: "2026-10",
      glossaryVersion: 1,
      receiptNo: "RC-OTHER",
      rows: 10,
      at: AT,
    });
    assert.deepEqual(first, { receipt_no: "RC-001", created: true });
    assert.deepEqual(again, { receipt_no: "RC-001", created: false });
    assert.equal(store.countLedger(), 1);
    assert.equal(store.countLedger(key), 1);
    assert.equal(store.getLedgerByKey(key)?.receipt_no, "RC-001");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("口径版本 +1 键变化，产生新登记而非覆盖", async () => {
  const dir = await tempDir("opsfetch-idem-version-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    const key1 = idempotencyKey("2026-10", "2026-10", 1);
    const key2 = idempotencyKey("2026-10", "2026-10", 2);
    assert.notEqual(key1, key2);

    await registerOnce(store, {
      batch: "2026-10",
      period: "2026-10",
      glossaryVersion: 1,
      receiptNo: "RC-001",
      rows: 10,
      at: AT,
    });
    const second = await registerOnce(store, {
      batch: "2026-10",
      period: "2026-10",
      glossaryVersion: 2,
      receiptNo: "RC-002",
      rows: 10,
      at: AT,
    });
    assert.deepEqual(second, { receipt_no: "RC-002", created: true });
    assert.equal(store.countLedger(), 2);
    assert.equal(store.getLedgerByKey(key2)?.receipt_no, "RC-002");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("并发同键提交只有一个 created=true，其余拿到同一回执", async () => {
  const dir = await tempDir("opsfetch-idem-concurrent-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    const results = await Promise.all(
      ["RC-A", "RC-B", "RC-C", "RC-D"].map((receiptNo) =>
        registerOnce(store, {
          batch: "2026-10",
          period: "2026-10",
          glossaryVersion: 1,
          receiptNo,
          rows: 10,
          at: AT,
        }),
      ),
    );
    assert.equal(results.filter((result) => result.created).length, 1);
    assert.equal(new Set(results.map((result) => result.receipt_no)).size, 1);
    assert.equal(store.countLedger(), 1);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("幂等键计算输入缺失或版本非法报 ERR_PLAN_INVALID", () => {
  assert.throws(() => idempotencyKey("", "2026-10", 1), (error) => expectCode(error, "ERR_PLAN_INVALID"));
  assert.throws(() => idempotencyKey("2026-10", "", 1), (error) => expectCode(error, "ERR_PLAN_INVALID"));
  assert.throws(() => idempotencyKey("2026-10", "2026-10", -1), (error) => expectCode(error, "ERR_PLAN_INVALID"));
  assert.throws(() => idempotencyKey("2026-10", "2026-10", 1.5), (error) => expectCode(error, "ERR_PLAN_INVALID"));
});

// ---------------------------------------------------------------- 续跑

const resumeRows = [
  { report: "r1", dept_code: "D1", metric: "m1" },
  { report: "r1", dept_code: "D1", metric: "m2" },
  { report: "r2", dept_code: "D1", metric: "m1" },
  { report: "r2", dept_code: "D1", metric: "m2" },
];

function currentHashes(): Record<string, string> {
  return {
    [cellKey(resumeRows[0]!)]: "h11",
    [cellKey(resumeRows[1]!)]: "h12",
    [cellKey(resumeRows[2]!)]: "h21",
    [cellKey(resumeRows[3]!)]: "h22",
  };
}

async function seededResumeStore(dir: string, withResumePoint = true) {
  const store = openStore(path.join(dir, "state.db"));
  await store.upsertBatch({
    ...baseRecord(),
    state: "partial",
    glossary_version: 1,
    history: [],
  });
  for (const [index, row] of resumeRows.entries()) {
    await store.setCellProgress({
      batch: "2026-10",
      report: row.report,
      dept_code: row.dept_code,
      metric: row.metric,
      state: index < 2 ? "success" : "failed",
      hash: index < 2 ? currentHashes()[cellKey(row)!] : undefined,
      at: AT,
    });
  }
  if (withResumePoint) {
    await store.saveResume("2026-10", { reports: ["r2"], cells: [{ report: "r2" }] });
  }
  return store;
}

test("续跑跳过已成功格，只实跑未完成 report 的格子", async () => {
  const dir = await tempDir("opsfetch-resume-skip-");
  const store = await seededResumeStore(dir);
  try {
    const plan = planResume(store, "2026-10", resumeRows, currentHashes(), {
      period: "2026-10",
      glossaryVersion: 1,
    });
    assert.equal(plan.skipCount, 2);
    assert.equal(plan.runCount, 2);
    assert.deepEqual(new Set(plan.skipKeys), new Set(resumeRows.slice(0, 2).map(cellKey)));
    assert.deepEqual(new Set(plan.runKeys), new Set(resumeRows.slice(2).map(cellKey)));
    assert.deepEqual(plan.resume_from.reports, ["r2"]);
    assert.equal(plan.idemKey, idempotencyKey("2026-10", "2026-10", 1));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("哈希不一致触发重取，续跑点内格子即使哈希相同也实跑", async () => {
  const dir = await tempDir("opsfetch-resume-hash-");
  const store = await seededResumeStore(dir);
  try {
    const hashes = currentHashes();
    hashes[cellKey(resumeRows[1]!)] = "changed";
    const plan = planResume(store, "2026-10", resumeRows, hashes, { glossaryVersion: 1 });
    assert.equal(plan.skipCount, 1);
    assert.equal(plan.runCount, 3);
    assert.ok(plan.runKeys.includes(cellKey(resumeRows[1]!)));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("全部成功时 finishResume 直接收尾并清掉续跑点；只有 done 可发布", async () => {
  const dir = await tempDir("opsfetch-resume-finish-");
  const store = openStore(path.join(dir, "state.db"));
  try {
    await store.upsertBatch({ ...baseRecord(), state: "running", history: [] });
    for (const row of resumeRows) {
      await store.setCellProgress({
        batch: "2026-10",
        report: row.report,
        dept_code: row.dept_code,
        metric: row.metric,
        state: "success",
        hash: currentHashes()[cellKey(row)],
        at: AT,
      });
    }
    await store.saveResume("2026-10", { reports: ["r1"], cells: [{ report: "r1" }] });

    const result = await finishResume(store, "2026-10");
    assert.deepEqual(result, { done: true, total: 4, succeeded: true });
    assert.equal(store.loadResume("2026-10"), undefined);
    assert.equal(isPublishable({ ...baseRecord(), state: "running" }), false);
    assert.equal(isPublishable({ ...baseRecord(), state: "done" }), true);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("续跑点缺失：按格级进度重建续跑范围，不丢已成功格", async () => {
  const dir = await tempDir("opsfetch-resume-missing-");
  const store = await seededResumeStore(dir, false);
  try {
    const plan = planResume(store, "2026-10", resumeRows, currentHashes(), { glossaryVersion: 1 });
    assert.equal(plan.skipCount, 2);
    assert.equal(plan.runCount, 2);
    assert.match(plan.resume_from.note ?? "", /续跑点缺失/);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("续跑时口径版本已变：全部重取、标注原因，幂等键随版本变化", async () => {
  const dir = await tempDir("opsfetch-resume-version-");
  const store = await seededResumeStore(dir);
  try {
    const plan = planResume(store, "2026-10", resumeRows, currentHashes(), {
      period: "2026-10",
      glossaryVersion: 2,
    });
    assert.equal(plan.glossaryChanged, true);
    assert.equal(plan.skipCount, 0);
    assert.equal(plan.runCount, 4);
    assert.match(plan.resume_from.note ?? "", /口径版本已变更/);
    assert.equal(plan.idemKey, idempotencyKey("2026-10", "2026-10", 2));
    assert.notEqual(plan.idemKey, idempotencyKey("2026-10", "2026-10", 1));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("续跑沿用同一幂等键：两次规划与首次登记键一致", async () => {
  const dir = await tempDir("opsfetch-resume-idem-");
  const store = await seededResumeStore(dir);
  try {
    const opts = { period: "2026-10", glossaryVersion: 1 };
    const first = planResume(store, "2026-10", resumeRows, currentHashes(), opts);
    const second = planResume(store, "2026-10", resumeRows.slice(2), currentHashes(), opts);
    assert.equal(first.idemKey, second.idemKey);
    assert.equal(first.idemKey, idempotencyKey("2026-10", "2026-10", 1));
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 原子落盘与串行门

test("atomicWriteDir 正常落盘产物齐全，临时目录不残留；重跑替换旧产物", async () => {
  const dir = await tempDir("opsfetch-atomic-ok-");
  try {
    const out = path.join(dir, "out");
    await mkdir(out);
    const first = await atomicWriteDir(out, "2026-10", async (tmp) => {
      await writeFile(path.join(tmp, "底表.txt"), "v1", "utf8");
    });
    assert.equal(await readFile(path.join(first, "底表.txt"), "utf8"), "v1");

    await atomicWriteDir(out, "2026-10", async (tmp) => {
      await writeFile(path.join(tmp, "底表.txt"), "v2", "utf8");
    });
    assert.equal(await readFile(path.join(first, "底表.txt"), "utf8"), "v2");
    assert.deepEqual(await readdir(out), ["2026-10"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("落盘中途失败：out/ 无半份产物且临时目录被清理", async () => {
  const dir = await tempDir("opsfetch-atomic-buildfail-");
  try {
    const out = path.join(dir, "out");
    await mkdir(out);
    await assert.rejects(
      atomicWriteDir(out, "2026-10", async (tmp) => {
        await writeFile(path.join(tmp, "partial.txt"), "半份", "utf8");
        throw new Error("模拟落盘失败");
      }),
      /模拟落盘失败/,
    );
    assert.deepEqual(await readdir(out), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("改名失败：无旧产物时 out/ 干净，有旧产物时回滚且不残留临时目录", async () => {
  const dir = await tempDir("opsfetch-atomic-rename-");
  try {
    const out = path.join(dir, "out");
    await mkdir(out);
    const tmp = path.join(out, `.tmp-2026-10-${process.pid}`);
    const old = path.join(out, `.old-2026-10-${process.pid}`);
    const hooks = {
      rename: async (from: string, to: string): Promise<void> => {
        if (from === tmp) {
          const error = new Error("模拟改名失败") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        await rename(from, to);
      },
    };

    await assert.rejects(
      atomicWriteDir(
        out,
        "2026-10",
        async (buildDir) => {
          await writeFile(path.join(buildDir, "x.txt"), "x", "utf8");
        },
        hooks,
      ),
      (error: unknown) => errorCode(error) === "ERR_EXPORT_WRITE",
    );
    assert.deepEqual(await readdir(out), []);

    const target = path.join(out, "2026-10");
    await mkdir(target);
    await writeFile(path.join(target, "old.txt"), "旧产物", "utf8");
    await assert.rejects(
      atomicWriteDir(
        out,
        "2026-10",
        async (buildDir) => {
          await writeFile(path.join(buildDir, "new.txt"), "新产物", "utf8");
        },
        hooks,
      ),
      (error: unknown) => errorCode(error) === "ERR_EXPORT_WRITE",
    );
    assert.equal(await readFile(path.join(target, "old.txt"), "utf8"), "旧产物");
    assert.deepEqual(await readdir(out), ["2026-10"]);
    assert.equal(await readdir(tmp).then(() => true, () => false), false);
    assert.equal(await readdir(old).then(() => true, () => false), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("serialize：同一包装函数并发调用严格 FIFO，执行区间不重叠", async () => {
  let active = 0;
  let maxActive = 0;
  let sequence = 0;
  const task = serialize(async () => {
    const id = ++sequence;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(5);
    active -= 1;
    return id;
  });

  const ids = await Promise.all([task(), task(), task(), task()]);
  assert.deepEqual(ids, [1, 2, 3, 4]);
  assert.equal(maxActive, 1);
});

test("withBatchGate：同批次排队不交错，不同批次可并行，等待有提示", async () => {
  const events: string[] = [];
  const waits: Array<[string, number]> = [];
  const run = (batch: string, tag: string, ms: number) =>
    withBatchGate(
      batch,
      async () => {
        events.push(`${tag}:start`);
        await delay(ms);
        events.push(`${tag}:end`);
      },
      (name, waiting) => waits.push([name, waiting]),
    );

  await Promise.all([run("A", "a1", 20), run("A", "a2", 20), run("B", "b1", 20)]);
  assert.ok(events.indexOf("a1:end") < events.indexOf("a2:start"), "同批次第二次须等第一次结束");
  assert.equal(waits.filter(([name]) => name === "A").length, 1);
  assert.equal(waits.filter(([name]) => name === "B").length, 0);
  assert.ok(events.includes("b1:start"));
});
