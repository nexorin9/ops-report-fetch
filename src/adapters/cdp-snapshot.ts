/**
 * 取数形态 S4：浏览器页面快照（可选形态）。
 *
 * 端点 / 字段规范见 spec.md §2：CDP over WebSocket，端点 $BROWSER_CDP_ENDPOINT。
 * 页面快照是给人看的文字，这里按表格区域切块重建逻辑表（列名 + 行值）。
 *
 * 铁律：元素匹配到多个或零个都报错并给定位点，**绝不静默取空** ——
 * 静默取空会让月度底表少一块却看不出来。DOM 改版 / 报表 id 变更 / 分页按钮改名
 * 一律 ERR_SNAPSHOT_STALE，并指出失效定位点。
 *
 * 本轮 CDP 传输层不绑定具体浏览器实现：测试通过 snapshotImpl 注入快照文本；
 * 正式路径需由取数专机提供快照拉取实现（未注入时显式报握手失败，不假装取到空集）。
 */

import { OpsError } from "../core/errors.ts";
import type { NormalizedRow, RejectedCell } from "../core/types.ts";
import { stampRow } from "../provenance/stamp.ts";
import { parseAmount } from "./xlsx-drop.ts";
import type { AdapterOutcome } from "./http-report.ts";

/** 默认快照超时（毫秒）。 */
const DEFAULT_CDP_TIMEOUT_MS = 20000;

export type CdpSnapshotInput = {
  period: string;
  systemId: string;
  reportId: string;
  sourceSystem: string;
  reportName: string;
  scriptId: string;
  scriptVersion: number;
  filter: Record<string, string>;
  filterDesc: string;
  fetchedAt: string;
  /** 缺省取 process.env.BROWSER_CDP_ENDPOINT */
  endpoint?: string;
  /** 超时毫秒数，缺省 20000 */
  timeoutMs?: number;
  /** 快照文本提供函数，仅测试数据层使用 */
  snapshotImpl?: CdpSnapshotImpl;
  /** 页面必须出现的标签（如分页按钮）；缺失即判失效 */
  pageLabels?: string[];
  /** 会话/握手/超时类失败是否降级为待取清单，缺省 false（显式抛错） */
  degradeOnUnavailable?: boolean;
};

export type CdpSnapshotContext = {
  endpoint: string;
  timeoutMs: number;
  label?: string;
};

export type CdpSnapshotImpl = (context: CdpSnapshotContext) => Promise<string>;

export type CdpSnapshotOutcome = AdapterOutcome & {
  /** S4 不可用时显式标记：该报表进待取清单，底表不写 0 */
  unavailable?: { code: string; reason: string };
};

/** 快照元素：角色 + 文本标签 + 行号，定位点始终可回指到快照文本。 */
type SnapshotElement = {
  role: string;
  label: string;
  depth: number;
  line: number;
};

type LocatedCell = { label: string; line: number };

type TableBlock = {
  label: string;
  line: number;
  headers: LocatedCell[];
  rows: LocatedCell[][];
};

/** 端点脱敏：只用于错误定位，不回显查询参数里的令牌。 */
function safeEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/token|key|secret|auth|password/i.test(key)) parsed.searchParams.set(key, "<已脱敏>");
    }
    return parsed.toString().slice(0, 200);
  } catch {
    return String(endpoint).slice(0, 200);
  }
}

/** 把底层快照错误映射为稳定码；已是 OpsError 的原样透传。 */
function classifyCdpError(error: unknown, endpoint: string): OpsError {
  if (error instanceof OpsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const detail = { endpoint, reason: message.slice(0, 200) };
  if (/timeout|timed ?out|超时/i.test(message)) {
    return new OpsError("ERR_CDP_TIMEOUT", `CDP 快照抓取超时：${message.slice(0, 120)}`, detail);
  }
  if (/handshake|websocket|upgrade/i.test(message)) {
    return new OpsError("ERR_CDP_HANDSHAKE", `CDP 握手失败：${message.slice(0, 120)}`, detail);
  }
  if (/session|会话|expired|失效|401|403/i.test(message)) {
    return new OpsError("ERR_CDP_SESSION_EXPIRED", `CDP 会话失效：${message.slice(0, 120)}`, detail);
  }
  return new OpsError("ERR_CDP_HANDSHAKE", `CDP 快照抓取失败：${message.slice(0, 120)}`, detail);
}

/** 给快照拉取套超时，避免永久挂起。 */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number, endpoint: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new OpsError("ERR_CDP_TIMEOUT", `CDP 快照抓取超时（超过 ${timeoutMs}ms）`, {
              endpoint,
              timeout_ms: timeoutMs,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 未注入快照实现时显式失败，不静默返回空文本。 */
async function defaultSnapshotImpl(context: CdpSnapshotContext): Promise<string> {
  throw new OpsError("ERR_CDP_HANDSHAKE", "未提供 CDP 快照实现，无法读取页面", {
    endpoint: safeEndpoint(context.endpoint),
  });
}

/** 解析无障碍快照文本的一行；支持 `- columnheader "科室编码" [ref=e3]` 形态。 */
function parseElement(rawLine: string, line: number): SnapshotElement | null {
  const expanded = rawLine.replace(/\t/g, "  ");
  const depth = expanded.length - expanded.trimStart().length;
  let body = expanded.trimStart();
  while (body.startsWith("- ")) body = body.slice(2).trimStart();
  if (body === "") return null;

  const match = body.match(/^([A-Za-z]+)(?:\s+"([^"]*)")?(?:\s+\[([^\]]*)\])?/);
  if (!match) return null;
  const role = (match[1] ?? "").toLowerCase();
  if (role === "") return null;
  return { role, label: match[2] ?? "", depth, line };
}

/** 把快照文本解析成按表格区域切块的结构；行号即定位点。 */
function parseSnapshot(text: string): { elements: SnapshotElement[]; tables: TableBlock[] } {
  const elements: SnapshotElement[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const element = parseElement(line, index + 1);
    if (element) elements.push(element);
  });

  const tables: TableBlock[] = [];
  let current: TableBlock | null = null;
  let pendingRow: LocatedCell[] | null = null;

  const closeRow = () => {
    if (current && pendingRow && pendingRow.length > 0) {
      current.rows.push(pendingRow);
    }
    pendingRow = null;
  };
  const closeTable = () => {
    closeRow();
    if (current) tables.push(current);
    current = null;
  };

  for (const element of elements) {
    if (element.role === "table") {
      closeTable();
      current = { label: element.label, line: element.line, headers: [], rows: [] };
      continue;
    }
    if (!current) continue;
    if (element.role === "columnheader") {
      closeRow();
      current.headers.push({ label: element.label, line: element.line });
      continue;
    }
    if (element.role === "row") {
      closeRow();
      pendingRow = [];
      continue;
    }
    if (element.role === "cell") {
      if (!pendingRow) pendingRow = [];
      pendingRow.push({ label: element.label, line: element.line });
      // 行边界只由 row 元素决定：列名可能比单元格少，按列数提前切行会丢数据。
      continue;
    }
    // rowgroup / heading / button 等只是行内上下文，不打断当前表格。
  }
  closeTable();
  return { elements, tables };
}

/** 列名补齐：缺的按位置占位并标注「列名未识别」，不静默丢列。 */
function normalizeHeaders(block: TableBlock, width: number): LocatedCell[] {
  const headers: LocatedCell[] = [];
  for (let index = 0; index < width; index += 1) {
    const header = block.headers[index];
    headers.push(
      header ?? {
        label: `列名未识别(C${index + 1})`,
        line: block.line,
      },
    );
  }
  return headers;
}

/** 元素定位：多个报歧义、零个报未找到，都不静默取空。 */
function locateColumn(
  headers: LocatedCell[],
  pattern: RegExp,
  seenLabels: string[],
  pageHint: string,
): LocatedCell {
  const candidates = headers.filter((header) => pattern.test(header.label));
  if (candidates.length > 1) {
    throw new OpsError("ERR_AMBIGUOUS_COLUMN", "页面列名匹配到多个元素，不猜：请人工确认定位点", {
      candidates: candidates.map((candidate) => `${candidate.label}@快照第${candidate.line}行`),
      page: pageHint,
    });
  }
  const found = candidates[0];
  if (!found) {
    throw new OpsError("ERR_ELEMENT_NOT_FOUND", "页面找不到目标元素，不按空集处理", {
      seen_labels: seenLabels.slice(0, 40),
      page: pageHint,
    });
  }
  return found;
}

/** 失效探测：报表 id 变更 / 必需标签缺失（分页按钮改名）/ 报表列消失。 */
function assertSnapshotFresh(
  input: CdpSnapshotInput,
  elements: SnapshotElement[],
  block: TableBlock,
  headers: LocatedCell[],
): void {
  for (const element of elements) {
    const matched = element.label.match(
      /(?:报表\s*ID|report[_-]?id)\s*[:：]?\s*([A-Za-z0-9_.-]+)/i,
    );
    if (!matched) continue;
    const found = matched[1] ?? "";
    if (found !== input.reportId) {
      throw new OpsError("ERR_SNAPSHOT_STALE", "报表 id 已变更，页面快照与取数计划不匹配", {
        report_id: input.reportId,
        found,
        locator: `快照第${element.line}行「${element.label}」`,
      });
    }
  }

  for (const label of input.pageLabels ?? []) {
    if (!elements.some((element) => element.label === label)) {
      throw new OpsError("ERR_SNAPSHOT_STALE", "分页按钮/页面标签改名或消失，快照已失效", {
        expected: label,
        seen_buttons: elements
          .filter((element) => element.role === "button")
          .map((element) => `${element.label}@快照第${element.line}行`),
        locator: `表格「${block.label}」@快照第${block.line}行`,
      });
    }
  }

  const metricColumns = headers.filter(
    (header) => !/科室编码|科室代码|dept_?code/i.test(header.label),
  );
  if (metricColumns.length === 0) {
    throw new OpsError("ERR_SNAPSHOT_STALE", "报表列消失，快照里已无可采信指标列", {
      locator: `表格「${block.label}」@快照第${block.line}行`,
      seen_headers: headers.map((header) => header.label),
    });
  }
}

/**
 * 读取页面快照：按表格切块重建 → 失效探测 → 元素定位 → 归一。
 * 严格实现：所有失败都显式抛稳定码错误。
 */
async function readCdpSnapshotStrict(input: CdpSnapshotInput): Promise<CdpSnapshotOutcome> {
  const endpoint = input.endpoint ?? process.env.BROWSER_CDP_ENDPOINT ?? "";
  if (endpoint === "") {
    throw new OpsError("ERR_MISSING_CREDENTIAL", "CDP 端点缺失，请设置环境变量：BROWSER_CDP_ENDPOINT", {
      missing_keys: ["BROWSER_CDP_ENDPOINT"],
    });
  }
  const safe = safeEndpoint(endpoint);
  const timeoutMs = input.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;

  let text: string;
  try {
    text = await withTimeout(
      (input.snapshotImpl ?? defaultSnapshotImpl)({ endpoint: safe, timeoutMs }),
      timeoutMs,
      safe,
    );
  } catch (error) {
    throw classifyCdpError(error, safe);
  }

  const { elements, tables } = parseSnapshot(text);
  const seenLabels = elements.map((element) => element.label).filter((label) => label !== "");
  if (tables.length === 0) {
    throw new OpsError("ERR_ELEMENT_NOT_FOUND", "快照里找不到表格区域，不按空集处理", {
      seen_labels: seenLabels.slice(0, 40),
      locator: "整页快照",
    });
  }

  const block = tables[0];
  if (!block) {
    throw new OpsError("ERR_ELEMENT_NOT_FOUND", "快照里找不到表格区域，不按空集处理", {
      seen_labels: seenLabels.slice(0, 40),
      locator: "整页快照",
    });
  }

  const width = Math.max(
    block.headers.length,
    ...block.rows.map((row) => row.length),
    0,
  );
  const headers = normalizeHeaders(block, width);
  assertSnapshotFresh(input, elements, block, headers);

  const deptColumn = locateColumn(
    headers,
    /科室编码|科室代码|科室号|dept_?code/i,
    headers.map((header) => header.label),
    `表格「${block.label}」@快照第${block.line}行`,
  );
  const deptIndex = headers.findIndex((header) => header.line === deptColumn.line && header.label === deptColumn.label);
  const deptPosition = deptIndex >= 0 ? deptIndex : 0;

  const rows: NormalizedRow[] = [];
  const rejected: RejectedCell[] = [];

  block.rows.forEach((cells, index) => {
    const rowRef = `R${index + 1}`;
    const deptCell = cells[deptPosition];
    const deptCode = (deptCell?.label ?? "").trim();
    const deptNameCell = cells.find((_cell, cellIndex) => {
      const header = headers[cellIndex];
      return header ? /科室名称|科室名|dept_?name/i.test(header.label) : false;
    });
    const deptName = (deptNameCell?.label ?? "").trim();

    if (deptCode === "") {
      rejected.push({
        code: "ERR_MISSING_DEPT_CODE",
        reason: `缺少科室编码：快照第 ${deptCell?.line ?? block.line} 行无科室编码列值，无法绑定 HIS 科室主数据`,
        row_ref: rowRef,
        col_ref: deptColumn.label,
        metric: deptColumn.label,
        dept_code: "",
        dept_name_raw: deptName,
      });
      return;
    }

    headers.forEach((header, headerIndex) => {
      if (headerIndex === deptPosition) return;
      if (/科室名称|科室名|dept_?name/i.test(header.label)) return;
      const cell = cells[headerIndex];
      const rawValue = (cell?.label ?? "").trim();
      const colRef = `C-${header.label}`;

      if (rawValue === "") {
        rejected.push({
          code: "ERR_EMPTY_CELL",
          reason: `单元格空值：快照第 ${cell?.line ?? block.line} 行「${header.label}」为空，按不填 0 处理`,
          row_ref: rowRef,
          col_ref: colRef,
          metric: header.label,
          dept_code: deptCode,
          dept_name_raw: deptName,
        });
        return;
      }

      let value: number;
      try {
        value = parseAmount(rawValue);
      } catch (error) {
        rejected.push({
          code: "ERR_PARSE_AMOUNT",
          reason: `金额不可解析：「${rawValue}」${error instanceof Error ? `（${error.message}）` : ""}`,
          row_ref: rowRef,
          col_ref: colRef,
          metric: header.label,
          dept_code: deptCode,
          dept_name_raw: deptName,
        });
        return;
      }

      rows.push({
        period: input.period,
        system_id: input.systemId,
        report_id: input.reportId,
        dept_code: deptCode,
        dept_name_raw: deptName,
        metric: header.label,
        value,
        unit: input.filter.unit ?? "CNY",
        filter: input.filter,
        provenance: stampRow({
          adapter: "cdp-snapshot",
          sourceSystem: input.sourceSystem,
          reportName: input.reportName,
          filterDesc: input.filterDesc,
          rowRef,
          colRef,
          fetchedAt: input.fetchedAt,
          scriptId: input.scriptId,
          scriptVersion: input.scriptVersion,
        }),
      });
    });
  });

  return { rows, rejected, pages: 1 };
}

function isUnavailable(error: unknown): error is OpsError {
  return (
    error instanceof OpsError &&
    (error.code === "ERR_CDP_SESSION_EXPIRED" ||
      error.code === "ERR_CDP_TIMEOUT" ||
      error.code === "ERR_CDP_HANDSHAKE")
  );
}

/**
 * 读取页面快照（对外入口）。
 * degradeOnUnavailable 打开时，会话/握手/超时类失败降级为待取清单；
 * 数据类错误（歧义 / 零匹配 / 快照失效）始终抛出，绝不静默吞掉。
 */
export async function readCdpSnapshot(input: CdpSnapshotInput): Promise<CdpSnapshotOutcome> {
  try {
    return await readCdpSnapshotStrict(input);
  } catch (error) {
    if (input.degradeOnUnavailable && isUnavailable(error)) {
      return {
        rows: [],
        rejected: [],
        pages: 0,
        unavailable: { code: error.code, reason: error.message },
      };
    }
    throw error;
  }
}

/** S4 不可用的降级入口：显式标记待取，底表不写 0。 */
export async function readCdpSnapshotOptional(
  input: CdpSnapshotInput,
): Promise<CdpSnapshotOutcome> {
  return readCdpSnapshot({ ...input, degradeOnUnavailable: true });
}
