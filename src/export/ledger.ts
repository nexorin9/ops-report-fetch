/**
 * 台账写回 S5：本产品唯一的真实写路径。
 *
 * POST {baseUrl}/api/v1/ops-collections，Bearer + Idempotency-Key。
 * 凭据只从 env 读（或测试注入），只出现在请求头，绝不入库、入清单、入日志、入异常。
 * 登记前必须过人工确认闸门；未确认不发任何 HTTP 请求。
 */

import { OpsError, type ErrCode } from "../core/errors.ts";

/** 请求体字段名与顺序：测试锁定，顺序变动即视为协议破坏。 */
export const LEDGER_FIELDS = [
  "period",
  "system_id",
  "report_id",
  "purpose",
  "script_id",
  "script_version",
  "row_count",
  "ledger_ref",
] as const;

const LEDGER_PATH = "/api/v1/ops-collections";
const PURPOSE = "经营分析" as const;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_TOTAL_BUDGET_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const BASE_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 2_000;

/** 确认记录的存在性查询端口（具体实现由调用方写状态库）。 */
export type ConfirmationStoreLike = {
  hasConfirmation(batch: string, scope?: string): boolean;
};

export type LedgerInput = {
  baseUrl?: string;
  token?: string;
  batch: string;
  period: string;
  systemId: string;
  reportId: string;
  purpose?: "经营分析";
  scriptId: string;
  scriptVersion: number;
  rowCount: number;
  ledgerRef: string;
  idempotencyKey: string;
  /** 本地协议替身；不传则用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 退避等待替身；测试可注入空实现 */
  sleepImpl?: (ms: number) => Promise<void>;
  /** 首次尝试之外的重试次数上限 */
  maxRetries?: number;
  /** 退避累计时长上限（毫秒） */
  totalBudgetMs?: number;
  /** 单次请求超时（毫秒） */
  timeoutMs?: number;
  /** 抖动随机数替身，默认 Math.random */
  randomImpl?: () => number;
  /** 提供时登记前自动过人工确认闸门 */
  storeLike?: ConfirmationStoreLike;
  /** 确认范围（指定 report 时传 reportId；不传表示全批确认） */
  scope?: string;
  /** 调用方传入的批次状态：本模块绝不修改它 */
  state?: Record<string, unknown>;
};

export type LedgerReceipt = {
  receipt_no: string;
  retries: number;
  retryMs: number;
};

/** 人工确认闸门：无对应确认记录直接拒绝；每次调用重新查，撤回后立即失效。 */
export function assertConfirmed(storeLike: ConfirmationStoreLike, batch: string, scope?: string): void {
  let confirmed = false;
  try {
    confirmed = typeof storeLike?.hasConfirmation === "function" &&
      storeLike.hasConfirmation(batch, scope) === true;
  } catch {
    confirmed = false;
  }
  if (!confirmed) {
    throw new OpsError(
      "ERR_CONFIRM_REQUIRED",
      `台账登记被拒：批次 ${batch} 尚无人工确认（范围=${scope ?? "全部"}），须人工确认后手动登记`,
      { batch, scope: scope ?? "全部" },
    );
  }
}

/** 错误出口：端点路径必带，令牌绝不进 message / detail。 */
function ledgerError(
  code: Extract<ErrCode, `ERR_LEDGER_${string}`>,
  reason: string,
  detail: Record<string, unknown> = {},
): OpsError {
  return new OpsError(code, `台账登记失败：${reason} · POST ${LEDGER_PATH}`, {
    endpoint: LEDGER_PATH,
    ...detail,
  });
}

/** 按 LEDGER_FIELDS 顺序装配请求体（purpose 固定，不受入参影响）。 */
function buildBody(input: LedgerInput): Record<string, string | number> {
  const values: Record<(typeof LEDGER_FIELDS)[number], string | number> = {
    period: input.period,
    system_id: input.systemId,
    report_id: input.reportId,
    purpose: PURPOSE,
    script_id: input.scriptId,
    script_version: input.scriptVersion,
    row_count: input.rowCount,
    ledger_ref: input.ledgerRef,
  };
  const body: Record<string, string | number> = {};
  for (const field of LEDGER_FIELDS) body[field] = values[field];
  return body;
}

/** 非空字符串入参，否则视为未提供。 */
function provided(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function statusCode(status: number): Extract<ErrCode, `ERR_LEDGER_${string}`> {
  switch (status) {
    case 401:
      return "ERR_LEDGER_401";
    case 403:
      return "ERR_LEDGER_403";
    case 404:
      return "ERR_LEDGER_404";
    case 409:
      return "ERR_LEDGER_409";
    default:
      return "ERR_LEDGER_5XX";
  }
}

/** 兼容只实现 json() 的轻量替身；失败返回空串由上层按 PARSE / NO_RECEIPT 处置。 */
async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === "function") {
    try {
      return await response.text();
    } catch {
      // 读失败：继续尝试 json()，仍失败则由上层报错
    }
  }
  if (typeof response.json === "function") {
    try {
      return JSON.stringify(await response.json());
    } catch {
      // 无法解析：返回空串
    }
  }
  return "";
}

/** 异常名，不含 message：message 可能带请求头等敏感信息。 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** 超时特征：signal 中止、TimeoutError/AbortError、或报文含 timeout。 */
function isTimeoutError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown };
  if (candidate.name === "TimeoutError" || candidate.name === "AbortError" || candidate.code === "ETIMEDOUT") {
    return true;
  }
  return typeof candidate.message === "string" && /timeout|timed out|超时/i.test(candidate.message);
}

type AttemptResult =
  | { ok: true; receipt_no: string }
  | { ok: false; error: OpsError; retryable: boolean };

/** 指数退避 + 抖动：50ms 起，每次翻倍，上限 2s，抖动 0.8–1.2 倍。 */
function backoffDelay(attemptIndex: number, random: () => number): number {
  const exponential = Math.min(BASE_BACKOFF_MS * 2 ** attemptIndex, MAX_BACKOFF_MS);
  const jitter = 0.8 + Math.min(Math.max(random(), 0), 1) * 0.4;
  return Math.round(exponential * jitter);
}

/**
 * 登记台账：先过确认闸门，再 POST；仅 5xx 与网络错误/超时重试，4xx（含 409）不重试。
 * 重试全程复用同一幂等键与同一请求体；不改传入的 state。
 */
export async function registerLedger(input: LedgerInput): Promise<LedgerReceipt> {
  if (input.storeLike) assertConfirmed(input.storeLike, input.batch, input.scope);

  const baseUrl = provided(input.baseUrl) ?? provided(process.env.OPS_LEDGER_BASE_URL);
  const token = provided(input.token) ?? provided(process.env.OPS_LEDGER_TOKEN);
  if (!baseUrl || !token) {
    const keys: string[] = [];
    if (!baseUrl) keys.push("OPS_LEDGER_BASE_URL");
    if (!token) keys.push("OPS_LEDGER_TOKEN");
    throw new OpsError("ERR_MISSING_CREDENTIAL", `台账凭据缺失：${keys.join("、")}（仅列键名，不回显值）`, {
      keys,
    });
  }

  const url = `${baseUrl.replace(/\/+$/, "")}${LEDGER_PATH}`;
  const body = JSON.stringify(buildBody(input));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    "Idempotency-Key": input.idempotencyKey,
  };
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleepImpl = input.sleepImpl ?? (async (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = input.randomImpl ?? Math.random;
  const maxRetries = Number.isInteger(input.maxRetries) && input.maxRetries! >= 0
    ? input.maxRetries!
    : DEFAULT_MAX_RETRIES;
  const budget = typeof input.totalBudgetMs === "number" && Number.isFinite(input.totalBudgetMs) &&
    input.totalBudgetMs >= 0 ? input.totalBudgetMs : DEFAULT_TOTAL_BUDGET_MS;
  const timeoutMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0 ? input.timeoutMs : DEFAULT_TIMEOUT_MS;

  let retries = 0;
  let retryMs = 0;

  for (;;) {
    const signal = AbortSignal.timeout(timeoutMs);
    let attempt: AttemptResult;
    try {
      const response: Response = await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal,
      });
      const text = await readResponseText(response);
      if (signal.aborted) {
        attempt = {
          ok: false,
          error: ledgerError("ERR_LEDGER_TIMEOUT", "请求超时", { retryable: true }),
          retryable: true,
        };
      } else if (!response.ok) {
        const code = statusCode(response.status);
        attempt = {
          ok: false,
          error: ledgerError(code, `status=${response.status}`, { status: response.status }),
          retryable: response.status >= 500,
        };
      } else {
        let parsed: unknown;
        let parseFailed = false;
        try {
          parsed = JSON.parse(text);
        } catch {
          parseFailed = true;
        }
        if (parseFailed) {
          attempt = {
            ok: false,
            error: ledgerError("ERR_LEDGER_PARSE", "响应不可解析", { status: response.status }),
            retryable: false,
          };
        } else {
          const receipt = parsed !== null && typeof parsed === "object"
            ? (parsed as Record<string, unknown>).receipt_no
            : undefined;
          if (typeof receipt !== "string" || receipt.trim() === "") {
            attempt = {
              ok: false,
              error: ledgerError("ERR_LEDGER_NO_RECEIPT", "响应缺 receipt_no", { status: response.status }),
              retryable: false,
            };
          } else {
            attempt = { ok: true, receipt_no: receipt };
          }
        }
      }
    } catch (error) {
      // 超时单列；其余 fetch 层网络错误按 5xx 处理并计入退避预算。
      const timeout = isTimeoutError(error, signal);
      attempt = {
        ok: false,
        error: timeout
          ? ledgerError("ERR_LEDGER_TIMEOUT", "请求超时", { retryable: true })
          : ledgerError("ERR_LEDGER_5XX", `网络错误：${errorName(error)}`, { retryable: true }),
        retryable: true,
      };
    }

    if (attempt.ok) return { receipt_no: attempt.receipt_no, retries, retryMs };

    if (!attempt.retryable || retries >= maxRetries) throw attempt.error;
    const delay = backoffDelay(retries, random);
    if (retryMs + delay > budget) throw attempt.error;
    await sleepImpl(delay);
    retries += 1;
    retryMs += delay;
  }
}
