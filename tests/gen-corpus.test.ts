/**
 * 合成语料生成器回归（T15）。
 *
 * 用一组小参数验证幂等、行数、gold 隔离、三形态陷阱与断网可用；
 * 全量规模用 --count-only 真跑一次，确认三形态各 ≥12000 行、合计 ≥40000 行，
 * 不为了测试速度而把体积精简后的数字当成全量数字。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import iconv from "iconv-lite";
import JSZip from "jszip";

import { loadCalibrationSeed, main, type CorpusCounts } from "../scripts/gen-corpus.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const GEN = path.join(ROOT, "scripts", "gen-corpus.ts");
const GOLD = path.join(ROOT, "tests", "gold");

/** 小参数：3 期 × 2 系统 × 8 科室 × 8 指标；metrics≥7 才能覆盖四舍五入尾差陷阱。 */
const SMALL = [
  "--periods", "3",
  "--systems", "2",
  "--depts", "8",
  "--metrics", "8",
  "--seed", "202610",
];

type RunResult = { status: number | null; stdout: string; stderr: string };

function runGen(args: string[]): RunResult {
  const result = spawnSync(process.execPath, [GEN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function tempOut(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

function parseManifestRow(
  markdown: string,
  form: "S1 JSON" | "S2 结果集" | "S3 文件投递" | "**合计**",
): number {
  const line = markdown.split("\n").find((text) => text.startsWith(`| ${form}`));
  assert.ok(line !== undefined, `MANIFEST 缺少 ${form} 行数行`);
  const cells = line.split("|").map((cell) => cell.trim());
  const value = Number.parseInt((cells[3] ?? "").replace(/\*/g, ""), 10);
  assert.ok(Number.isFinite(value), `${form} 行数不是数字：${String(cells[3])}`);
  return value;
}

async function listTree(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { recursive: true });
    return entries.map(String).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test("同参数两次生成：逐文件 sha256 完全一致，MANIFEST.md 仅时间行不同", async () => {
  const outA = await tempOut("gen-corpus-idempotent-a-");
  const outB = await tempOut("gen-corpus-idempotent-b-");
  try {
    const a = runGen([...SMALL, "--out", outA]);
    const b = runGen([...SMALL, "--out", outB]);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);

    const shaA = await readFile(path.join(outA, "MANIFEST.sha256"), "utf8");
    const shaB = await readFile(path.join(outB, "MANIFEST.sha256"), "utf8");
    assert.equal(shaA, shaB);
    const lines = shaA.trimEnd().split("\n");
    // 6 份 × 3 形态 = 18 行，每行 sha256 + 双空格 + 相对路径。
    assert.equal(lines.length, 18);
    for (const line of lines) {
      assert.match(line, /^[0-9a-f]{64}  (s1|s2|s3)\/[^/]+\.(json|csv|xlsx)$/);
    }

    const stripTime = (text: string): string[] =>
      text
        .split("\n")
        .filter((line) => !/^- (生成时刻|总耗时)：/.test(line));
    assert.deepEqual(stripTime(await readFile(path.join(outA, "MANIFEST.md"), "utf8")),
      stripTime(await readFile(path.join(outB, "MANIFEST.md"), "utf8")));
  } finally {
    await rm(outA, { recursive: true, force: true });
    await rm(outB, { recursive: true, force: true });
  }
});

test("行数：小参数与 MANIFEST 一致，全量三形态各 ≥12000 且合计 ≥40000", async () => {
  const out = await tempOut("gen-corpus-counts-");
  try {
    const run = runGen([...SMALL, "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const md = await readFile(path.join(out, "MANIFEST.md"), "utf8");
    // (3 期 - 1 期撤并) × 2 系统 × 8 科室 × 8 指标 = 384 - 16 = 368。
    const expected = 368;
    assert.equal(parseManifestRow(md, "S1 JSON"), expected);
    assert.equal(parseManifestRow(md, "S2 结果集"), expected);
    // S3 每份另注入 1 合计行 + 1 空行，共 6 份。
    assert.equal(parseManifestRow(md, "S3 文件投递"), expected + 12);
    assert.equal(parseManifestRow(md, "**合计**"), expected * 3 + 12);

    const full = runGen(["--count-only"]);
    assert.equal(full.status, 0, full.stderr);
    const counts = JSON.parse(full.stdout.trim()) as CorpusCounts;
    assert.ok(counts.s1 >= 12000, `S1 行数不足：${counts.s1}`);
    assert.ok(counts.s2 >= 12000, `S2 行数不足：${counts.s2}`);
    assert.ok(counts.s3 >= 12000, `S3 行数不足：${counts.s3}`);
    assert.ok(counts.total >= 40000, `合计行数不足：${counts.total}`);
    assert.equal(counts.s1Files, 36);
    assert.equal(counts.s2Files, 36);
    assert.equal(counts.s3Files, 36);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("生成物只进 --out，绝不写 tests/gold/，且显式指向 gold 会被拒绝", async () => {
  const before = await listTree(GOLD);
  const out = await tempOut("gen-corpus-gold-");
  try {
    const run = runGen([...SMALL, "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const generated = await listTree(out);
    assert.ok(generated.length > 0);
    assert.ok(generated.every((name) => !name.split(path.sep).includes("gold")));
    assert.deepEqual(await listTree(GOLD), before);

    const denied = runGen(["--count-only", "--out", "tests/gold"]);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /tests\/gold/);
    assert.deepEqual(await listTree(GOLD), before);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("S1 / S2 / S3 陷阱特征各自存在", async () => {
  const out = await tempOut("gen-corpus-traps-");
  try {
    const run = runGen([...SMALL, "--out", out]);
    assert.equal(run.status, 0, run.stderr);

    // S1：千分位金额、键名混用、期间两种写法、分页 total 不实。
    const s1Text = await readFile(path.join(out, "s1", "2026-10-sys-01.json"), "utf8");
    const s1 = JSON.parse(s1Text) as {
      total: number;
      returned: number;
      rows: Array<Record<string, unknown>>;
    };
    assert.equal(s1.total, s1.returned + 3);
    assert.match(s1Text, /"value": "\d{1,3}(,\d{3})+\.\d{2}"/);
    assert.ok(s1.rows.some((row) => "dept_code" in row && "dept_name" in row));
    assert.ok(s1.rows.some((row) => "deptCode" in row && "amountValue" in row));
    assert.ok(s1.rows.some((row) => /^\d{6}$/.test(String(row["period"]))));
    assert.ok(s1.rows.some((row) => /^\d{4}-\d{2}$/.test(String(row["period"]))));

    // S2：生僻字、四舍五入尾差、跨期科室撤并（末期少一科室）。
    const s2Current = await readFile(path.join(out, "s2", "2026-10-sys-01.csv"), "utf8");
    const s2Earlier = await readFile(path.join(out, "s2", "2026-08-sys-01.csv"), "utf8");
    assert.match(s2Current, /𠀀|𧒽/);
    assert.match(s2Current, /,\d+\.\d{3},CNY/);
    const currentLines = s2Current.trimEnd().split("\n").length;
    const earlierLines = s2Earlier.trimEnd().split("\n").length;
    assert.equal(currentLines, earlierLines - 8, "末期应少 1 科室 × 8 指标");

    // S3：双表头、合并单元格、GB18030、生僻字、合计行、空行、月份后缀、日期两写法。
    const xlsx = await JSZip.loadAsync(
      await readFile(path.join(out, "s3", "2026-10-sys-01.xlsx")),
    );
    const sharedEntry = xlsx.file("xl/sharedStrings.xml");
    const sheetEntry = xlsx.file("xl/worksheets/sheet1.xml");
    assert.ok(sharedEntry, "缺少 sharedStrings.xml");
    assert.ok(sheetEntry, "缺少 sheet1.xml");
    const sharedText = iconv.decode(
      Buffer.from(await sharedEntry.async("uint8array")),
      "gb18030",
    );
    const sheetText = iconv.decode(
      Buffer.from(await sheetEntry.async("uint8array")),
      "gb18030",
    );
    assert.match(sharedText, /encoding="GB18030"/);
    assert.ok(sharedText.includes("合计"));
    assert.ok(["𠀀", "𧒽", "䶮", "龘", "靐"].some((marker) => sharedText.includes(marker)));
    assert.match(sharedText, /指标_202610/);
    assert.ok(sharedText.includes("2026/10/31"), "缺 2026/10/31 写法");
    assert.ok(sharedText.includes("2026-10-31"), "缺 2026-10-31 写法");
    assert.ok((sheetText.match(/<mergeCell ref=/g) ?? []).length >= 3, "合并单元格不足");
    // 注入的空行在 xlsx 里表现为行号缺口：第 34 行没有 <row> 元素。
    assert.match(sheetText, /<row r="33"/);
    assert.doesNotMatch(sheetText, /<row r="34"/);
    assert.match(sheetText, /<row r="35"/);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("禁用网络：全程无 fetch 调用仍成功；需下载时显式告警并退回 domain 副本", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("测试禁用网络");
  }) as typeof fetch;

  const out = await tempOut("gen-corpus-offline-");
  try {
    const counts = await main([...SMALL, "--out", out]);
    assert.ok(counts.total > 0);
    assert.equal(fetchCalls, 0, "生成器不应调用 fetch");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(out, { recursive: true, force: true });
  }

  const seed = await loadCalibrationSeed(
    "https://example.invalid/seed.json",
    async () => {
      throw new Error("离线模式不可达");
    },
  );
  assert.ok(seed.warning !== null);
  assert.match(seed.warning, /退回本地 domain 副本/);
  assert.match(seed.warning, /未静默跳过/);
  assert.equal(seed.caseCount, 8);
});
