/**
 * 口径基线：经管办已确认的口径条目，是「同口径 / 不同口径」判定的权威对照表。
 *
 * 现状说明（重要）：本轮竖切先把基线放在代码常量里，便于单命令跑通；
 * 任务 9 会把它迁到 `systems/<systemId>/manifest.json` 的别名表段，
 * 届时基线随口径清单一起版本化、升版、可被 `opsfetch scripts --explain` 自描述。
 *
 * 每条基线都带依据：医保办发〔2021〕34 号 §1 的 14 类费用分区名逐字对齐，
 * 不自造分区名；「科室收入」类无官方原文的，标注为经管办确认的经验基线。
 */

export type BaselineEntry = {
  /** 基线条目 id */
  id: string;
  /** 报表里的口径名（归一后主干），如「床位费」 */
  metric: string;
  /** 规范口径名，如「床位」 */
  canonical: string;
  /** 依据：文件 + 文号 + 条款 */
  basis: string;
  /** 确认人 */
  confirmed_by: string;
  /** 确认时间 */
  confirmed_at: string;
};

/** 14 类费用分区名 —— 依据：domain/dictionaries/医保结算清单字段规范.md §1（医保办发〔2021〕34 号）。 */
const SETTLEMENT_BASIS =
  "医保办发〔2021〕34 号《医疗保障基金结算清单填写规范》§1 医疗收费信息：14 类费用分区";

/** 14 类分区 → 报表列名（列名比分区名多一个「费」字，是院内报表的实际写法）。 */
const FEE_COLUMNS: Array<[string, string]> = [
  ["床位", "床位费"],
  ["诊察", "诊察费"],
  ["检查", "检查费"],
  ["化验", "化验费"],
  ["治疗", "治疗费"],
  ["手术", "手术费"],
  ["护理", "护理费"],
  ["卫生材料", "卫生材料费"],
  ["西药", "西药费"],
  ["中药饮片", "中药饮片费"],
  ["中成药", "中成药费"],
  ["一般诊疗", "一般诊疗费"],
  ["挂号", "挂号费"],
  ["其他", "其他费"],
];

export const BASELINE_ENTRIES: BaselineEntry[] = [
  ...FEE_COLUMNS.map(([canonical, metric], index) => ({
    id: `BASE-${String(index + 1).padStart(3, "0")}`,
    metric,
    canonical,
    basis: `${SETTLEMENT_BASIS}「${canonical}」`,
    confirmed_by: "经管办绩效岗",
    confirmed_at: "2026-09-30",
  })),
  {
    id: "BASE-015",
    metric: "科室收入",
    canonical: "科室收入",
    basis:
      "经验推断：域内无科室收入口径原文，由经管办按院内结算惯例确认；与医保结算清单分区不混用",
    confirmed_by: "经管办绩效岗",
    confirmed_at: "2026-09-30",
  },
];

/** 按归一后的口径主干查基线。 */
export function findBaseline(metric: string, entries: BaselineEntry[] = BASELINE_ENTRIES): BaselineEntry | null {
  return entries.find((entry) => entry.metric === metric) ?? null;
}
