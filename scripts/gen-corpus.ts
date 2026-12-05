/**
 * 合成报表导出集生成器（T15）。
 *
 * 目标：在完全离线的条件下，用固定种子造出一份可复现的「口径矩阵」，
 * 并按 S1（报表接口 JSON 响应）/ S2（只读视图结果集 CSV）/ S3（文件投递 xlsx）
 * 三种真实形态各落一份，连同脏数据比例、口径陷阱、断网降级记录一起写进清单。
 *
 * 硬约束：
 *   - 不使用 Math.random，伪随机序列完全由 --seed 决定；
 *   - 同参数连续两次运行，逐文件 sha256 完全一致（ExcelJS 时间戳与 zip 条目时间都钉死）；
 *   - 全程不联网；口径种子只在显式给出远端地址时走注入的下载器，失败即退回 domain 本地副本并告警；
 *   - 产物只写 --out 指向的目录，绝不写 tests/gold/（gold 由另一 agent 物理隔离维护）。
 *
 * 运行：
 *   node scripts/gen-corpus.ts --periods 12 --systems 3 --depts 40 --metrics 18 --seed 202610 --out tests/corpus/
 *   node scripts/gen-corpus.ts --count-only --periods 12 --systems 3 --depts 40 --metrics 18
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ExcelJS from "exceljs";
import iconv from "iconv-lite";
import JSZip from "jszip";

import { flagString, parseArgs } from "../src/cli/args.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** 口径种子的本地副本：上级目录的 domain 用例集，断网降级时退回这里。 */
const DOMAIN_SEED = path.resolve(ROOT, "..", "domain", "cases", "settlement_qc_cases.json");

/** 钉死 ExcelJS / JSZip 的时间戳，保证 xlsx 逐字节可复现。 */
const FIXED_DATE = new Date("2026-01-01T00:00:00.000Z");

/** 基准期间：2026-10，向前铺 --periods 期。 */
const ANCHOR_YEAR = 2026;
const ANCHOR_MONTH = 10;

/** 默认参数写死在这里，命令行只做覆盖。 */
export const DEFAULT_CONFIG: CorpusConfig = {
  periods: 12,
  systems: 3,
  depts: 40,
  metrics: 18,
  seed: 202610,
  out: "tests/corpus",
  countOnly: false,
};

export type CorpusConfig = {
  periods: number;
  systems: number;
  depts: number;
  metrics: number;
  seed: number;
  out: string;
  countOnly: boolean;
};

export type PeriodRef = {
  iso: string;
  compact: string;
  label: string;
};

export type SystemRef = {
  id: string;
  name: string;
};

export type DeptRef = {
  code: string;
  name: string;
};

export type MetricRef = {
  key: string;
  label: string;
  index: number;
};

/** 一条「科室 × 指标」记录，三形态都是它的不同投影。 */
export type MatrixCell = {
  period: PeriodRef;
  system: SystemRef;
  dept: DeptRef;
  metric: MetricRef;
  value: number;
  unit: string;
  date: string;
  deptIndex: number;
  /** 本期是否处于跨期撤并态（本期少一个科室）。 */
  mergedPeriod: boolean;
};

export type MatrixGroup = {
  period: PeriodRef;
  system: SystemRef;
  cells: MatrixCell[];
  mergedPeriod: boolean;
};

export type CorpusCounts = {
  s1: number;
  s2: number;
  s3: number;
  total: number;
  s1Files: number;
  s2Files: number;
  s3Files: number;
  /** S3 注入的合计行 / 空行数，用于算比例。 */
  s3TotalRows: number;
  s3EmptyRows: number;
  /** 跨期撤并少掉的科室格数。 */
  mergedDeptCells: number;
};

export type SeedInfo = {
  source: string;
  caseCount: number;
  warning: string | null;
};

/** 解析命令行参数；非法数值直接报错，不静默取默认值。 */
export function parseCorpusArgs(argv: string[]): CorpusConfig {
  // parseArgs 约定首 token 是子命令；本脚本只有一种动作，补一个占位命令再解析。
  const args = parseArgs(["gen-corpus", ...argv]);
  const intFlag = (name: string, fallback: number): number => {
    const raw = flagString(args, name, String(fallback));
    const value = Number.parseInt(raw, 10);
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`参数 --${name} 必须是正整数，收到：${raw}`);
    }
    return value;
  };

  const outFlag = flagString(args, "out", DEFAULT_CONFIG.out);
  const out = path.isAbsolute(outFlag) ? outFlag : path.resolve(ROOT, outFlag);
  const goldDir = path.resolve(ROOT, "tests", "gold");
  if (out === goldDir || out.startsWith(`${goldDir}${path.sep}`)) {
    throw new Error("产物不得写入 tests/gold/（gold 由另一 agent 物理隔离维护）");
  }

  return {
    periods: intFlag("periods", DEFAULT_CONFIG.periods),
    systems: intFlag("systems", DEFAULT_CONFIG.systems),
    depts: intFlag("depts", DEFAULT_CONFIG.depts),
    metrics: intFlag("metrics", DEFAULT_CONFIG.metrics),
    seed: intFlag("seed", DEFAULT_CONFIG.seed),
    out,
    countOnly: args.flags["count-only"] === true || args.flags["count-only"] === "true",
  };
}

/** mulberry32：32 位固定种子伪随机，不依赖 Math.random。 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** 医保结算清单 14 类费用 + 3 个口径列 + 1 个补充列，共 18 个默认指标。 */
const METRIC_DEFS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "bed_fee", label: "床位费(元)" },
  { key: "exam_fee", label: "诊察费" },
  { key: "check_fee", label: "检查费" },
  { key: "lab_fee", label: "化验费" },
  { key: "treat_fee", label: "治疗费" },
  { key: "surgery_fee", label: "手术费" },
  { key: "nursing_fee", label: "护理费" },
  { key: "material_fee", label: "卫生材料费" },
  { key: "western_med_fee", label: "西药费" },
  { key: "tcm_decoction_fee", label: "中药饮片费" },
  { key: "tcm_patent_fee", label: "中成药费" },
  { key: "general_fee", label: "一般诊疗费" },
  { key: "registration_fee", label: "挂号费" },
  { key: "other_fee", label: "其他费" },
  { key: "dept_income", label: "科室收入" },
  { key: "dept_income_with_drug", label: "科室业务收入(含药品)" },
  { key: "drug_markup", label: "药耗加成(元)" },
  { key: "pharmacy_service_fee", label: "药事服务费(元)" },
];

const SYSTEM_NAMES: readonly string[] = [
  "HIS 运营模块",
  "医保结算系统",
  "财务核算系统",
];

/** GB18030 四字节区生僻字，用来验证编码链路不是「看起来是中文」就算过。 */
const RARE_MARKERS: readonly string[] = ["𠀀", "𧒽", "䶮", "龘", "靐"];

const DEPT_BASES: readonly string[] = [
  "心血管内科",
  "神经内科",
  "肿瘤科",
  "骨科",
  "康复医学科",
  "呼吸与危重症医学科",
  "消化内科",
  "普外科",
  "妇科",
  "儿科",
];

/** 期间序列：以 2026-10 为终点向前铺 count 期。 */
export function periodAt(index: number, count: number): PeriodRef {
  const date = new Date(Date.UTC(ANCHOR_YEAR, ANCHOR_MONTH - 1, 1));
  date.setUTCMonth(date.getUTCMonth() + index - (count - 1));
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return {
    iso: `${year}-${month}`,
    compact: `${year}${month}`,
    label: `${year}年${month}月`,
  };
}

function systemAt(index: number): SystemRef {
  const id = `sys-${String(index + 1).padStart(2, "0")}`;
  const name = SYSTEM_NAMES[index % SYSTEM_NAMES.length] ?? `业务系统${index + 1}`;
  return { id, name };
}

function deptAt(index: number): DeptRef {
  const base = DEPT_BASES[index % DEPT_BASES.length] ?? `科室${index + 1}`;
  // 每 7 个科室里放一个生僻字科室名，比例固定、可复现。
  const rare = index % 7 === 3;
  // 前两个 marker 都是 GB18030 四字节区字符，保证任意规模下生僻字都真实存在。
  const marker = RARE_MARKERS[Math.floor(index / 7) % 2] ?? "𠀀";
  const name = rare ? `${marker}院区${base}` : `${base}${index >= DEPT_BASES.length ? `(${index + 1})` : ""}`;
  return { code: `D${String(index + 1).padStart(4, "0")}`, name };
}

function metricAt(index: number, total: number): MetricRef {
  const definition = METRIC_DEFS[index];
  if (definition) return { ...definition, index };
  // 参数超出内置 18 个时按固定规则补列，仍然是确定性的。
  return { key: `extra_metric_${index + 1}`, label: `补充指标${index + 1}(元)`, index };
}

/** 千分位字符串，自己实现以免 toLocaleString 随运行环境变化。 */
function thousand(value: number, digits: number): string {
  const parts = Math.abs(value).toFixed(digits).split(".");
  const integer = (parts[0] ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = parts[1];
  const sign = value < 0 ? "-" : "";
  return fraction === undefined ? `${sign}${integer}` : `${sign}${integer}.${fraction}`;
}

/** 固定种子的完整口径矩阵：期间 × 系统 × 科室 × 指标。 */
export function generateMatrix(config: CorpusConfig): MatrixCell[] {
  const random = mulberry32(config.seed);
  const cells: MatrixCell[] = [];
  // 最后一期模拟科室撤并：本期少一个科室，跨期对不上是真实痛点。
  const mergePeriodIndex = config.periods - 1;

  for (let periodIndex = 0; periodIndex < config.periods; periodIndex += 1) {
    const period = periodAt(periodIndex, config.periods);
    const mergedPeriod = periodIndex === mergePeriodIndex;
    const deptCount = Math.max(1, config.depts - (mergedPeriod ? 1 : 0));
    for (let systemIndex = 0; systemIndex < config.systems; systemIndex += 1) {
      const system = systemAt(systemIndex);
      for (let deptIndex = 0; deptIndex < deptCount; deptIndex += 1) {
        const dept = deptAt(deptIndex);
        for (let metricIndex = 0; metricIndex < config.metrics; metricIndex += 1) {
          const metric = metricAt(metricIndex, config.metrics);
          const base = 12_000 + Math.floor(random() * 880_000);
          const cents = Math.floor(random() * 100) / 100;
          // 第 7 个指标故意保留 3 位小数，S1/S3 显示成两位时产生隐式四舍五入尾差。
          const raw = base + cents + (metricIndex === 6 ? 0.005 : 0);
          const value = Math.round(raw * 1000) / 1000;
          const date =
            (deptIndex + metricIndex + periodIndex) % 2 === 0
              ? `${period.iso.replace("-", "/")}/31`
              : `${period.iso}-31`;
          cells.push({
            period,
            system,
            dept,
            metric,
            value,
            unit: "CNY",
            date,
            deptIndex,
            mergedPeriod,
          });
        }
      }
    }
  }
  return cells;
}

/** 按「期间 × 系统」分组：每个组合落一份 S1/S2/S3 文件。 */
export function groupMatrix(cells: MatrixCell[]): MatrixGroup[] {
  const groups = new Map<string, MatrixGroup>();
  for (const cell of cells) {
    const key = `${cell.period.iso}|${cell.system.id}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        period: cell.period,
        system: cell.system,
        cells: [],
        mergedPeriod: cell.mergedPeriod,
      };
      groups.set(key, group);
    }
    group.cells.push(cell);
  }
  return [...groups.values()];
}

/** 行数统计：S1/S2 为记录数，S3 为每个文件数据区行数（含注入的合计行与空行）。 */
export function computeCounts(config: CorpusConfig): CorpusCounts {
  const cells = generateMatrix(config);
  const groups = groupMatrix(cells);
  const mergedDeptCells = config.systems * config.metrics;
  const s3TotalRows = groups.length;
  const s3EmptyRows = groups.length;
  return {
    s1: cells.length,
    s2: cells.length,
    s3: cells.length + s3TotalRows + s3EmptyRows,
    total: cells.length * 3 + s3TotalRows + s3EmptyRows,
    s1Files: groups.length,
    s2Files: groups.length,
    s3Files: groups.length,
    s3TotalRows,
    s3EmptyRows,
    mergedDeptCells,
  };
}

/**
 * 口径种子加载：远端地址只来自显式入参，默认空串 → 一次网络都不碰。
 * 下载器默认实现立即失败，失败时退回 domain 本地副本并给出显式告警。
 */
export async function loadCalibrationSeed(
  remoteUrl: string = process.env.OPS_CALIBRATION_SEED_URL ?? "",
  downloader: (url: string) => Promise<string> = offlineDownloader,
): Promise<SeedInfo> {
  let text: string | null = null;
  let source = "";
  let warning: string | null = null;

  if (remoteUrl !== "") {
    try {
      text = await downloader(remoteUrl);
      source = remoteUrl;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warning =
        `警告：口径种子下载失败（${reason}）；已退回本地 domain 副本 ` +
        `${path.relative(ROOT, DOMAIN_SEED)}，未静默跳过。`;
    }
  }

  if (text === null) {
    text = await readFile(DOMAIN_SEED, "utf8");
    source = path.relative(ROOT, DOMAIN_SEED);
  }
  const parsed = JSON.parse(text) as { cases?: unknown[] };
  return { source, caseCount: Array.isArray(parsed.cases) ? parsed.cases.length : 0, warning };
}

/** 默认下载器：本脚本禁网，不发起 fetch，直接失败以触发降级分支。 */
async function offlineDownloader(url: string): Promise<string> {
  throw new Error(`离线模式不允许访问 ${url}`);
}

/** S1：报表接口响应样本。金额千分位、键名蛇形/驼峰混用、期间两种写法、分页 total 不实。 */
function s1Payload(group: MatrixGroup, groupIndex: number): string {
  const rows = group.cells.map((cell, index) => {
    // 期间 202610 与 2026-10 混用；键名蛇形与驼峰按奇偶行混用。
    const period = index % 2 === 0 ? cell.period.compact : cell.period.iso;
    const amount = thousand(cell.value, 2);
    return index % 2 === 0
      ? {
          period,
          dept_code: cell.dept.code,
          dept_name: cell.dept.name,
          metric: cell.metric.key,
          value: amount,
          unit: cell.unit,
        }
      : {
          period,
          deptCode: cell.dept.code,
          deptName: cell.dept.name,
          metric: cell.metric.key,
          amountValue: amount,
          unit: cell.unit,
        };
  });
  const payload = {
    report_id: "dept-income",
    system_id: group.system.id,
    system_name: group.system.name,
    period: group.period.iso,
    page: 1,
    // 分页陷阱：total 比实际返回行数多 3，不能直接拿 total 当落底行数。
    total: rows.length + 3,
    returned: rows.length,
    // 期间写法再混一层：文件级 period 按文件奇偶切换紧凑/ISO。
    period_style: groupIndex % 2 === 0 ? "compact" : "iso",
    rows,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** S2：只读视图结果集 CSV。生僻字、四舍五入尾差、跨期撤并都体现在数据里。 */
function s2Csv(group: MatrixGroup): string {
  const header = "period,dept_code,dept_name,metric,value,unit";
  const lines = [header];
  for (const cell of group.cells) {
    // 第 7 个指标保留 3 位小数：与 S1/S3 的两位显示形成隐式尾差。
    const value = cell.metric.index === 6 ? cell.value.toFixed(3) : cell.value.toFixed(2);
    lines.push(
      [
        cell.period.iso,
        cell.dept.code,
        cell.dept.name,
        cell.metric.key,
        value,
        cell.unit,
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** 整本工作簿的 XML 转 GB18030；条目时间钉死，保证 zip 逐字节一致。 */
async function toGb18030(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  for (const entry of Object.values(zip.files)) {
    if (!entry.dir && /\.(xml|rels)$/i.test(entry.name)) {
      const text = await entry.async("string");
      const encoded = iconv.encode(
        text.replace(/encoding="[^"]*"/i, 'encoding="GB18030"'),
        "gb18030",
      );
      // zip.file() 会新建条目并带上「现在」的时间，必须替换完再统一钉死。
      zip.file(entry.name, encoded);
    }
  }
  for (const entry of Object.values(zip.files)) {
    entry.date = FIXED_DATE;
  }
  return (await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })) as Buffer;
}

/** S3：文件投递 xlsx。双表头 + 合并单元格 + 合计行 + 空行 + 月份后缀 + 日期两种写法 + GB18030。 */
async function s3Workbook(group: MatrixGroup): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "合成报表导出集生成器（脱敏）";
  workbook.created = FIXED_DATE;
  workbook.modified = FIXED_DATE;

  const sheet = workbook.addWorksheet("科室收入明细");
  sheet.mergeCells("A1:F1");
  sheet.getCell("A1").value = `科室收入明细表　期间：${group.period.iso}`;
  sheet.mergeCells("A2:B2");
  sheet.getCell("A2").value = "科室";
  sheet.mergeCells("C2:E2");
  sheet.getCell("C2").value = `金额与口径（单位：元）`;
  sheet.getCell("F2").value = "单位";
  sheet.getRow(3).values = [
    "科室编码",
    "科室名称",
    `指标_${group.period.compact}`,
    "数值(元)",
    "日期",
    "单位",
  ];

  // 合计行与空行固定注入在数据区中段，比例按文件行数在 MANIFEST 里算清楚。
  const totalIndex = Math.floor(group.cells.length / 2);
  const emptyIndex = totalIndex + 1;
  let rowNumber = 4;
  group.cells.forEach((cell, index) => {
    if (index === totalIndex) {
      const sum = group.cells.reduce((acc, item) => acc + item.value, 0);
      const row = sheet.getRow(rowNumber);
      row.getCell(1).value = "合计";
      row.getCell(2).value = "合计";
      row.getCell(3).value = `指标_${group.period.compact}`;
      row.getCell(4).value = thousand(sum, 2);
      row.getCell(5).value = cell.date;
      row.getCell(6).value = cell.unit;
      rowNumber += 1;
    }
    if (index === emptyIndex) {
      // 完全空行：不写任何单元格。
      sheet.getRow(rowNumber);
      rowNumber += 1;
    }
    const row = sheet.getRow(rowNumber);
    row.getCell(1).value = cell.dept.code;
    row.getCell(2).value = cell.dept.name;
    row.getCell(3).value = cell.metric.label;
    // 千分位字符串：S3 也保留厂商导出的文本形态。
    row.getCell(4).value = thousand(cell.value, 2);
    row.getCell(5).value = cell.date;
    row.getCell(6).value = cell.unit;
    rowNumber += 1;
  });

  const buffer = (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
  return toGb18030(buffer);
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * 写清单：MANIFEST.sha256 只含产物文件，不含自身也不含带生成时刻的 MANIFEST.md，
 * 因此同参数两次运行的哈希清单逐字节相同。
 */
async function writeManifests(
  outDir: string,
  config: CorpusConfig,
  counts: CorpusCounts,
  seed: SeedInfo,
  elapsedMs: number,
  digests: Array<{ rel: string; sha: string }>,
): Promise<void> {
  const s3DataRows = counts.s3 - counts.s3TotalRows - counts.s3EmptyRows;
  const ratio = (part: number, whole: number): string =>
    whole === 0 ? "0.0000" : (part / whole).toFixed(4);

  const md = [
    "# 合成报表导出集 · MANIFEST",
    "",
    `- 生成时刻：${new Date().toISOString()}`,
    `- 总耗时：${elapsedMs.toFixed(1)} ms`,
    `- 参数：periods=${config.periods} systems=${config.systems} depts=${config.depts} metrics=${config.metrics} seed=${config.seed}`,
    `- 口径种子：${seed.source}（${seed.caseCount} 条用例，本地副本，全程未联网）`,
    seed.warning === null ? "- 降级告警：无" : `- 降级告警：${seed.warning}`,
    "",
    "## 行数（生成记录数，不含表头/标题行）",
    "",
    "| 形态 | 文件数 | 行数 | 说明 |",
    "|---|---:|---:|---|",
    `| S1 JSON 响应样本 | ${counts.s1Files} | ${counts.s1} | 一行一记录，含分页 total 陷阱 |`,
    `| S2 结果集 CSV | ${counts.s2Files} | ${counts.s2} | 一行一记录，含四舍五入尾差 |`,
    `| S3 文件投递 xlsx | ${counts.s3Files} | ${counts.s3} | 数据区 ${s3DataRows} + 合计 ${counts.s3TotalRows} + 空行 ${counts.s3EmptyRows} |`,
    `| **合计** | ${counts.s1Files + counts.s2Files + counts.s3Files} | **${counts.total}** | 三形态各自落一份完整口径矩阵 |`,
    "",
    "## S3 脏数据注入比例",
    "",
    "| 脏点 | 注入数 | 比例 | 说明 |",
    "|---|---:|---:|---|",
    `| 双表头 | ${counts.s3Files} | ${ratio(counts.s3Files, counts.s3Files)} | 每份文件 1 行标题 + 1 行分组表头 + 1 行列名 |`,
    `| 合并单元格 | ${counts.s3Files * 2} | ${ratio(counts.s3Files * 2, counts.s3Files)} | 标题区 A1:F1、分组区 A2:B2 / C2:E2 |`,
    `| GB18030 生僻字列 | ${counts.s3Files} | ${ratio(counts.s3Files, counts.s3Files)} | 每份工作簿 XML 按 GB18030 写，科室名称列含四字节生僻字 |`,
    `| 「合计」行混入 | ${counts.s3TotalRows} | ${ratio(counts.s3TotalRows, counts.s3)} | 固定插在数据区中段 |`,
    `| 空行 | ${counts.s3EmptyRows} | ${ratio(counts.s3EmptyRows, counts.s3)} | 合计行之后紧跟一空行 |`,
    `| 列名带月份后缀 | ${counts.s3Files} | ${ratio(counts.s3Files, counts.s3Files)} | 指标列名为「指标_${periodAt(0, config.periods).compact}」等 |`,
    `| 日期两种写法 | ${Math.floor(s3DataRows / 2)} / ${Math.ceil(s3DataRows / 2)} | 0.5000 / 0.5000 | 2026/10/31 与 2026-10-31 交替 |`,
    "",
    "## S1 / S2 口径陷阱",
    "",
    "| 形态 | 陷阱 | 落点 |",
    "|---|---|---|",
    "| S1 | 金额千分位字符串 | 每行 value / amountValue 均为「1,234.56」文本 |",
    "| S1 | 键名蛇形与驼峰混用 | 奇偶行交替 dept_code / deptCode、dept_name / deptName、value / amountValue |",
    "| S1 | 期间两种写法 | 每行 period 在 YYYYMM 与 YYYY-MM 间交替，文件级 period_style 再叠加 |",
    "| S1 | 分页 total 与实际行数不一致 | 每份 total = returned + 3 |",
    "| S2 | 科室名含生僻字 | 每 7 个科室出现 1 个四字节生僻字科室名 |",
    "| S2 | 隐式四舍五入尾差 | 第 7 个指标保留 3 位小数，S1/S3 显示 2 位 |",
    `| S2 | 跨期科室撤并 | 最后一期每系统少 1 个科室，共少 ${counts.mergedDeptCells} 格 |`,
    "",
    "## 断网降级",
    "",
    "本脚本不调用 fetch。仅当显式设置 OPS_CALIBRATION_SEED_URL 时才会走注入的下载器；",
    "下载器默认离线失败，随即退回上级目录 domain/cases/settlement_qc_cases.json 并显式告警。",
    "",
  ];
  await writeFile(path.join(outDir, "MANIFEST.md"), md.join("\n"), "utf8");

  const shaLines = digests
    .slice()
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map((entry) => `${entry.sha}  ${entry.rel}`);
  await writeFile(path.join(outDir, "MANIFEST.sha256"), `${shaLines.join("\n")}\n`, "utf8");
}

/** 主流程。返回统计结果，便于测试直接调用。 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<CorpusCounts> {
  const config = parseCorpusArgs(argv);
  const startedAt = performance.now();
  const seed = await loadCalibrationSeed();
  if (seed.warning !== null) console.warn(seed.warning);

  const counts = computeCounts(config);
  if (config.countOnly) {
    console.log(JSON.stringify(counts));
    return counts;
  }

  await mkdir(config.out, { recursive: true });
  // 只重建自己管辖的三个形态目录，绝不触碰 tests/gold/。
  for (const form of ["s1", "s2", "s3"]) {
    await rm(path.join(config.out, form), { recursive: true, force: true });
    await mkdir(path.join(config.out, form), { recursive: true });
  }

  const cells = generateMatrix(config);
  const groups = groupMatrix(cells);
  const digests: Array<{ rel: string; sha: string }> = [];

  for (const [groupIndex, group] of groups.entries()) {
    const base = `${group.period.iso}-${group.system.id}`;

    const s1Rel = path.posix.join("s1", `${base}.json`);
    const s1 = Buffer.from(s1Payload(group, groupIndex), "utf8");
    await writeFile(path.join(config.out, s1Rel), s1);
    digests.push({ rel: s1Rel, sha: sha256(s1) });

    const s2Rel = path.posix.join("s2", `${base}.csv`);
    const s2 = Buffer.from(s2Csv(group), "utf8");
    await writeFile(path.join(config.out, s2Rel), s2);
    digests.push({ rel: s2Rel, sha: sha256(s2) });

    const s3Rel = path.posix.join("s3", `${base}.xlsx`);
    const s3 = await s3Workbook(group);
    await writeFile(path.join(config.out, s3Rel), s3);
    digests.push({ rel: s3Rel, sha: sha256(s3) });
  }

  const elapsedMs = performance.now() - startedAt;
  await writeManifests(config.out, config, counts, seed, elapsedMs, digests);

  console.log(`合成语料已生成：${path.relative(ROOT, config.out) || config.out}`);
  console.log(
    `  S1 ${counts.s1} 行 / ${counts.s1Files} 份 · S2 ${counts.s2} 行 / ${counts.s2Files} 份 · S3 ${counts.s3} 行 / ${counts.s3Files} 份`,
  );
  console.log(`  合计 ${counts.total} 行 · 耗时 ${elapsedMs.toFixed(1)} ms · 口径种子 ${seed.source}`);
  return counts;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main()
    .then(() => undefined)
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
