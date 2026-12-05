/**
 * 稳定错误码表。
 *
 * 改写自源产品 `src/ego-errors.ts` 的 `EGO_ERROR_CODES` 契约，保留其核心约定：
 * 「The code is the durable contract; the wording can drift between builds.」
 * —— 调用方分支一律看 `code`，不看 `message`；错误文案只给人看，码才给程序看。
 *
 * 本轮先落地取数与判定主路径用到的码；后续任务（HTTP / DB / 台账 / 模型）按需追加，
 * 追加时只往 ERR_CODES 里加常量，不改已有码的含义。
 */

export const ERR_CODES = [
  // 批次计划
  "ERR_PLAN_INVALID",
  "ERR_PLAN_ITEM_MISSING_FIELD",
  "ERR_FILE_NOT_FOUND",
  "ERR_SHEET_NOT_FOUND",
  // 取数（文件投递形态）
  "ERR_ENCODING",
  "ERR_MISSING_COLUMN",
  "ERR_EMPTY_CELL",
  "ERR_PARSE_AMOUNT",
  "ERR_BAD_PERIOD",
  // 归一与判定
  "ERR_MISSING_PERIOD",
  "ERR_MISSING_DEPT_CODE",
  "ERR_MISSING_UNIT",
  "ERR_AMBIGUOUS_COLUMN",
  "ERR_UNMAPPED_CLASS",
  // 批次计划
  "ERR_EMPTY_REPORT",
  // 出站客户端（S1 / S5 共用）
  "ERR_HTTP_TIMEOUT",
  "ERR_HTTP_401",
  "ERR_HTTP_403",
  "ERR_HTTP_404",
  "ERR_HTTP_5XX",
  "ERR_MISSING_CREDENTIAL",
  // S2 只读视图
  "ERR_VIEW_COLUMN_RENAMED",
  "ERR_VIEW_NOT_FOUND",
  "ERR_NO_PERMISSION",
  "ERR_ENCODING_NOT_UTF8",
  "ERR_DB_CONNECT",
  "ERR_DB_AUTH",
  "ERR_DB_PERMISSION",
  "ERR_DB_TIMEOUT",
  // S4 页面快照
  "ERR_ELEMENT_NOT_FOUND",
  "ERR_SNAPSHOT_STALE",
  "ERR_CDP_SESSION_EXPIRED",
  "ERR_CDP_TIMEOUT",
  "ERR_CDP_HANDSHAKE",
  // 口径清单
  "ERR_MANIFEST_INVALID",
  "ERR_MANIFEST_MISSING_FIELD",
  "ERR_MANIFEST_VERSION_NOT_MONOTONIC",
  "ERR_MANIFEST_CONTAINS_CREDENTIAL",
  "ERR_MANIFEST_STALE_REF",
  "ERR_MANIFEST_UNKNOWN_ADAPTER",
  "ERR_MANIFEST_DUPLICATE_REPORT",
  "ERR_MANIFEST_TOOL_INCOMPLETE",
  // 失效探测
  "ERR_REPORT_RENAMED",
  "ERR_COLUMN_MISSING",
  "ERR_REPORT_GONE",
  // 科室主数据
  "ERR_AMBIGUOUS_DEPT",
  // 来源戳齐备度
  "ERR_PROVENANCE_INCOMPLETE",
  // 批次状态机与状态库
  "ERR_INVALID_TRANSITION",
  "ERR_STATE_DB_CORRUPT",
  // 台账写回 S5
  "ERR_LEDGER_NO_RECEIPT",
  "ERR_LEDGER_TIMEOUT",
  "ERR_LEDGER_401",
  "ERR_LEDGER_403",
  "ERR_LEDGER_404",
  "ERR_LEDGER_409",
  "ERR_LEDGER_5XX",
  "ERR_LEDGER_PARSE",
  "ERR_CONFIRM_REQUIRED",
  // ModelGateway
  "ERR_MODEL_CONFIG_MISSING",
  "ERR_MODEL_TIMEOUT",
  "ERR_MODEL_HTTP",
  "ERR_MODEL_PARSE",
  "ERR_MODEL_SCHEMA",
  "ERR_MODEL_UNREACHABLE",
  "ERR_MODEL_RATE_LIMIT",
  // 导出
  "ERR_EXPORT_WRITE",
  // 设计令牌
  "ERR_TOKEN_MISSING",
] as const;

export type ErrCode = (typeof ERR_CODES)[number];

/** 错误对象统一形状：code 是契约，message 是文案，detail 是定位点。 */
export class OpsError extends Error {
  readonly code: ErrCode;
  readonly detail: Record<string, unknown>;

  constructor(code: ErrCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "OpsError";
    this.code = code;
    this.detail = detail;
  }
}

export function isOpsError(error: unknown): error is OpsError {
  return error instanceof OpsError;
}

/** 取错误码；非 OpsError 一律按未知错误处理，不猜。 */
export function errorCode(error: unknown): ErrCode | "ERR_UNKNOWN" {
  return isOpsError(error) ? error.code : "ERR_UNKNOWN";
}

/** 错误信息只留可定位的字段，绝不回显凭据值。 */
export function describeError(error: unknown): string {
  if (!isOpsError(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  const detail = Object.entries(error.detail)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" · ");
  return detail ? `${error.code} · ${error.message} · ${detail}` : `${error.code} · ${error.message}`;
}
