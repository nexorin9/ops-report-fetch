/**
 * 口径清单自描述：从 manifest 生成《口径清单.md》与脚本签名速查表。
 *
 * 经办交接时看这一份文档就知道「这个数怎么取、参数是什么、上次确认是什么时候」，
 * 不必去问人。章节顺序固定：systemId → 报表 → 参数，末尾附脚本签名速查表。
 *
 * 生成稳定性：默认不写生成时刻行，同一份 manifest 两次生成逐字一致；
 * 只有显式传入 generatedAt 才多出一行「生成时刻」，便于按需要留痕。
 */

import type { Manifest, ManifestReport, ManifestTool } from "./manifest.ts";

/** 未确认时的统一标注，测试与交接都按这个字面量识别。 */
export const UNCONFIRMED = "未确认";

/** 签名表四列表头：参数名 / 类型 / 必填 / 默认值。 */
const SIGNATURE_HEADER = "| 参数名 | 类型 | 必填 | 默认值 |";
const SIGNATURE_DIVIDER = "| --- | --- | --- | --- |";

function requireYesNo(required: boolean): string {
  return required ? "是" : "否";
}

function defaultValue(value: string | undefined): string {
  return value === undefined || value === "" ? "—" : value;
}

/** 报表对应的脚本：优先 `<systemId>.<reportId>`，兼容 id 直接等于报表 id 的写法。 */
function findTool(manifest: Manifest, report: ManifestReport): ManifestTool | undefined {
  const byQualifiedId = manifest.tools.find((tool) => tool.id === `${manifest.systemId}.${report.id}`);
  if (byQualifiedId !== undefined) return byQualifiedId;
  return manifest.tools.find((tool) => tool.id === report.id);
}

/** 脚本签名表：固定四列，按参数名稳定排序，便于逐字比对。 */
function signatureTable(tool: ManifestTool | undefined): string[] {
  if (tool === undefined) return ["（未关联取数脚本，无参数签名）"];
  const lines = [SIGNATURE_HEADER, SIGNATURE_DIVIDER];
  const names = Object.keys(tool.args).sort();
  if (names.length === 0) lines.push("| （无参数） | — | — | — |");
  for (const name of names) {
    const arg = tool.args[name];
    if (arg === undefined) continue;
    lines.push(`| ${name} | ${arg.type} | ${requireYesNo(arg.required)} | ${defaultValue(arg.default)} |`);
  }
  return lines;
}

/** 一张报表的说明块。 */
function renderReport(manifest: Manifest, report: ManifestReport): string[] {
  const tool = findTool(manifest, report);
  const filterEntries = report.args ? Object.entries(report.args).sort(([a], [b]) => a.localeCompare(b)) : [];
  const filterDesc = filterEntries.length > 0 ? filterEntries.map(([key, value]) => `${key}=${value}`).join("；") : "（无）";
  const returns = report.returns ?? tool?.returns ?? [];
  const returnsDesc = returns.length > 0 ? returns.join("、") : "（未标注）";
  const effectiveTo = report.effective_to === "" ? "至今" : report.effective_to;

  const lines: string[] = [
    `### 报表 ${report.id} · ${report.name}`,
    "",
    `- 口径说明：${report.desc === "" ? "（未填写）" : report.desc}`,
    `- 取数形态（adapter）：${report.adapter}`,
    `- 筛选项：${filterDesc}`,
    `- 生效期间：${report.effective_from} ~ ${effectiveTo}`,
    `- 脚本版本：${tool === undefined ? UNCONFIRMED : `v${tool.version}`}`,
    `- 返回字段：${returnsDesc}`,
    `- 确认人（confirmed_by）：${report.confirmed_by && report.confirmed_by !== "" ? report.confirmed_by : UNCONFIRMED}`,
    `- 确认时间（confirmed_at）：${report.confirmed_at && report.confirmed_at !== "" ? report.confirmed_at : UNCONFIRMED}`,
    "",
    "#### 参数",
    "",
    ...signatureTable(tool),
    "",
  ];
  return lines;
}

/**
 * 生成《口径清单.md》全文。
 *
 * @param manifest 口径清单
 * @param pendingCount 顶部展示的待确认候选条数
 * @param generatedAt 可选生成时刻；不传则不输出该行，保证两次生成逐字一致
 */
export function explainManifest(manifest: Manifest, pendingCount: number, generatedAt?: string): string {
  const lines: string[] = [
    `# 口径清单（${manifest.systemId}）`,
    "",
    `- 清单版本：v${manifest.version}`,
    `- 待确认条数：${pendingCount}`,
    "- 本清单由取数口径自描述生成，复核前不得作为对外报送数。",
  ];
  if (generatedAt !== undefined && generatedAt !== "") lines.push(`- 生成时刻：${generatedAt}`);

  lines.push("", `## 系统 ${manifest.systemId}`, "");
  lines.push(`- 报表域：${manifest.domains.length > 0 ? manifest.domains.join("、") : "（无）"}`);
  lines.push(`- 口径备注：${manifest.notes.length > 0 ? manifest.notes.join("；") : "（无）"}`);
  lines.push("");

  for (const report of manifest.reports) {
    lines.push(...renderReport(manifest, report));
  }

  lines.push("## 脚本签名速查表", "");
  for (const tool of manifest.tools) {
    lines.push(`### ${tool.id}（adapter: ${tool.adapter}，版本 v${tool.version}）`, "");
    lines.push(...signatureTable(tool));
    lines.push("");
    lines.push(`返回字段：${tool.returns.length > 0 ? tool.returns.join("、") : "（未标注）"}`);
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
