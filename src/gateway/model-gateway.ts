/**
 * ModelGateway：业务层唯一的模型接入面。
 *
 * 协议只选 OpenAI-compatible。院内自建端点、本地模型与云服务共用同一配置面，
 * 业务层不碰任何厂商 SDK。所有凭据只从 env 读，不入库、不进日志、不进异常文案。
 * 结构化输出严格校验：任何失败都抛错，绝不静默回退成「判定为同口径」。
 */

import { createHash, randomUUID } from "node:crypto";

import { OpsError } from "../core/errors.ts";
import type { JudgeInput, ModelAudit, ModelGatewayPort } from "../core/ports.ts";
import { mapGatewayError } from "./errors.ts";

/** 模型结构化判定结果（ports.ts 引用本类型）。 */
export type JudgeVerdict = {
  same: boolean;
  reason: string;
  confidence: number;
};

/** 运行期配置：全部来自环境变量，长度与合法性在加载时校验。 */
export type ModelConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
};

const CONFIG_KEYS = {
  baseUrl: "MODEL_BASE_URL",
  apiKey: "MODEL_API_KEY",
  model: "MODEL_NAME",
  timeoutMs: "MODEL_TIMEOUT_MS",
} as const;

/** 保守默认超时：env 未给或给空串时使用。 */
const DEFAULT_TIMEOUT_MS = 20_000;

const CHAT_COMPLETIONS_PATH = "/chat/completions";

/** 请求侧 schema 的必填字段与形状（响应侧按同一组字段校验）。 */
export const VERDICT_REQUIRED_FIELDS = ["same", "reason", "confidence"] as const;

/**
 * 从 env 装载配置。只列缺的/非法的键名，绝不回显值。
 * 超时缺省用保守值；非法值（非数字、≤0、非有限）报 ERR_MODEL_CONFIG_MISSING。
 */
export function loadModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const read = (key: string): string | undefined => {
    const raw = env[key];
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  };

  const baseUrl = read(CONFIG_KEYS.baseUrl);
  const apiKey = read(CONFIG_KEYS.apiKey);
  const model = read(CONFIG_KEYS.model);
  const missing: string[] = [];
  const invalid: string[] = [];

  if (!baseUrl) missing.push(CONFIG_KEYS.baseUrl);
  if (!apiKey) missing.push(CONFIG_KEYS.apiKey);
  if (!model) missing.push(CONFIG_KEYS.model);

  if (baseUrl && !isValidBaseUrl(baseUrl)) invalid.push(CONFIG_KEYS.baseUrl);

  const rawTimeout = read(CONFIG_KEYS.timeoutMs);
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined) {
    const parsed = Number(rawTimeout);
    if (!Number.isFinite(parsed) || parsed <= 0) invalid.push(CONFIG_KEYS.timeoutMs);
    else timeoutMs = parsed;
  }

  const keys = [...missing, ...invalid];
  if (keys.length > 0) {
    const kind = missing.length > 0 ? "缺失" : "非法";
    throw new OpsError(
      "ERR_MODEL_CONFIG_MISSING",
      `模型配置${kind}：${keys.join("、")}（仅列键名，不回显值）`,
      { keys, missing, invalid },
    );
  }

  return { baseUrl: baseUrl!, apiKey: apiKey!, model: model!, timeoutMs };
}

/** base_url 必须是带主机的绝对 http(s) URL。 */
function isValidBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 只把列名 / 各 3 个取值样例 / 系统名送出去，不含任何患者可识别明细。 */
function buildUserContent(input: JudgeInput): string {
  return JSON.stringify({
    left: input.left,
    right: input.right,
    left_samples: input.leftSamples.slice(0, 3),
    right_samples: input.rightSamples.slice(0, 3),
    system: input.system,
  });
}

/** OpenAI-compatible 请求体：messages(system+user) + 结构化输出约束。 */
function buildRequestBody(config: ModelConfig, userContent: string): Record<string, unknown> {
  return {
    model: config.model,
    messages: [
      {
        role: "system",
        content:
          "你是院内报表口径归并助手。只判断两个列名是否同口径，按给定 JSON schema 输出 same/reason/confidence，不要输出多余文字，不要输出患者明细。",
      },
      { role: "user", content: userContent },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "column_verdict",
        strict: true,
        schema: {
          type: "object",
          properties: {
            same: { type: "boolean" },
            reason: { type: "string" },
            confidence: { type: "number", minimum: 0, maximum: 1 },
          },
          required: [...VERDICT_REQUIRED_FIELDS],
          additionalProperties: false,
        },
      },
    },
  };
}

/** schema 错误统一出口：带字段名与端点路径，不带响应体全文。 */
function schemaError(field: string, reason: string, status = 200): OpsError {
  return mapGatewayError(new Error(reason), {
    endpoint: CHAT_COMPLETIONS_PATH,
    status,
    code: "ERR_MODEL_SCHEMA",
    field,
    reason,
  });
}

/** 严格校验 verdict：三字段类型、confidence 0–1、无多余字段；不修补、不宽松解析。 */
function parseVerdict(content: string): JudgeVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw schemaError("content", "响应内容不是合法 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw schemaError("content", "响应内容不是对象");
  }
  const object = parsed as Record<string, unknown>;

  for (const field of VERDICT_REQUIRED_FIELDS) {
    if (!(field in object)) throw schemaError(field, "缺少必填字段");
  }
  for (const key of Object.keys(object)) {
    if (!(VERDICT_REQUIRED_FIELDS as readonly string[]).includes(key)) {
      throw schemaError(key, "存在多余字段");
    }
  }
  if (typeof object.same !== "boolean") throw schemaError("same", "same 必须是布尔值");
  if (typeof object.reason !== "string") throw schemaError("reason", "reason 必须是字符串");
  if (typeof object.confidence !== "number" || !Number.isFinite(object.confidence)) {
    throw schemaError("confidence", "confidence 必须是数值");
  }
  if (object.confidence < 0 || object.confidence > 1) {
    throw schemaError("confidence", "confidence 越界（应为 0–1）");
  }
  return { same: object.same, reason: object.reason, confidence: object.confidence };
}

/** 取 choices[0].message.content；路径不对或类型不对都算 schema 失败。 */
function extractContent(envelope: unknown): string | undefined {
  if (envelope === null || typeof envelope !== "object") return undefined;
  const choices = (envelope as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (first === null || typeof first !== "object") return undefined;
  const message = (first as Record<string, unknown>).message;
  if (message === null || typeof message !== "object") return undefined;
  const content = (message as Record<string, unknown>).content;
  return typeof content === "string" && content.length > 0 ? content : undefined;
}

/** token 用量：优先 total_tokens，退化到 prompt+completion；缺失或畸形记 0 并标 usage_missing。 */
function readTokenUsage(usage: unknown): { total: number; missing: boolean } {
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) {
    return { total: 0, missing: true };
  }
  const object = usage as Record<string, unknown>;
  const total = object.total_tokens;
  if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
    return { total, missing: false };
  }
  const prompt = object.prompt_tokens;
  const completion = object.completion_tokens;
  if (
    typeof prompt === "number" && Number.isFinite(prompt) && prompt >= 0 &&
    typeof completion === "number" && Number.isFinite(completion) && completion >= 0
  ) {
    return { total: prompt + completion, missing: false };
  }
  return { total: 0, missing: true };
}

/** 读响应体失败不应盖掉原始错误（超时/HTTP），失败时返回空串。 */
async function readTextSafely(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/** OpenAI-compatible 网关。fetchImpl 可注入本地协议替身，业务代码零改动。 */
export class HttpModelGateway implements ModelGatewayPort {
  private readonly config: ModelConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ModelConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  async judge(input: JudgeInput): Promise<{ verdict: JudgeVerdict; audit: ModelAudit }> {
    const started = Date.now();
    const userContent = buildUserContent(input);
    const requestBody = buildRequestBody(this.config, userContent);
    const inputHash = sha256(JSON.stringify(requestBody));
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}${CHAT_COMPLETIONS_PATH}`;
    const signal = AbortSignal.timeout(this.config.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal,
      });
    } catch (error) {
      throw mapGatewayError(error, { endpoint: CHAT_COMPLETIONS_PATH, signal, secret: this.config.apiKey });
    }

    if (signal.aborted) {
      throw mapGatewayError(new Error("timeout"), {
        endpoint: CHAT_COMPLETIONS_PATH,
        signal,
        secret: this.config.apiKey,
      });
    }

    const rawBody = await readTextSafely(response);
    if (!response.ok) {
      throw mapGatewayError(new Error("http error"), {
        endpoint: CHAT_COMPLETIONS_PATH,
        status: response.status,
        body: rawBody,
        signal,
        secret: this.config.apiKey,
      });
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawBody);
    } catch {
      throw mapGatewayError(new Error("invalid json"), {
        endpoint: CHAT_COMPLETIONS_PATH,
        status: response.status,
        body: rawBody,
        code: "ERR_MODEL_PARSE",
        secret: this.config.apiKey,
      });
    }

    const content = extractContent(envelope);
    if (content === undefined) {
      throw mapGatewayError(new Error("content missing"), {
        endpoint: CHAT_COMPLETIONS_PATH,
        status: response.status,
        code: "ERR_MODEL_SCHEMA",
        field: "content",
        secret: this.config.apiKey,
      });
    }

    const verdict = parseVerdict(content);
    const usage = readTokenUsage(
      envelope !== null && typeof envelope === "object"
        ? (envelope as Record<string, unknown>).usage
        : undefined,
    );
    const audit: ModelAudit = {
      request_id: randomUUID(),
      model: this.config.model,
      elapsed_ms: Date.now() - started,
      token_usage: usage.total,
      usage_missing: usage.missing,
      degraded: false,
      input_hash: inputHash,
      output_hash: sha256(content),
      verdict,
    };
    return { verdict, audit };
  }
}
