/**
 * 生成「真实形态」的脱敏样例：tests/samples/2026-10-dept-income.xlsx
 *
 * 这份样例复刻院内厂商导出的报表包最常见的脏点，每一项都能在本轮的主路径上被真实触发：
 *   1. 双表头        —— 标题行 + 分组表头行 + 列名行
 *   2. 合并单元格    —— 标题与分组表头都是合并区
 *   3. GB18030 编码  —— 整个工作簿的 XML 用 GB18030 写（Node 无内置编码器，用 iconv-lite 生成）
 *   4. 「合计」行混入 —— 合计行混在数据行中间，不能进底表
 *   5. 空行脏行     —— 完全空行、缺科室编码的行、金额不可解析的格、空值格
 *   6. 千分位字符串 —— 金额以 "1,234,567.89" 形式返回，须显式解析
 *   7. 生僻字       —— 科室名含 GB18030 四字节区字符（GBK 无法表示）
 *
 * 运行：npm run make-sample
 */

import { Buffer } from "node:buffer";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ExcelJS from "exceljs";
import iconv from "iconv-lite";
import JSZip from "jszip";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const OUT_FILE = path.join(PROJECT_ROOT, "tests", "samples", "2026-10-dept-income.xlsx");

/** 14 类费用分区（依据医保办发〔2021〕34 号 §1）在报表里的实际列名。 */
const FEE_COLUMNS = [
  "床位费(元)",
  "诊察费",
  "检查费",
  "化验费",
  "治疗费",
  "手术费",
  "护理费",
  "卫生材料费",
  "西药费",
  "中药饮片费",
  "中成药费",
  "一般诊疗费",
  "挂号费",
  "其他费",
];

/** 另外三个口径列：一条同名不同义、一条不可判定。 */
const EXTRA_COLUMNS = ["科室收入", "科室业务收入(含药品)", "药耗加成(元)"];

const METRIC_COLUMNS = [...FEE_COLUMNS, ...EXTRA_COLUMNS];

/** 脱敏数据：科室编码为占位编码，不对应任何真实科室。 */
type DeptSeed = {
  code: string;
  name: string;
  base: number;
};

const DEPTS: DeptSeed[] = [
  { code: "D0101", name: "心血管内科", base: 1_234_567 },
  { code: "D0102", name: "神经内科", base: 892_341 },
  { code: "D0201", name: "𠀀院区肿瘤科", base: 2_310_908 },
  { code: "D0202", name: "骨科", base: 655_210 },
];

function amount(value: number, index: number): string {
  // 厂商导出常见：千分位 + 两位小数；部分格子留空或写破折号。
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function buildWorkbook(): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "院内报表厂商导出（脱敏样例）";
  const sheet = workbook.addWorksheet("科室收入表");

  // 第 1 行：标题 + 期间 + 筛选条件（合并区）
  sheet.mergeCells("A1:B1");
  sheet.getCell("A1").value = "科室收入表";
  sheet.mergeCells("C1:E1");
  sheet.getCell("C1").value = "期间：2026-10";
  sheet.mergeCells("F1:H1");
  sheet.getCell("F1").value = "筛选：科室级别=全部科室";

  // 第 2 行：分组表头（两个合并区，单位写在分组表头里）
  sheet.mergeCells("A2:B2");
  sheet.getCell("A2").value = "科室";
  sheet.mergeCells("C2:P2");
  sheet.getCell("C2").value = "医疗收入分类（单位：元）";
  sheet.mergeCells("Q2:S2");
  sheet.getCell("Q2").value = "其他口径列（单位：元）";

  // 第 3 行：列名行
  sheet.getRow(3).values = ["科室编码", "科室名称", ...METRIC_COLUMNS];

  // 第 4–7 行：正常数据行
  DEPTS.forEach((dept, deptIndex) => {
    const rowNumber = 4 + deptIndex;
    const row = sheet.getRow(rowNumber);
    row.getCell(1).value = dept.code;
    row.getCell(2).value = dept.name;
    METRIC_COLUMNS.forEach((_column, metricIndex) => {
      const value = dept.base + deptIndex * 1000 + metricIndex * 137;
      row.getCell(3 + metricIndex).value = amount(value, metricIndex);
    });
  });

  // 第 8 行：合计行混在数据里（不能进底表）
  const total = sheet.getRow(8);
  total.getCell(1).value = "合计";
  total.getCell(2).value = "合计";
  METRIC_COLUMNS.forEach((_column, metricIndex) => {
    const sum = DEPTS.reduce((acc, dept, deptIndex) => acc + dept.base + deptIndex * 1000 + metricIndex * 137, 0);
    total.getCell(3 + metricIndex).value = amount(sum, metricIndex);
  });

  // 第 9 行：完全空行
  sheet.getRow(9);

  // 第 10 行：脏行 —— 缺科室编码，无法绑定 HIS 科室主数据
  const dirty = sheet.getRow(10);
  dirty.getCell(1).value = null;
  dirty.getCell(2).value = "（未编码科室）";
  METRIC_COLUMNS.forEach((_column, metricIndex) => {
    dirty.getCell(3 + metricIndex).value = amount(12000 + metricIndex * 31, metricIndex);
  });

  // 第 11 行：脏行 —— 金额不可解析（一格）+ 空值（一格）
  const broken = sheet.getRow(11);
  broken.getCell(1).value = "D0301";
  broken.getCell(2).value = "康复医学科";
  METRIC_COLUMNS.forEach((_column, metricIndex) => {
    if (metricIndex === 2) {
      broken.getCell(3 + metricIndex).value = "—";
    } else if (metricIndex === 5) {
      broken.getCell(3 + metricIndex).value = null;
    } else {
      broken.getCell(3 + metricIndex).value = amount(45000 + metricIndex * 17, metricIndex);
    }
  });

  return workbook;
}

/** 把工作簿的 XML 条目整体转成 GB18030 —— 模拟厂商按平台默认编码导出。 */
async function toGb18030(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (!/\.(xml|rels)$/i.test(name)) continue;
    const text = await entry.async("string");
    const gbText = text.replace(/encoding="[^"]*"/i, 'encoding="GB18030"');
    zip.file(name, iconv.encode(gbText, "gb18030"));
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function main(): Promise<void> {
  const workbook = await buildWorkbook();
  const utf8Buffer = (await workbook.xlsx.writeBuffer()) as unknown as Buffer;
  const gb18030Buffer = await toGb18030(utf8Buffer);

  await mkdir(path.dirname(OUT_FILE), { recursive: true });
  await writeFile(OUT_FILE, gb18030Buffer);

  console.log(`样例已生成：${path.relative(PROJECT_ROOT, OUT_FILE)}`);
  console.log(`  编码        GB18030（工作簿 XML 按厂商平台默认编码写出）`);
  console.log(`  表头        3 行（标题 / 分组 / 列名），4 处合并区`);
  console.log(`  列          ${METRIC_COLUMNS.length} 个口径列 + 科室编码 + 科室名称`);
  console.log(`  数据        ${DEPTS.length} 行正常 + 1 行合计 + 1 行空行 + 2 行脏行`);
  console.log(`  体积        ${gb18030Buffer.length} 字节`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
