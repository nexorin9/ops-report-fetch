/**
 * 统一出站客户端：S1 报表查询与 S5 台账写回共用。
 *
 * 改写自源产品 `src/http.ts` 的 `serverFetch` —— 默认 20 秒超时、非 2xx 显式抛错。
 * 本产品把「错误是契约」落得更实：任何可预期失败都抛 OpsError（稳定码），
 * 且错误体**只留状态码 + 截断摘要**，绝不回显响应体全文或 Authorization 值。
 *
 * 调用方一律看 `code` 分支，不看 `message`（见 src/core/errors.ts 顶部约定）。
 */

import { OpsError } from "./errors.ts";
import type { ErrCode } from "./errors.ts";

/** 默认出站超时（毫秒）。 */
export const DEFAULT_HTTP_TIMEOUT_MS = 20000;
/** 错误摘要最长字数。 */
const EXCERPT_LIMIT = 200;

export type HttpClientOptions = {
  /** 超时毫秒数，缺省 20000 */
  timeoutMs?: number;
  /** fetch 替身，仅用于测试注入；正式路径走全局 fetch */
  fetchImpl?: typeof fetch;
};

/** 把 URL 里的凭据位抹掉，只用于定位，不用于重试拼接。 */
function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/token|key|secret|password|passwd|pwd|auth|签名/i.test(key)) {
        parsed.searchParams.set(key, "<已脱敏>");
      }
    }
    return parsed.toString().slice(0, EXCERPT_LIMIT);
  } catch {
    return String(url).slice(0, EXCERPT_LIMIT);
  }
}

/** 从响应体摘要里抹掉凭据片段，避免把服务端回显的 Authorization 带给调用方。 */
function redactExcerpt(text: string): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const masked = flat
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <已脱敏>")
    .replace(/(Authorization|authorization|access[_-]?token|api[_-]?key|password|passwd|pwd|口令|密码|令牌)(["']?\s*[:=]\s*["']?)([^"',}\s]+)/gi, "$1$2<已脱敏>");
  return masked.length > EXCERPT_LIMIT ? `${masked.slice(0, EXCERPT_LIMIT)}…` : masked;
}

/**
 * HTTP 状态码 → 稳定错误码（供台账写回模块复用）。
 *
 * 码表里没有泛化的 4xx 码，因此「其他 4xx」与 5xx 一并落到 ERR_HTTP_5XX，
 * 由 message/detail 里的状态码区分具体情形，不另造码。
 */
export function mapHttpStatus(status: number, url: string): OpsError {
  const target = safeUrl(url);
  if (status === 401) {
    return new OpsError("ERR_HTTP_401", `HTTP 401 未授权：${target}`, { status, url: target });
  }
  if (status === 403) {
    return new OpsError("ERR_HTTP_403", `HTTP 403 禁止访问：${target}`, { status, url: target });
  }
  if (status === 404) {
    return new OpsError("ERR_HTTP_404", `HTTP 404 资源不存在：${target}`, { status, url: target });
  }
  return new OpsError("ERR_HTTP_5XX", `HTTP ${status} 非预期响应：${target}`, {
    status,
    url: target,
  });
}

/** 把错误体的截断摘要并入已有状态码错误，保持 code 不变。 */
function withExcerpt(base: OpsError, excerpt: string): OpsError {
  if (excerpt === "") return base;
  return new OpsError(base.code, `${base.message} · 摘要：${excerpt}`, {
    ...base.detail,
    excerpt,
  });
}

/** 合并调用方 signal 与超时 signal，两者谁先 abort 都生效。 */
function mergeSignal(signal: AbortSignal | null | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  const controller = new AbortController();
  signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  timeoutSignal.addEventListener("abort", () => controller.abort(timeoutSignal.reason), {
    once: true,
  });
  return controller.signal;
}

/** 识别超时：AbortSignal.timeout 抛 TimeoutError；部分运行时给 AbortError + 超时文案。 */
function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  return error.name === "AbortError" && /timeout|超时/i.test(error.message);
}

/**
 * 出站请求：超时与非 2xx 一律显式抛稳定码错误，不返回半截响应。
 */
export async function httpRequest(
  url: string,
  init: RequestInit,
  options?: HttpClientOptions,
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const target = safeUrl(url);
  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  let response: Response;

  try {
    response = await doFetch(url, {
      ...init,
      signal: mergeSignal(init.signal, timeoutMs),
    });
  } catch (error) {
    if (isTimeout(error)) {
      throw new OpsError("ERR_HTTP_TIMEOUT", `HTTP 请求超时（${timeoutMs}ms）：${target}`, {
        url: target,
        timeout_ms: timeoutMs,
      });
    }
    throw error;
  }

  if (!response.ok) {
    let excerpt = "";
    try {
      excerpt = redactExcerpt(await response.text());
    } catch {
      excerpt = "";
    }
    throw withExcerpt(mapHttpStatus(response.status, url), excerpt);
  }

  return response;
}

/** 判定一个错误码是否属于出站客户端（供台账等模块归类）。 */
export function isHttpClientError(code: ErrCode | string): boolean {
  return (
    code === "ERR_HTTP_TIMEOUT" ||
    code === "ERR_HTTP_401" ||
    code === "ERR_HTTP_403" ||
    code === "ERR_HTTP_404" ||
    code === "ERR_HTTP_5XX"
  );
}
