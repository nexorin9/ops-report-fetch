/**
 * ModelGateway 错误语义映射。
 *
 * 五类失败必须可区分：超时（可重试）、HTTP 失败（按状态处置）、响应体不可解析
 * （端点或代理返回了非 JSON）、schema 不过（提示词或模型的问题，不可重试）、
 * 服务不可达（走降级）。429 与 404 另作细分，不能和其他 HTTP 失败混为一谈。
 *
 * 所有错误统一带 category 字段，调用方按 code / category 分支，绝不按 message。
 * 错误信息只含端点路径与截断摘要，不含 api_key、不含响应体全文。
 */

import { OpsError, type ErrCode } from "../core/errors.ts";

/** 错误类别：基础五类互不相同，另加 429 限流与 404 端点缺失两个细分类。 */
export type GatewayErrorCategory =
  | "timeout"
  | "http"
  | "http_not_found"
  | "rate_limit"
  | "parse"
  | "schema"
  | "unreachable";

/** 稳定错误码 → 类别。五类基础错误的类别必须互不相同（下方模块级断言）。 */
export const ERROR_CATEGORY: Record<string, string> = {
  ERR_MODEL_TIMEOUT: "timeout",
  ERR_MODEL_HTTP: "http",
  ERR_MODEL_RATE_LIMIT: "rate_limit",
  ERR_MODEL_PARSE: "parse",
  ERR_MODEL_SCHEMA: "schema",
  ERR_MODEL_UNREACHABLE: "unreachable",
};

const BASE_CATEGORY_KEYS = [
  "ERR_MODEL_TIMEOUT",
  "ERR_MODEL_HTTP",
  "ERR_MODEL_PARSE",
  "ERR_MODEL_SCHEMA",
  "ERR_MODEL_UNREACHABLE",
] as const;

// 模块加载即断言：类别重复会让「可区分」契约失效，宁可启动失败也不静默降级。
const baseCategories = BASE_CATEGORY_KEYS.map((key) => ERROR_CATEGORY[key]);
if (new Set(baseCategories).size !== baseCategories.length) {
  throw new Error("ERROR_CATEGORY：五类基础错误的 category 必须互不相同");
}

/** 404 的细分类别（仍是 ERR_MODEL_HTTP，但处置与一般 HTTP 失败不同：端点/模型名有误）。 */
export const CATEGORY_NOT_FOUND = "http_not_found";

/** 映射上下文：端点路径必填；状态码、响应体片段、字段名按错误类型提供。 */
export type GatewayErrorContext = {
  /** 端点路径，如 /chat/completions（不含 host，避免泄漏部署细节） */
  endpoint: string;
  status?: number;
  /** 响应体原文，映射时只保留截断摘要 */
  body?: string;
  /** schema 不合规的字段名 */
  field?: string;
  /** 显式指定错误码（parse / schema 这类无状态语义的错误用） */
  code?: ErrCode;
  /** 一句可读原因，不能含凭据 */
  reason?: string;
  /** 当前 api_key：响应体若原样回显它，按字面剥除，绝不进错误文案 */
  secret?: string;
  signal?: AbortSignal;
};

/** 响应体摘要上限（字）。 */
const MAX_EXCERPT = 200;

/** 截断并脱敏响应体：剥掉 Bearer、常见凭据键与字面回显的 api_key，压平空白，最多 200 字。 */
export function excerptBody(body: unknown, secret?: string): string {
  if (typeof body !== "string" || body.length === 0) return "";
  let sanitized = body
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(api[_-]?key|access[_-]?token|token)\s*[:=]\s*["']?[^"'\s,&}]+/gi, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (typeof secret === "string" && secret.length > 0) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  return sanitized.length > MAX_EXCERPT ? `${sanitized.slice(0, MAX_EXCERPT)}…` : sanitized;
}

/** 错误对象里的 status（有些实现把 status 挂在异常上）。 */
function statusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

/** 超时特征：signal 已中止、异常名为 TimeoutError/AbortError、或报文含 timeout。 */
function isTimeoutLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown };
  if (candidate.name === "TimeoutError" || candidate.name === "AbortError" || candidate.code === "ETIMEDOUT") {
    return true;
  }
  return typeof candidate.message === "string" && /timeout|timed out|超时/i.test(candidate.message);
}

/** 不可达特征：fetch 层 TypeError、DNS/连接错误，或其 cause 命中这些特征。 */
function isUnreachableLike(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  if (candidate.name === "TypeError") return true;
  if (candidate.code === "ENOTFOUND" || candidate.code === "ECONNREFUSED" || candidate.code === "EAI_AGAIN") {
    return true;
  }
  if (typeof candidate.message === "string" && /fetch failed|network|socket hang up|getaddrinfo/i.test(candidate.message)) {
    return true;
  }
  if (candidate.cause !== null && typeof candidate.cause === "object") {
    const cause = candidate.cause as { code?: unknown; message?: unknown };
    if (cause.code === "ENOTFOUND" || cause.code === "ECONNREFUSED" || cause.code === "EAI_AGAIN") return true;
    if (typeof cause.message === "string" && /fetch failed|getaddrinfo|ECONNREFUSED/i.test(cause.message)) return true;
  }
  return false;
}

/** 选稳定错误码：显式码 > 已是模型码 > 状态码（429 单列） > 超时 > 不可达。 */
function pickCode(error: unknown, context: GatewayErrorContext, status?: number): ErrCode {
  if (context.code) return context.code;
  if (error instanceof OpsError && error.code.startsWith("ERR_MODEL_")) return error.code;
  if (typeof status === "number") {
    return status === 429 ? "ERR_MODEL_RATE_LIMIT" : "ERR_MODEL_HTTP";
  }
  if (isTimeoutLike(error, context.signal)) return "ERR_MODEL_TIMEOUT";
  return "ERR_MODEL_UNREACHABLE";
}

/** 类别：404 单独细分；其余按稳定码查表。 */
function categoryFor(code: ErrCode, status?: number): string {
  if (code === "ERR_MODEL_HTTP" && status === 404) return CATEGORY_NOT_FOUND;
  return ERROR_CATEGORY[code] ?? "unreachable";
}

function buildMessage(code: ErrCode, context: GatewayErrorContext, status?: number): string {
  const parts = [`POST ${context.endpoint}`];
  if (typeof status === "number") parts.push(`status=${status}`);
  if (context.field) parts.push(`field=${context.field}`);
  if (context.reason) parts.push(`reason=${context.reason}`);
  const excerpt = excerptBody(context.body, context.secret);
  if (excerpt) parts.push(`摘要=${excerpt}`);
  const where = parts.join(" · ");
  switch (code) {
    case "ERR_MODEL_TIMEOUT":
      return `模型请求超时：${where}`;
    case "ERR_MODEL_RATE_LIMIT":
      return `模型请求限流：${where}`;
    case "ERR_MODEL_HTTP":
      return `模型请求 HTTP 失败：${where}`;
    case "ERR_MODEL_PARSE":
      return `模型响应不可解析：${where}`;
    case "ERR_MODEL_SCHEMA":
      return `模型响应结构校验失败：${where}`;
    case "ERR_MODEL_UNREACHABLE":
      return `模型服务不可达：${where}`;
    default:
      return `模型请求失败：${where}`;
  }
}

/**
 * 把底层异常归一为带稳定码与 category 的 OpsError。
 * 不把原始 error.message 放进结果 —— 它可能带了请求头或凭据。
 */
export function mapGatewayError(error: unknown, context: GatewayErrorContext): OpsError {
  const status = context.status ?? statusOf(error);
  const code = pickCode(error, context, status);
  const detail: Record<string, unknown> = {
    category: categoryFor(code, status),
    endpoint: context.endpoint,
  };
  if (typeof status === "number") detail.status = status;
  if (context.field) detail.field = context.field;
  if (context.reason) detail.reason = context.reason;
  if (context.body !== undefined) detail.excerpt = excerptBody(context.body, context.secret);
  return new OpsError(code, buildMessage(code, context, status), detail);
}
