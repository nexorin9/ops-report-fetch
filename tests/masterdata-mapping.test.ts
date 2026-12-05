/**
 * 科室主数据 / 候选对 / 勾稽 的回归测试。
 *
 * 覆盖 T11、T12、T13（decide.ts 既有行为）、T14、T19：
 *   - 绑定四类计数与人工点数一致，覆盖率门槛与未绑定清单（标待确认、不填 0）；
 *   - 跨期生效版本与撤并区间、别名冲突、3 条歧义样例 100% 拒绝；
 *   - 归一幂等、三级候选分数与中文理由、modifier 冲突不归并、稳定排序截断；
 *   - 14 类逐字对齐、容差与差额可追、未映射稳定码、红字不误报、空分区与重复分区。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { errorCode, isOpsError } from "../src/core/errors.ts";
import type { NormalizedRow } from "../src/core/types.ts";
import { generateCandidates, normalizedHeader, rankCandidates, type Candidate } from "../src/mapping/candidates.ts";
import { judgeHeader, judgeHeaderText, rejectCell } from "../src/mapping/decide.ts";
import { parseHeader, toHalfWidth } from "../src/mapping/normalize.ts";
import { BASELINE_ENTRIES } from "../src/mapping/aliases.ts";
import { BALANCE_TOLERANCE, reconcile, SETTLEMENT_CLASSES } from "../src/mapping/reconcile.ts";
import {
  bindDepartments,
  COVERAGE_THRESHOLD,
  loadMasterData,
  normalizeDeptName,
  PENDING_MARK,
  resolveDeptCode,
  type MasterDept,
} from "../src/master-data/dept-map.ts";

const PERIOD = "2026-08";

/** 造一条 NormalizedRow，只覆写关心的字段。 */
function makeRow(overrides: Partial<NormalizedRow> = {}): NormalizedRow {
  return {
    period: PERIOD,
    system_id: "his-ops",
    report_id: "dept-income",
    dept_code: "D0101",
    dept_name_raw: "内科",
    metric: "床位费(元)",
    value: 100,
    unit: "CNY",
    filter: {},
    provenance: {
      adapter: "xlsx-drop",
      source_system: "HIS 运营模块",
      report_name: "科室收入表",
      filter_desc: "期间=2026-08；科室级别=全部科室",
      row_ref: "R4",
      col_ref: "C3",
      fetched_at: "2026-11-20T09:00:00+08:00",
      script_id: "his-ops.dept-income",
      script_version: 1,
    },
    ...overrides,
  };
}

/** 主数据：含一个本期已撤销科室 D0104、一个同名多编码科室「模糊科」。 */
const MASTER: MasterDept[] = [
  { dept_code: "D0101", dept_name: "内科", effective_from: "2026-01", effective_to: "9999-12" },
  { dept_code: "D0102", dept_name: "外科", effective_from: "2026-01", effective_to: "9999-12" },
  { dept_code: "D0103", dept_name: "儿科", effective_from: "2026-01", effective_to: "9999-12" },
  { dept_code: "D0104", dept_name: "心内科", effective_from: "2026-01", effective_to: "2026-09" },
  { dept_code: "X0001", dept_name: "模糊科", effective_from: "2026-01", effective_to: "9999-12" },
  { dept_code: "X0002", dept_name: "模糊科", effective_from: "2026-01", effective_to: "9999-12" },
];

// ---------------------------------------------------------------- 科室主数据

test("绑定四类计数与人工点数一致：bound/unbound/multi/blank 相加等于总数", () => {
  const map = loadMasterData(MASTER);
  const rows = [
    makeRow({ dept_code: "D0101", dept_name_raw: "内科" }),
    makeRow({ dept_code: "D0102", dept_name_raw: "外科" }),
    makeRow({ dept_code: "D0103", dept_name_raw: "儿科" }),
    makeRow({ dept_code: "D0104", dept_name_raw: "心内科" }),
    makeRow({ dept_code: "D9999", dept_name_raw: "不存在科" }),
    makeRow({ dept_code: "", dept_name_raw: "无编码科" }),
    makeRow({ dept_code: "Y0001", dept_name_raw: "模糊科" }),
  ];
  const result = bindDepartments(rows, map, PERIOD);

  assert.equal(result.bound, 4);
  assert.equal(result.unbound, 1);
  assert.equal(result.multi, 1);
  assert.equal(result.blank, 1);
  assert.equal(result.total, 7);
  assert.equal(result.bound + result.unbound + result.multi + result.blank, result.total);
  assert.equal(result.coverage, 4 / 7);
  assert.equal(result.ambiguousList.length, 1);
  assert.equal(result.ambiguousList[0]?.candidates.length, 2, "歧义项必须列出全部候选");
});

test("覆盖率门槛 95%：低于触发告警并产出未绑定清单，达标不告警", () => {
  const map = loadMasterData(MASTER.slice(0, 4));
  const low = bindDepartments(
    [makeRow({ dept_code: "D0101" }), makeRow({ dept_code: "D9999", dept_name_raw: "不存在科" })],
    map,
    PERIOD,
  );
  assert.ok(low.coverage < COVERAGE_THRESHOLD);
  assert.match(low.warning ?? "", /低于 95% 门槛/);
  assert.equal(low.unboundList.length, 1);

  const good = bindDepartments(
    Array.from({ length: 20 }, (_, i) => makeRow({
      dept_code: i === 19 ? "D9999" : "D0101",
      dept_name_raw: i === 19 ? "不存在科" : "内科",
      provenance: { ...makeRow().provenance, row_ref: `R${i + 4}` },
    })),
    map,
    PERIOD,
  );
  assert.equal(good.coverage, 0.95);
  assert.equal(good.warning, null);
});

test("未绑定格标「待确认」且不填 0：原值与来源定位点都保留", () => {
  const map = loadMasterData(MASTER.slice(0, 4));
  const row = makeRow({ dept_code: "D9999", dept_name_raw: "不存在科", value: 12345.67 });
  const before = row.value;
  const result = bindDepartments([row], map, PERIOD);

  assert.equal(result.unboundList.length, 1);
  assert.equal(result.unboundList[0]?.cell_mark, PENDING_MARK);
  assert.equal(result.unboundList[0]?.dept_code, "D9999");
  assert.equal(result.unboundList[0]?.row_ref, "R4");
  assert.equal(result.unboundList[0]?.value_kept, 12345.67);
  assert.equal(row.value, before, "绑定过程不得改写原值");
  assert.notEqual(row.value, 0);
});

test("跨期生效版本：上期取上期科室表，本期已撤科室进未绑定并标注撤并区间", () => {
  const map = loadMasterData(MASTER);
  const historical = bindDepartments([makeRow({ dept_code: "D0104", dept_name_raw: "心内科" })], map, "2026-08");
  assert.equal(historical.bound, 1, "历史期数据保留，按当时生效版本绑定");

  const current = bindDepartments([makeRow({ dept_code: "D0104", dept_name_raw: "心内科" })], map, "2026-10");
  assert.equal(current.bound, 0);
  assert.equal(current.unbound, 1);
  const entry = current.unboundList[0];
  assert.match(entry?.merge_interval ?? "", /2026-01~2026-09/);
  assert.match(entry?.merge_interval ?? "", /历史期数据保留/);
});

test("六个边界用例：缺编码 / 前后空格 / 全半角 / 别名 / 上期撤科 / 同名多编码", () => {
  const map = loadMasterData(MASTER);
  const cases: Array<{ name: string; row: NormalizedRow; expected: keyof { bound: 1; unbound: 1; multi: 1; blank: 1 } }> = [
    { name: "缺 dept_code", row: makeRow({ dept_code: "   " }), expected: "blank" },
    { name: "编码前后空格", row: makeRow({ dept_code: "  D0101  " }), expected: "bound" },
    { name: "编码全半角混用", row: makeRow({ dept_code: "Ｄ０１０１" }), expected: "bound" },
    { name: "名称别名", row: makeRow({ dept_code: "Y0002", dept_name_raw: "内科门诊" }), expected: "bound" },
    { name: "上期已撤科室", row: makeRow({ dept_code: "D0104", dept_name_raw: "心内科", period: "2026-10" }), expected: "unbound" },
    { name: "同名多编码", row: makeRow({ dept_code: "Y0003", dept_name_raw: "模糊科" }), expected: "multi" },
  ];
  for (const item of cases) {
    const result = bindDepartments([item.row], map, item.row.period);
    assert.equal(result[item.expected], 1, `${item.name} 应归入 ${item.expected}`);
  }
});

test("三条歧义样例 100% 抛 ERR_AMBIGUOUS_DEPT，且列出全部候选（编码+名称+期间）", () => {
  const map = loadMasterData(MASTER);
  const aliasMap = loadMasterData([
    { dept_code: "A0001", dept_name: "内科", effective_from: "2026-01", effective_to: "9999-12" },
    { dept_code: "A0002", dept_name: "内科门诊", effective_from: "2026-01", effective_to: "9999-12" },
  ]);
  const nearMap = loadMasterData([
    { dept_code: "B0001", dept_name: "心血管内科", effective_from: "2026-01", effective_to: "9999-12" },
    { dept_code: "B0002", dept_name: "心内科", effective_from: "2026-01", effective_to: "9999-12" },
  ]);
  const samples: Array<[string, string, typeof map]> = [
    ["", "模糊科", map],
    ["", "内科门诊", aliasMap],
    ["Y0004", "心血管内科", nearMap],
  ];
  for (const [code, name, currentMap] of samples) {
    assert.throws(
      () => resolveDeptCode(code, name, currentMap, PERIOD),
      (error: unknown) => {
        assert.equal(errorCode(error), "ERR_AMBIGUOUS_DEPT");
        assert.ok(isOpsError(error));
        const candidates = error.detail.candidates as Array<Record<string, string>>;
        assert.ok(Array.isArray(candidates) && candidates.length >= 2, "必须列出全部候选");
        for (const candidate of candidates) {
          assert.match(candidate.dept_code ?? "", /^[ABX]\d{4}$|^D\d{4}$/);
          assert.ok(candidate.dept_name, "候选需带名称");
          assert.match(candidate.effective_from ?? "", /^\d{4}-\d{2}$/);
          assert.match(candidate.effective_to ?? "", /^\d{4}-\d{2}$/);
        }
        assert.match(error.message, /不猜/);
        return true;
      },
      `歧义样例「${name}」必须抛 ERR_AMBIGUOUS_DEPT`,
    );
  }
});

test("别名冲突被拒：两个 dept_code 归一到同一别名时报 ERR_AMBIGUOUS_DEPT", () => {
  const map = loadMasterData([
    { dept_code: "C0001", dept_name: "内科", effective_from: "2026-01", effective_to: "9999-12" },
    { dept_code: "C0002", dept_name: "内科门诊", effective_from: "2026-01", effective_to: "9999-12" },
  ]);
  assert.deepEqual(map.conflicts.get(normalizeDeptName("内科")), ["C0001", "C0002"]);
  assert.throws(
    () => resolveDeptCode("", "内科", map, PERIOD),
    (error: unknown) => errorCode(error) === "ERR_AMBIGUOUS_DEPT",
  );
});

// ---------------------------------------------------------------- 候选对生成

test("归一幂等：toHalfWidth 与 parseHeader 主干二次归一不再变化", () => {
  const flat = toHalfWidth("ＡＢ（元）");
  assert.equal(toHalfWidth(flat), flat);
  const once = parseHeader("科室业务收入(含药品)");
  assert.equal(parseHeader(once.stem).stem, once.stem);
  assert.equal(normalizedHeader("床位费(元)"), "床位费|");
});

test("六个以上边界用例：候选对、分数区间与中文理由", () => {
  const cases: Array<{
    name: string;
    left: string;
    right: string;
    aliases?: string[];
    expectBy: Candidate["matched_by"] | null;
    score: (n: number) => boolean;
    reason: RegExp;
  }> = [
    { name: "单位后缀差异", left: "床位费(元)", right: "床位费", expectBy: "alias_exact", score: (n) => n === 1, reason: /完全相同/ },
    { name: "分区名与费用名", left: "床位费", right: "床位", expectBy: "alias_exact", score: (n) => n === 1, reason: /别名表精确命中/ },
    { name: "归一包含", left: "床位费", right: "住院床位费", expectBy: "normalize_contains", score: (n) => n === 0.85, reason: /包含于.*仅差口径修饰语/ },
    { name: "全角括号", left: "床位费（元）", right: "床位费(元)", expectBy: "alias_exact", score: (n) => n === 1, reason: /完全相同/ },
    { name: "万元与元", left: "检查费(万元)", right: "检查费(元)", expectBy: "alias_exact", score: (n) => n === 1, reason: /完全相同/ },
    { name: "生僻字同名", left: "𠀀院区肿瘤科", right: "𠀀院区肿瘤科", expectBy: "alias_exact", score: (n) => n === 1, reason: /完全相同/ },
    { name: "纯数字列名", left: "12345", right: "123456", expectBy: "normalize_contains", score: (n) => n <= 0.85, reason: /包含于/ },
    { name: "编辑距离达下限", left: "呼吸与危重症医学科", right: "呼吸与危重症医科", expectBy: "edit_distance", score: (n) => n >= 0.85 && n < 1, reason: /编辑距离 \d+\/\d+/ },
    { name: "字面差异过大不出候选", left: "药耗加成", right: "床位费", expectBy: null, score: () => true, reason: /$^/ },
    { name: "空列名", left: "", right: "床位费", expectBy: null, score: () => true, reason: /$^/ },
    { name: "外部别名等价组", left: "内科门诊", right: "内科", aliases: ["内科|内科门诊"], expectBy: "alias_exact", score: (n) => n === 1, reason: /别名表精确命中/ },
  ];
  for (const item of cases) {
    const list = generateCandidates(item.left, item.right, item.aliases);
    if (item.expectBy === null) {
      assert.deepEqual(list, [], `${item.name} 不应产出归并候选`);
      continue;
    }
    assert.equal(list.length, 1, `${item.name} 应产出一条候选`);
    const hit = list[0] as Candidate;
    assert.equal(hit.matched_by, item.expectBy, item.name);
    assert.ok(item.score(hit.score), `${item.name} 分数 ${hit.score} 不在预期区间`);
    assert.match(hit.reason, item.reason, item.name);
    assert.equal(hit.left, item.left);
    assert.equal(hit.right, item.right);
  }
});

test("「科室收入」与「科室业务收入(含药品)」modifier 不同，不判为同一候选", () => {
  assert.deepEqual(generateCandidates("科室收入", "科室业务收入(含药品)"), []);
  assert.deepEqual(generateCandidates("科室业务收入(含药品)", "科室业务收入"), []);
  // 判定内核对同一对给出的结论是 different，且理由写明修饰语冲突。
  const verdict = judgeHeader(parseHeader("科室业务收入(含药品)"));
  assert.equal(verdict.verdict, "different");
  assert.match(verdict.basis, /含药品/);
});

test("候选排序稳定、每列最多 3 条", () => {
  const list: Candidate[] = [
    { left: "床位费", right: "z-列", score: 0.85, matched_by: "normalize_contains", reason: "测试" },
    { left: "床位费", right: "a-列", score: 0.85, matched_by: "normalize_contains", reason: "测试" },
    { left: "床位费", right: "b-列", score: 0.9, matched_by: "edit_distance", reason: "测试" },
    { left: "床位费", right: "c-列", score: 0.7, matched_by: "edit_distance", reason: "测试" },
    { left: "诊察费", right: "m-列", score: 1, matched_by: "alias_exact", reason: "测试" },
    { left: "诊察费", right: "n-列", score: 1, matched_by: "alias_exact", reason: "测试" },
    { left: "诊察费", right: "o-列", score: 1, matched_by: "alias_exact", reason: "测试" },
    { left: "诊察费", right: "p-列", score: 1, matched_by: "alias_exact", reason: "测试" },
  ];
  const ranked = rankCandidates(list, 3);
  assert.equal(ranked.length, 6);
  assert.deepEqual(ranked.slice(0, 3).map((c) => c.right), ["m-列", "n-列", "o-列"], "高分优先，同为 1 分时按列名稳定排序");
  assert.deepEqual(ranked.slice(3).map((c) => c.right), ["b-列", "a-列", "z-列"], "床位费列按分数降序、同分按列名排序并截断到 3 条");
  assert.deepEqual(rankCandidates(list, 3), ranked, "重复调用结果一致");
});

// ---------------------------------------------------------------- 勾稽恒等式

/** 用 14 类分区名造底表行 + 金额合计行。 */
function reconcileRows(values: number[], totalOverride?: number): NormalizedRow[] {
  const rows = SETTLEMENT_CLASSES.map((name, i) => makeRow({
    metric: `${name}费(元)`,
    value: values[i] ?? 0,
    provenance: { ...makeRow().provenance, row_ref: `R${i + 4}`, col_ref: `C${i + 3}` },
  }));
  const sum = Math.round(values.reduce((acc, v) => acc + v, 0) * 100) / 100;
  rows.push(makeRow({ metric: "金额合计", value: totalOverride ?? sum }));
  return rows;
}

test("14 类分区数与规范 §1 逐项一致（不自造分区名）", () => {
  const expected = [
    "床位", "诊察", "检查", "化验", "治疗", "手术", "护理",
    "卫生材料", "西药", "中药饮片", "中成药", "一般诊疗", "挂号", "其他",
  ];
  assert.deepEqual([...SETTLEMENT_CLASSES], expected);
  assert.equal(SETTLEMENT_CLASSES.length, 14);
  assert.equal(new Set(SETTLEMENT_CLASSES).size, 14, "分区不得重复");
  assert.equal(BASELINE_ENTRIES.filter((e) => (SETTLEMENT_CLASSES as readonly string[]).includes(e.canonical)).length, 14);
});

test("R2 容差内通过：浮点尾差不误报", () => {
  const values = [100.1, 200.2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.02];
  const sum = Math.round(values.reduce((acc, v) => acc + v, 0) * 100) / 100;
  const result = reconcile(reconcileRows(values, sum + BALANCE_TOLERANCE));
  assert.equal(result.balanced, true);
  assert.ok(Math.abs(result.diff) <= BALANCE_TOLERANCE + 1e-9);
  assert.deepEqual(result.anomalies, []);
});

test("R2 超容差报错且差额可追：差额不塞进「其他」，不强行归平", () => {
  const values = [100, 200, 300, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 50];
  const otherBefore = 50;
  const rows = reconcileRows(values, 650.05);
  const result = reconcile(rows);

  assert.equal(result.balanced, false);
  assert.ok(Math.abs(result.diff - 0.05) < 1e-9, `差额应为 0.05，实际 ${result.diff}`);
  assert.equal(result.sum, 650);
  assert.equal(result.total, 650.05);
  assert.equal(result.classes["其他"], otherBefore, "差额不得归入「其他」");
  assert.equal(result.anomalies.length, 1);
  assert.equal(result.anomalies[0]?.kind, "balance_diff");
  assert.ok(Math.abs((result.anomalies[0]?.amount ?? 0) - 0.05) < 1e-9);
  assert.match(result.anomalies[0]?.reason ?? "", /不强行归平/);
  assert.match(result.anomalies[0]?.reason ?? "", /床位=100/);
});

test("R1 未映射抛 ERR_UNMAPPED_CLASS，列出列名与出现次数", () => {
  const rows = [
    makeRow({ metric: "药耗加成(元)" }),
    makeRow({ metric: "药耗加成(元)" }),
    makeRow({ metric: "科室收入" }),
  ];
  assert.throws(
    () => reconcile(rows),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_UNMAPPED_CLASS");
      assert.ok(isOpsError(error));
      const unmapped = error.detail.unmapped as Array<{ metric: string; count: number }>;
      assert.deepEqual(
        unmapped.map((u) => [u.metric, u.count]),
        [["药耗加成(元)", 2], ["科室收入", 1]],
      );
      return true;
    },
  );
});

test("负数冲红（红字）不误报", () => {
  const rows = [
    makeRow({ metric: "床位费", value: 100 }),
    makeRow({ metric: "床位费", value: -20 }),
    makeRow({ metric: "诊察费", value: 0 }),
    makeRow({ metric: "金额合计", value: 80 }),
  ];
  const result = reconcile(rows);
  assert.equal(result.balanced, true);
  assert.equal(result.classes["床位"], 80);
});

test("空分区补 0 且仍为 14 类；分区重复出现按同类聚合", () => {
  const only = reconcile(reconcileRows([17, ...Array.from({ length: 13 }, () => 0)]));
  assert.equal(Object.keys(only.classes).length, 14);
  assert.equal(only.classes["诊察"], 0);
  assert.equal(only.balanced, true);

  const duplicated = reconcile([
    makeRow({ metric: "床位费", value: 30 }),
    makeRow({ metric: "床位费(元)", value: 70 }),
    makeRow({ metric: "金额合计", value: 100 }),
  ]);
  assert.equal(duplicated.classes["床位"], 100);
  assert.equal(duplicated.balanced, true);
});

// ---------------------------------------------------------------- 判定内核既有行为

test("decide.ts 既有行为仍工作：四值互斥 + 同名不同义判 different", () => {
  const same = judgeHeader(parseHeader("床位费(元)"));
  const different = judgeHeaderText("科室业务收入(含药品)");
  const undecidable = judgeHeader(parseHeader("药耗加成(元)"));
  const rejected = rejectCell("ERR_EMPTY_CELL", "金额为空");

  assert.equal(same.verdict, "same");
  assert.equal(different.verdict, "different");
  assert.equal(undecidable.verdict, "undecidable");
  assert.equal(rejected.verdict, "reject");
  assert.equal(new Set([same.verdict, different.verdict, undecidable.verdict, rejected.verdict]).size, 4);
  assert.equal(different.need_human, true);
  assert.match(different.basis, /不归并/);
});
