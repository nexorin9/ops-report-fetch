/**
 * ModelGateway 与台账写回回归：全部用注入的本地协议替身，不实连网络。
 *
 * 守住的底线：配置缺失只列键名；结构化输出严格校验；五类错误可区分且绝不产生
 * same 判定；审计哈希可复算；降级不编造解释、不自动登记；台账幂等键与重试预算
 * 可观测；未人工确认不发任何 HTTP 请求。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { errorCode, isOpsError, type ErrCode } from "../src/core/errors.ts";
import type { JudgeInput, ModelAudit } from "../src/core/ports.ts";
import { LEDGER_FIELDS, assertConfirmed, registerLedger, type ConfirmationStoreLike, type LedgerInput } from "../src/export/ledger.ts";
import { CATEGORY_NOT_FOUND, ERROR_CATEGORY, mapGatewayError } from "../src/gateway/errors.ts";
import { degradeOnModelFailure, withAudit, type TraceRow } from "../src/gateway/degrade.ts";
import {
  HttpModelGateway,
  VERDICT_REQUIRED_FIELDS,
  loadModelConfig,
  type JudgeVerdict,
  type ModelConfig,
} from "../src/gateway/model-gateway.ts";

const BASE_URL = "http://model.local/v1";
const API_KEY = "sk-do-not-leak-9f2c";
const CONFIG: ModelConfig = { baseUrl: BASE_URL, apiKey: API_KEY, model: "verdict-model", timeoutMs: 5_000 };
const INPUT: JudgeInput = {
  left: "床位费(元)",
  right: "住院床位费",
  leftSamples: ["甲", "乙", "丙", "丁"],
  rightSamples: ["A", "B", "C", "D"],
  system: "his-ops",
};
const GOOD_VERDICT: JudgeVerdict = { same: true, reason: "两侧均指住院床位费", confidence: 0.92 };

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 包一层 OpenAI-compatible 响应；content 可为字符串或对象。 */
function completion(content: string | Record<string, unknown>, usage?: unknown, status = 200): Response {
  const payload = {
    choices: [{ message: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) } }],
    ...(usage === undefined ? {} : { usage }),
  };
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

type Call = { url: string; init: RequestInit };
function recordingFetch(respond: (call: number, url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl: typeof fetch = async (input, init) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return respond(calls.length, url, requestInit);
  };
  return { impl, calls };
}

function header(init: RequestInit, name: string): string {
  const headers = new Headers(init.headers);
  return headers.get(name) ?? "";
}

function expectCode(expected: ErrCode) {
  return (error: unknown): boolean => {
    assert.equal(errorCode(error), expected, `期望 ${expected}，实际 ${errorCode(error)}`);
    return true;
  };
}

// ── 配置面 ─────────────────────────────────────────────────────────────

test("配置缺 base_url：报 ERR_MODEL_CONFIG_MISSING 且只列键名", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_API_KEY: API_KEY, MODEL_NAME: "m" }),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_CONFIG_MISSING");
      assert.match((error as Error).message, /MODEL_BASE_URL/);
      assert.doesNotMatch((error as Error).message, /sk-do-not-leak/);
      return true;
    },
  );
});

test("配置缺 api_key：只列键名不回显值", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_BASE_URL: BASE_URL, MODEL_NAME: "m" }),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_CONFIG_MISSING");
      assert.match((error as Error).message, /MODEL_API_KEY/);
      return true;
    },
  );
});

test("配置缺 model：只列键名不回显值", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_BASE_URL: BASE_URL, MODEL_API_KEY: API_KEY }),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_CONFIG_MISSING");
      assert.match((error as Error).message, /MODEL_NAME/);
      return true;
    },
  );
});

test("配置 timeout 非法：报 ERR_MODEL_CONFIG_MISSING 并列出 MODEL_TIMEOUT_MS", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_BASE_URL: BASE_URL, MODEL_API_KEY: API_KEY, MODEL_NAME: "m", MODEL_TIMEOUT_MS: "abc" }),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_CONFIG_MISSING");
      assert.match((error as Error).message, /MODEL_TIMEOUT_MS/);
      return true;
    },
  );
});

test("配置 base_url 非法：拒绝非 http(s) 绝对地址", () => {
  assert.throws(
    () => loadModelConfig({ MODEL_BASE_URL: "not-a-url", MODEL_API_KEY: API_KEY, MODEL_NAME: "m" }),
    (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_CONFIG_MISSING");
      assert.match((error as Error).message, /MODEL_BASE_URL/);
      return true;
    },
  );
});

test("配置合法且 timeout 缺省时用保守默认值", () => {
  const config = loadModelConfig({ MODEL_BASE_URL: BASE_URL, MODEL_API_KEY: API_KEY, MODEL_NAME: "m" });
  assert.deepEqual(config, { baseUrl: BASE_URL, apiKey: API_KEY, model: "m", timeoutMs: 20_000 });
});

// ── 成功路径与协议形状 ──────────────────────────────────────────────────

test("成功路径：协议形状、鉴权、结构化 schema 与审计哈希全部可核对", async () => {
  const { impl, calls } = recordingFetch(() =>
    completion(GOOD_VERDICT, { total_tokens: 42, prompt_tokens: 30, completion_tokens: 12 }),
  );
  const gateway = new HttpModelGateway(CONFIG, impl);
  const { verdict, audit } = await gateway.judge(INPUT);

  assert.deepEqual(verdict, GOOD_VERDICT);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, `${BASE_URL}/chat/completions`);
  assert.equal(call.init.method, "POST");
  assert.equal(header(call.init, "Authorization"), `Bearer ${API_KEY}`);
  assert.equal(header(call.init, "Content-Type"), "application/json");

  const requestBody = JSON.parse(String(call.init.body)) as Record<string, unknown>;
  assert.equal(requestBody.model, CONFIG.model);
  const messages = requestBody.messages as Array<{ role: string; content: string }>;
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.role, "system");
  assert.equal(messages[1]!.role, "user");
  const userPayload = JSON.parse(messages[1]!.content) as Record<string, unknown>;
  assert.equal(userPayload.left, INPUT.left);
  assert.equal(userPayload.right, INPUT.right);
  assert.equal(userPayload.system, INPUT.system);
  assert.deepEqual(userPayload.left_samples, INPUT.leftSamples.slice(0, 3));
  assert.deepEqual(userPayload.right_samples, INPUT.rightSamples.slice(0, 3));
  assert.doesNotMatch(messages[1]!.content, /丁|D$/);

  const format = requestBody.response_format as {
    type: string;
    json_schema: { strict: boolean; schema: { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> } };
  };
  assert.equal(format.type, "json_schema");
  assert.equal(format.json_schema.strict, true);
  assert.deepEqual(format.json_schema.schema.required, [...VERDICT_REQUIRED_FIELDS]);
  assert.equal(format.json_schema.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(format.json_schema.schema.properties), [...VERDICT_REQUIRED_FIELDS]);

  assert.match(audit.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(audit.model, CONFIG.model);
  assert.ok(audit.elapsed_ms >= 0);
  assert.equal(audit.token_usage, 42);
  assert.equal(audit.usage_missing, false);
  assert.equal(audit.degraded, false);
  assert.deepEqual(audit.verdict, GOOD_VERDICT);
  assert.equal(audit.input_hash, sha256(JSON.stringify(requestBody)));
  assert.equal(audit.output_hash, sha256(JSON.stringify(GOOD_VERDICT)));
});

// ── 五类错误 + 429 + 404 ────────────────────────────────────────────────

test("超时：ERR_MODEL_TIMEOUT，category=timeout，含端点路径", async () => {
  const timeoutError = Object.assign(new Error("operation timed out"), { name: "TimeoutError" });
  const { impl } = recordingFetch(() => {
    throw timeoutError;
  });
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_TIMEOUT");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "timeout");
    assert.match((error as Error).message, /\/chat\/completions/);
    return true;
  });
});

test("非 2xx：ERR_MODEL_HTTP，category=http，消息含状态码", async () => {
  const { impl } = recordingFetch(() => new Response("internal error", { status: 500 }));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_HTTP");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "http");
    assert.match((error as Error).message, /status=500/);
    return true;
  });
});

test("响应不可解析：ERR_MODEL_PARSE，category=parse", async () => {
  const { impl } = recordingFetch(() => new Response("<html>proxy error</html>", { status: 200 }));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_PARSE");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "parse");
    return true;
  });
});

test("schema 不过：ERR_MODEL_SCHEMA，category=schema，带字段名", async () => {
  const { impl } = recordingFetch(() => completion("模型返回了散文而不是 JSON"));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_SCHEMA");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "schema");
    assert.equal((error as { detail: Record<string, unknown> }).detail.field, "content");
    return true;
  });
});

test("不可达：ERR_MODEL_UNREACHABLE，category=unreachable", async () => {
  const { impl } = recordingFetch(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_UNREACHABLE");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "unreachable");
    return true;
  });
});

test("429 单列 ERR_MODEL_RATE_LIMIT，category 与一般 HTTP 失败不同", async () => {
  const { impl } = recordingFetch(() => new Response("slow down", { status: 429 }));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_RATE_LIMIT");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, "rate_limit");
    assert.notEqual((error as { detail: Record<string, unknown> }).detail.category, ERROR_CATEGORY.ERR_MODEL_HTTP);
    return true;
  });
});

test("404 单列分类：ERR_MODEL_HTTP + http_not_found", async () => {
  const { impl } = recordingFetch(() => new Response("not found", { status: 404 }));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    assert.equal(errorCode(error), "ERR_MODEL_HTTP");
    assert.equal((error as { detail: Record<string, unknown> }).detail.category, CATEGORY_NOT_FOUND);
    assert.match((error as Error).message, /status=404/);
    return true;
  });
});

test("五类基础 category 互不相同，ERROR_CATEGORY 映射齐全", () => {
  const categories = [
    ERROR_CATEGORY.ERR_MODEL_TIMEOUT,
    ERROR_CATEGORY.ERR_MODEL_HTTP,
    ERROR_CATEGORY.ERR_MODEL_PARSE,
    ERROR_CATEGORY.ERR_MODEL_SCHEMA,
    ERROR_CATEGORY.ERR_MODEL_UNREACHABLE,
  ];
  assert.equal(new Set(categories).size, 5);
  assert.equal(ERROR_CATEGORY.ERR_MODEL_RATE_LIMIT, "rate_limit");
});

test("mapGatewayError 对已带模型码的 OpsError 保持码不变", () => {
  const error = mapGatewayError(new Error("boom"), {
    endpoint: "/chat/completions",
    status: 200,
    code: "ERR_MODEL_SCHEMA",
    field: "same",
  });
  assert.equal(error.code, "ERR_MODEL_SCHEMA");
  assert.equal(error.detail.category, "schema");
  assert.equal(error.detail.field, "same");
  assert.ok(isOpsError(error));
});

test("错误文案不含 api_key；响应体摘要截断到 200 字以内", async () => {
  const longBody = `${API_KEY} `.repeat(60);
  const { impl } = recordingFetch(() => new Response(longBody, { status: 500 }));
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
    const message = (error as Error).message;
    const excerpt = String((error as { detail: Record<string, unknown> }).detail.excerpt ?? "");
    assert.doesNotMatch(message, new RegExp(API_KEY));
    assert.doesNotMatch(excerpt, new RegExp(API_KEY));
    assert.ok(excerpt.length <= 201, `摘要长度 ${excerpt.length} 超限`);
    assert.match(message, /\/chat\/completions/);
    return true;
  });
});

test("任何错误路径都不产生 same 判定（judge 只抛错不返回 verdict）", async () => {
  const failures: Array<() => Promise<Response>> = [
    () => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    },
    () => Promise.resolve(new Response("{}", { status: 503 })),
    () => Promise.resolve(new Response("not json", { status: 200 })),
    () => Promise.resolve(completion("plain text")),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const fail of failures) {
    const { impl } = recordingFetch(() => fail());
    let returned = false;
    await assert.rejects(
      new HttpModelGateway(CONFIG, impl).judge(INPUT).then(() => {
        returned = true;
      }),
      (error: unknown) => {
        assert.notEqual(errorCode(error), "ERR_UNKNOWN");
        return true;
      },
    );
    assert.equal(returned, false, "错误路径不得返回任何判定");
  }
});

// ── schema 严格校验（≥6 用例） ─────────────────────────────────────────

const SCHEMA_CASES: Array<{ name: string; content: string; field: string }> = [
  { name: "缺 same", content: '{"reason":"x","confidence":0.8}', field: "same" },
  { name: "缺 reason", content: '{"same":true,"confidence":0.8}', field: "reason" },
  { name: "confidence 非数值", content: '{"same":true,"reason":"x","confidence":"0.8"}', field: "confidence" },
  { name: "confidence 越界", content: '{"same":true,"reason":"x","confidence":1.5}', field: "confidence" },
  { name: "多余字段", content: '{"same":true,"reason":"x","confidence":0.5,"extra":1}', field: "extra" },
  { name: "非 JSON", content: "NOT_JSON", field: "content" },
  { name: "same 非布尔", content: '{"same":"yes","reason":"x","confidence":0.5}', field: "same" },
];

for (const item of SCHEMA_CASES) {
  test(`schema 校验：${item.name} 抛 ERR_MODEL_SCHEMA 且带字段名 ${item.field}`, async () => {
    const { impl } = recordingFetch(() => completion(item.content));
    await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), (error: unknown) => {
      assert.equal(errorCode(error), "ERR_MODEL_SCHEMA");
      assert.equal((error as { detail: Record<string, unknown> }).detail.field, item.field);
      assert.match((error as Error).message, new RegExp(item.field));
      return true;
    });
  });
}

// ── token usage 兼容 ────────────────────────────────────────────────────

test("usage 缺失：token_usage=0 且 usage_missing=true", async () => {
  const { impl } = recordingFetch(() => completion(GOOD_VERDICT));
  const { audit } = await new HttpModelGateway(CONFIG, impl).judge(INPUT);
  assert.equal(audit.token_usage, 0);
  assert.equal(audit.usage_missing, true);
});

test("usage 畸形：字符串与负数都不猜，记 0 并 usage_missing=true", async () => {
  for (const usage of ["oops", { total_tokens: -1 }, null]) {
    const { impl } = recordingFetch(() => completion(GOOD_VERDICT, usage));
    const { audit } = await new HttpModelGateway(CONFIG, impl).judge(INPUT);
    assert.equal(audit.token_usage, 0);
    assert.equal(audit.usage_missing, true);
  }
});

test("usage 回退：prompt_tokens + completion_tokens 相加", async () => {
  const { impl } = recordingFetch(() => completion(GOOD_VERDICT, { prompt_tokens: 20, completion_tokens: 7 }));
  const { audit } = await new HttpModelGateway(CONFIG, impl).judge(INPUT);
  assert.equal(audit.token_usage, 27);
  assert.equal(audit.usage_missing, false);
});

// ── 降级与留痕 ──────────────────────────────────────────────────────────

test("降级：模型不可达时只出规则候选，解释草稿留空、批次 partial、不自动登记", async () => {
  const { impl, calls } = recordingFetch(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(new HttpModelGateway(CONFIG, impl).judge(INPUT), expectCode("ERR_MODEL_UNREACHABLE"));
  const outcome = degradeOnModelFailure(new Error("unreachable"));
  assert.deepEqual(outcome, { degraded: true, explanationDraft: "", batchState: "partial" });
  assert.equal(outcome.explanationDraft, "");
  // 只有一次模型调用，没有第二次台账登记请求。
  assert.equal(calls.length, 1);
});

test("withAudit：审计元数据逐项写入取数留痕，且不改原数组", () => {
  const audit: ModelAudit = {
    request_id: "req-1",
    model: "verdict-model",
    elapsed_ms: 123,
    token_usage: 42,
    usage_missing: false,
    degraded: true,
    input_hash: "a".repeat(64),
    output_hash: "b".repeat(64),
    verdict: GOOD_VERDICT,
  };
  const before: TraceRow[] = [];
  const rows = withAudit(audit, before);
  assert.equal(before.length, 0);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.request_id, "req-1");
  assert.equal(row.model, "verdict-model");
  assert.equal(row.elapsed_ms, 123);
  assert.equal(row.token_usage, 42);
  assert.equal(row.usage_missing, false);
  assert.equal(row.degraded, true);
  assert.equal(row.input_hash, "a".repeat(64));
  assert.equal(row.output_hash, "b".repeat(64));
  assert.deepEqual(row.verdict, GOOD_VERDICT);
  assert.equal(row.same, true);
  assert.equal(row.confidence, 0.92);
  assert.equal(row.reason, GOOD_VERDICT.reason);
});

test("withAudit：usage 缺失与畸形都记 0 + usage_missing，判定畸形不伪造", () => {
  const malformed = {
    request_id: "req-2",
    model: "m",
    elapsed_ms: Number.NaN,
    token_usage: Number.NaN,
    usage_missing: false,
    degraded: false,
    input_hash: "",
    output_hash: "",
    verdict: { same: "yes", reason: "x", confidence: 2 },
  } as unknown as ModelAudit;
  const row = withAudit(malformed, [])[0]!;
  assert.equal(row.token_usage, 0);
  assert.equal(row.usage_missing, true);
  assert.equal(row.elapsed_ms, 0);
  assert.equal(row.verdict, null);
  assert.equal(row.same, null);
  assert.equal(row.confidence, null);
});

// ── 台账写回 ────────────────────────────────────────────────────────────

const LEDGER_TOKEN = "ledger-secret-77aa";
const LEDGER_BASE = "http://ledger.local";

function ledgerInput(overrides: Partial<LedgerInput> = {}): LedgerInput {
  return {
    batch: "2026-10",
    period: "2026-10",
    systemId: "his-ops",
    reportId: "dept-income",
    scriptId: "his-ops.dept-income",
    scriptVersion: 3,
    rowCount: 83,
    ledgerRef: "trace-2026-10",
    idempotencyKey: "idem-key-001",
    baseUrl: LEDGER_BASE,
    token: LEDGER_TOKEN,
    maxRetries: 0,
    totalBudgetMs: 0,
    ...overrides,
  };
}

function ledgerFetch(status: number, body: unknown) {
  return recordingFetch(() =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

test("台账字段名与顺序被锁定", () => {
  assert.deepEqual([...LEDGER_FIELDS], [
    "period", "system_id", "report_id", "purpose", "script_id", "script_version", "row_count", "ledger_ref",
  ]);
});

test("正常登记：返回 receipt_no，请求头与请求体符合协议", async () => {
  const { impl, calls } = ledgerFetch(200, { receipt_no: "R-2026-10-001" });
  const result = await registerLedger(ledgerInput({ fetchImpl: impl }));
  assert.deepEqual(result, { receipt_no: "R-2026-10-001", retries: 0, retryMs: 0 });
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, `${LEDGER_BASE}/api/v1/ops-collections`);
  assert.equal(call.init.method, "POST");
  assert.equal(header(call.init, "Authorization"), `Bearer ${LEDGER_TOKEN}`);
  assert.equal(header(call.init, "Idempotency-Key"), "idem-key-001");
  const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), [...LEDGER_FIELDS]);
  assert.equal(body.purpose, "经营分析");
  assert.equal(body.row_count, 83);
});

test("响应缺 receipt_no：ERR_LEDGER_NO_RECEIPT，不把空值当成功", async () => {
  const { impl } = ledgerFetch(200, { ok: true });
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl })), expectCode("ERR_LEDGER_NO_RECEIPT"));
});

const STATUS_CASES: Array<{ status: number; code: ErrCode }> = [
  { status: 401, code: "ERR_LEDGER_401" },
  { status: 403, code: "ERR_LEDGER_403" },
  { status: 404, code: "ERR_LEDGER_404" },
  { status: 409, code: "ERR_LEDGER_409" },
  { status: 500, code: "ERR_LEDGER_5XX" },
  { status: 503, code: "ERR_LEDGER_5XX" },
];

for (const item of STATUS_CASES) {
  test(`台账状态 ${item.status} → ${item.code}`, async () => {
    const { impl, calls } = ledgerFetch(item.status, { message: "denied" });
    await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl })), expectCode(item.code));
    assert.equal(calls.length, 1);
  });
}

test("台账超时：ERR_LEDGER_TIMEOUT", async () => {
  const { impl } = recordingFetch(() => {
    throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
  });
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl })), expectCode("ERR_LEDGER_TIMEOUT"));
});

test("台账响应不可解析：ERR_LEDGER_PARSE", async () => {
  const { impl } = ledgerFetch(200, "garbage");
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl })), expectCode("ERR_LEDGER_PARSE"));
});

test("令牌只出现在请求头一次，不进任何异常文案或 detail", async () => {
  const { impl } = ledgerFetch(500, `echo token=${LEDGER_TOKEN}`);
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl })), (error: unknown) => {
    assert.doesNotMatch((error as Error).message, new RegExp(LEDGER_TOKEN));
    assert.doesNotMatch(JSON.stringify((error as { detail: unknown }).detail), new RegExp(LEDGER_TOKEN));
    return true;
  });
  // 用成功路径核对：令牌在请求头出现恰好一次。
  const okFetch = ledgerFetch(200, { receipt_no: "R-1" });
  await registerLedger(ledgerInput({ fetchImpl: okFetch.impl }));
  const headersJson = JSON.stringify(okFetch.calls[0]!.init.headers);
  assert.equal(headersJson.split(LEDGER_TOKEN).length - 1, 1);
});

// ── 重试语义 ────────────────────────────────────────────────────────────

test("连续 5xx 后成功：重试 1 次、退避可观测、幂等键不变、登记计数 1", async () => {
  const { impl, calls } = recordingFetch((call) =>
    call === 1
      ? new Response("busy", { status: 503 })
      : new Response(JSON.stringify({ receipt_no: "R-retry" }), { status: 200 }),
  );
  const delays: number[] = [];
  const result = await registerLedger(ledgerInput({
    fetchImpl: impl,
    maxRetries: 3,
    totalBudgetMs: 5_000,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    randomImpl: () => 0.5,
  }));
  assert.deepEqual(result, { receipt_no: "R-retry", retries: 1, retryMs: 50 });
  assert.deepEqual(delays, [50]);
  assert.equal(calls.length, 2);
  assert.equal(header(calls[0]!.init, "Idempotency-Key"), header(calls[1]!.init, "Idempotency-Key"));
  assert.equal(String(calls[0]!.init.body), String(calls[1]!.init.body));
});

test("5xx 超过次数上限：停止重试并报 ERR_LEDGER_5XX", async () => {
  const { impl, calls } = ledgerFetch(500, "boom");
  const delays: number[] = [];
  await assert.rejects(
    registerLedger(ledgerInput({
      fetchImpl: impl,
      maxRetries: 2,
      totalBudgetMs: 5_000,
      sleepImpl: async (ms) => {
        delays.push(ms);
      },
      randomImpl: () => 0.5,
    })),
    expectCode("ERR_LEDGER_5XX"),
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [50, 100]);
});

test("退避预算耗尽：首次 5xx 后即停止，不再等待", async () => {
  const { impl, calls } = ledgerFetch(500, "boom");
  let slept = false;
  await assert.rejects(
    registerLedger(ledgerInput({
      fetchImpl: impl,
      maxRetries: 5,
      totalBudgetMs: 10,
      sleepImpl: async () => {
        slept = true;
      },
      randomImpl: () => 0,
    })),
    expectCode("ERR_LEDGER_5XX"),
  );
  assert.equal(calls.length, 1);
  assert.equal(slept, false);
});

test("4xx 与 409 都不重试：retries 计数为 0（只发一次请求）", async () => {
  for (const status of [400, 401, 403, 404, 409]) {
    const { impl, calls } = ledgerFetch(status, "bad request");
    await assert.rejects(
      registerLedger(ledgerInput({
        fetchImpl: impl,
        maxRetries: 5,
        totalBudgetMs: 5_000,
        sleepImpl: async () => {},
      })),
      expectCode(status === 409 ? "ERR_LEDGER_409" : status === 401 ? "ERR_LEDGER_401" : status === 403 ? "ERR_LEDGER_403" : status === 404 ? "ERR_LEDGER_404" : "ERR_LEDGER_5XX"),
    );
    assert.equal(calls.length, 1, `status=${status} 不应重试`);
  }
});

test("登记失败不改写传入的批次状态", async () => {
  const { impl } = ledgerFetch(500, "boom");
  const state = { status: "running", resumed: false };
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl, state })), expectCode("ERR_LEDGER_5XX"));
  assert.deepEqual(state, { status: "running", resumed: false });
});

// ── 人工确认闸门 ────────────────────────────────────────────────────────

test("未确认登记被拒，且 fetchImpl 调用次数为 0", async () => {
  const store: ConfirmationStoreLike = { hasConfirmation: () => false };
  const { impl, calls } = ledgerFetch(200, { receipt_no: "R-1" });
  assert.throws(() => assertConfirmed(store, "2026-10"), expectCode("ERR_CONFIRM_REQUIRED"));
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl, storeLike: store })), expectCode("ERR_CONFIRM_REQUIRED"));
  assert.equal(calls.length, 0);
});

test("部分确认：只登记已确认 report，请求体行数按已确认范围裁剪", async () => {
  const store: ConfirmationStoreLike = {
    hasConfirmation: (_batch, scope) => scope === "dept-income",
  };
  assert.doesNotThrow(() => assertConfirmed(store, "2026-10", "dept-income"));
  assert.throws(() => assertConfirmed(store, "2026-10", "other-report"), expectCode("ERR_CONFIRM_REQUIRED"));

  const { impl, calls } = ledgerFetch(200, { receipt_no: "R-partial" });
  await registerLedger(ledgerInput({
    fetchImpl: impl,
    storeLike: store,
    scope: "dept-income",
    reportId: "dept-income",
    rowCount: 12,
  }));
  assert.equal(calls.length, 1);
  const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
  assert.equal(body.report_id, "dept-income");
  assert.equal(body.row_count, 12);

  const { impl: rejectedImpl, calls: rejectedCalls } = ledgerFetch(200, { receipt_no: "R-bad" });
  await assert.rejects(
    registerLedger(ledgerInput({
      fetchImpl: rejectedImpl,
      storeLike: store,
      scope: "other-report",
      reportId: "other-report",
    })),
    expectCode("ERR_CONFIRM_REQUIRED"),
  );
  assert.equal(rejectedCalls.length, 0);
});

test("确认撤回后 hasConfirmation 返回 false，登记立即被拒", async () => {
  let confirmed = true;
  const store: ConfirmationStoreLike = { hasConfirmation: () => confirmed };
  assert.doesNotThrow(() => assertConfirmed(store, "2026-10"));
  confirmed = false;
  assert.throws(() => assertConfirmed(store, "2026-10"), expectCode("ERR_CONFIRM_REQUIRED"));
  const { impl, calls } = ledgerFetch(200, { receipt_no: "R-1" });
  await assert.rejects(registerLedger(ledgerInput({ fetchImpl: impl, storeLike: store })), expectCode("ERR_CONFIRM_REQUIRED"));
  assert.equal(calls.length, 0);
});

test("凭据只从 env 读：未显式传 baseUrl/token 时走 env", async () => {
  const originalBase = process.env.OPS_LEDGER_BASE_URL;
  const originalToken = process.env.OPS_LEDGER_TOKEN;
  process.env.OPS_LEDGER_BASE_URL = LEDGER_BASE;
  process.env.OPS_LEDGER_TOKEN = LEDGER_TOKEN;
  try {
    const { impl, calls } = ledgerFetch(200, { receipt_no: "R-env" });
    const result = await registerLedger(ledgerInput({ fetchImpl: impl, baseUrl: undefined, token: undefined }));
    assert.equal(result.receipt_no, "R-env");
    assert.equal(header(calls[0]!.init, "Authorization"), `Bearer ${LEDGER_TOKEN}`);
  } finally {
    if (originalBase === undefined) delete process.env.OPS_LEDGER_BASE_URL;
    else process.env.OPS_LEDGER_BASE_URL = originalBase;
    if (originalToken === undefined) delete process.env.OPS_LEDGER_TOKEN;
    else process.env.OPS_LEDGER_TOKEN = originalToken;
  }
});
