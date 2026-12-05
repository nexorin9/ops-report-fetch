/**
 * 口径清单校验器：口径受版本控制的守门人。
 *
 * 校验对象是清单本身，不读磁盘、不碰取数路径。五类不合规各有稳定码：
 *   必填字段缺失        ERR_MANIFEST_MISSING_FIELD
 *   同 tool 版本回退    ERR_MANIFEST_VERSION_NOT_MONOTONIC
 *   清单内出现凭据      ERR_MANIFEST_CONTAINS_CREDENTIAL
 *   残留一次性定位点    ERR_MANIFEST_STALE_REF
 *   adapter 未注册      ERR_MANIFEST_UNKNOWN_ADAPTER
 * 额外的重复报表 id 用 ERR_MANIFEST_DUPLICATE_REPORT，同样只给码与路径。
 *
 * 安全纪律：凭据命中只给行号，**绝不回显凭据原文**；issue 形状固定为
 * { code, path, line? }，连 message 字段都不留，杜绝从错误信息里泄漏。
 */

import type { ErrCode } from "../core/errors.ts";
import type { Manifest } from "./manifest.ts";

/** 一条不合规记录。line 指清单规范化 JSON 文本里的行号（1 基）。 */
export type ValidationIssue = {
  code: ErrCode;
  path: string;
  line?: number;
};

export type ValidationResult = {
  ok: boolean;
  issues: ValidationIssue[];
};

/** 已注册的取数形态，与 core/types.ts 的 AdapterName 同源，此处保留字符串集合便于运行时判白名单。 */
const ALLOWED_ADAPTERS = new Set<string>(["http-report", "sql-view", "xlsx-drop", "cdp-snapshot"]);

/** 已知凭据位名 + 通用凭据词。只匹配键名，不把命中值带进结果。 */
const CREDENTIAL_KEY_RE =
  /"(?:REPORT_SYS_PASSWORD|HIS_DB_PASSWORD|OPS_LEDGER_TOKEN|MODEL_API_KEY|[A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)"\s*:\s*"/i;

/** 疑似明文密钥：常见服务前缀或长高熵串。同样只判定，不留存原文。 */
const SECRET_VALUE_RE =
  /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)|"[A-Za-z0-9+/=_-]{28,}"/;

/** 一次性会话定位点：口径清单不该引用这类会漂移的 ref。 */
const STALE_REF_RE = /\[ref\s*=\s*\d+\]/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * 校验清单。previous 给定时同时做版本单调比对（整体版本 + 同 tool id 版本）。
 *
 * 清单可能是外部投进来的脏 JSON，函数内部全程按 unknown 防御，不信任静态类型。
 */
export function validateManifest(manifest: Manifest, previous?: Manifest): ValidationResult {
  const issues: ValidationIssue[] = [];
  const root: Record<string, unknown> = isRecord(manifest) ? manifest : {};
  const text = JSON.stringify(manifest, null, 2);
  const lines = text.split("\n");

  /** 在规范化文本里找字段第一次出现的行号，给 issue 定位用。 */
  const findLine = (needle: string): number | undefined => {
    const index = lines.findIndex((line) => line.includes(needle));
    return index >= 0 ? index + 1 : undefined;
  };

  const add = (code: ErrCode, path: string, needle?: string): void => {
    const line = needle === undefined ? undefined : findLine(needle);
    const issue: ValidationIssue = line === undefined ? { code, path } : { code, path, line };
    issues.push(issue);
  };

  /** 必填字段：缺失或类型不符都归到 ERR_MANIFEST_MISSING_FIELD。 */
  const requireField = (
    obj: Record<string, unknown> | null,
    key: string,
    path: string,
    predicate: (value: unknown) => boolean,
  ): unknown => {
    if (obj === null || !hasOwn(obj, key)) {
      add("ERR_MANIFEST_MISSING_FIELD", path, `"${key}"`);
      return undefined;
    }
    const value = obj[key];
    if (!predicate(value)) {
      add("ERR_MANIFEST_MISSING_FIELD", path, `"${key}"`);
      return undefined;
    }
    return value;
  };

  const isNonEmptyString = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  const isString = (value: unknown): boolean => typeof value === "string";
  const isArray = (value: unknown): boolean => Array.isArray(value);
  const isInteger = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value);
  const isObject = (value: unknown): boolean => isRecord(value);
  const isBool = (value: unknown): boolean => typeof value === "boolean";

  // ---- 1. 顶层必填 ----
  if (!isRecord(manifest)) {
    add("ERR_MANIFEST_MISSING_FIELD", "$");
  }
  requireField(root, "systemId", "systemId", isNonEmptyString);
  requireField(root, "domains", "domains", isArray);
  requireField(root, "reports", "reports", isArray);
  requireField(root, "tools", "tools", isArray);
  requireField(root, "version", "version", isInteger);

  // notes 是类型的一部分：出现就必须是字符串数组；清单缺失时不额外报错（必填清单以 spec 五项为准）。
  if (hasOwn(root, "notes") && !isArray(root["notes"])) {
    add("ERR_MANIFEST_MISSING_FIELD", "notes", '"notes"');
  }

  const reportsRaw = root["reports"];
  const reports = Array.isArray(reportsRaw) ? reportsRaw : [];
  const toolsRaw = root["tools"];
  const tools = Array.isArray(toolsRaw) ? toolsRaw : [];

  // ---- 2. reports 子字段 + 报表 id 重复 ----
  const seenReportIds = new Set<string>();
  for (const [index, raw] of reports.entries()) {
    const base = `reports[${index}]`;
    const obj = isRecord(raw) ? raw : null;
    if (obj === null) {
      add("ERR_MANIFEST_MISSING_FIELD", base, '"reports"');
      continue;
    }
    const id = requireField(obj, "id", `${base}.id`, isNonEmptyString);
    requireField(obj, "name", `${base}.name`, isNonEmptyString);
    requireField(obj, "adapter", `${base}.adapter`, isNonEmptyString);
    requireField(obj, "desc", `${base}.desc`, isString);
    requireField(obj, "effective_from", `${base}.effective_from`, isString);
    requireField(obj, "effective_to", `${base}.effective_to`, isString);

    for (const optional of ["confirmed_by", "confirmed_at", "last_success_at"] as const) {
      if (hasOwn(obj, optional) && obj[optional] !== undefined && !isString(obj[optional])) {
        add("ERR_MANIFEST_MISSING_FIELD", `${base}.${optional}`, `"${optional}"`);
      }
    }
    if (hasOwn(obj, "args") && obj["args"] !== undefined && !isObject(obj["args"])) {
      add("ERR_MANIFEST_MISSING_FIELD", `${base}.args`, '"args"');
    }
    if (hasOwn(obj, "returns") && obj["returns"] !== undefined && !isArray(obj["returns"])) {
      add("ERR_MANIFEST_MISSING_FIELD", `${base}.returns`, '"returns"');
    }

    if (typeof id === "string") {
      if (seenReportIds.has(id)) {
        add("ERR_MANIFEST_DUPLICATE_REPORT", `${base}.id`, `"${id}"`);
      }
      seenReportIds.add(id);
    }
  }

  // ---- 3. tools 子字段（args / returns 是脚本签名的必备部分）----
  for (const [index, raw] of tools.entries()) {
    const base = `tools[${index}]`;
    const obj = isRecord(raw) ? raw : null;
    if (obj === null) {
      add("ERR_MANIFEST_MISSING_FIELD", base, '"tools"');
      continue;
    }
    requireField(obj, "id", `${base}.id`, isNonEmptyString);
    requireField(obj, "version", `${base}.version`, isInteger);
    requireField(obj, "args", `${base}.args`, isObject);
    requireField(obj, "returns", `${base}.returns`, isArray);
    requireField(obj, "adapter", `${base}.adapter`, isNonEmptyString);

    // args 里每个参数声明的 type / required 也要齐。
    const args = obj["args"];
    if (isRecord(args)) {
      for (const [key, rawArg] of Object.entries(args)) {
        const argPath = `${base}.args.${key}`;
        const argObj = isRecord(rawArg) ? rawArg : null;
        if (argObj === null) {
          add("ERR_MANIFEST_MISSING_FIELD", argPath, `"${key}"`);
          continue;
        }
        requireField(argObj, "type", `${argPath}.type`, isNonEmptyString);
        requireField(argObj, "required", `${argPath}.required`, isBool);
        if (hasOwn(argObj, "default") && argObj["default"] !== undefined && !isString(argObj["default"])) {
          add("ERR_MANIFEST_MISSING_FIELD", `${argPath}.default`, '"default"');
        }
      }
    }
  }

  // ---- 4. 版本单调（与上一版比对）----
  if (previous !== undefined) {
    const prevVersion = (previous as unknown as Record<string, unknown>)["version"];
    const nextVersion = root["version"];
    if (isInteger(prevVersion) && isInteger(nextVersion) && (nextVersion as number) < (prevVersion as number)) {
      add("ERR_MANIFEST_VERSION_NOT_MONOTONIC", "version", '"version"');
    }

    const prevToolsRaw = (previous as unknown as Record<string, unknown>)["tools"];
    const prevTools = Array.isArray(prevToolsRaw) ? prevToolsRaw : [];
    const versionByToolId = new Map<string, number>();
    for (const raw of prevTools) {
      if (!isRecord(raw)) continue;
      const id = raw["id"];
      const version = raw["version"];
      if (typeof id === "string" && isInteger(version)) versionByToolId.set(id, version as number);
    }
    for (const [index, raw] of tools.entries()) {
      if (!isRecord(raw)) continue;
      const id = raw["id"];
      const version = raw["version"];
      if (typeof id !== "string" || !isInteger(version)) continue;
      const oldVersion = versionByToolId.get(id);
      if (oldVersion !== undefined && (version as number) < oldVersion) {
        add("ERR_MANIFEST_VERSION_NOT_MONOTONIC", `tools[${index}].version`, `"${id}"`);
      }
    }
  }

  // ---- 5. adapter 白名单 ----
  for (const [index, raw] of reports.entries()) {
    if (!isRecord(raw)) continue;
    const adapter = raw["adapter"];
    if (typeof adapter === "string" && !ALLOWED_ADAPTERS.has(adapter)) {
      add("ERR_MANIFEST_UNKNOWN_ADAPTER", `reports[${index}].adapter`, `"${adapter}"`);
    }
  }
  for (const [index, raw] of tools.entries()) {
    if (!isRecord(raw)) continue;
    const adapter = raw["adapter"];
    if (typeof adapter === "string" && !ALLOWED_ADAPTERS.has(adapter)) {
      add("ERR_MANIFEST_UNKNOWN_ADAPTER", `tools[${index}].adapter`, `"${adapter}"`);
    }
  }

  // ---- 6. 凭据扫描：按行判定，命中只记行号 ----
  const credentialLines = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (CREDENTIAL_KEY_RE.test(line) || SECRET_VALUE_RE.test(line)) credentialLines.add(index + 1);
  }
  for (const line of credentialLines) {
    issues.push({ code: "ERR_MANIFEST_CONTAINS_CREDENTIAL", path: "credentials", line });
  }

  // ---- 7. 残留定位点扫描 ----
  for (const [index, line] of lines.entries()) {
    STALE_REF_RE.lastIndex = 0;
    if (STALE_REF_RE.test(line)) {
      issues.push({ code: "ERR_MANIFEST_STALE_REF", path: "$", line: index + 1 });
    }
  }

  return { ok: issues.length === 0, issues };
}
