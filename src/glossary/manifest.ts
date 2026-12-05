/**
 * 口径清单（manifest）的 schema、读写与版本语义。
 *
 * 清单是「下月沿用上版口径」的物理载体：每个系统一个 `systems/<systemId>/manifest.json`，
 * 进 Git、升版留痕、脚本与报表的对应关系可审。本模块只负责三件事：
 *   1. 定义清单形状（type）；
 *   2. 读时做严格类型校验，坏清单当场拒绝，不把脏数据带进判定；
 *   3. 写时原子落盘（临时文件 → 改名），中断不留半个 JSON。
 *
 * 更细的治理校验（凭据 / 残留定位点 / adapter 白名单 / 同 tool 版本回退）在 validate.ts；
 * 失效探测在 check.ts；自描述在 explain.ts。四者都只依赖本文件导出的类型。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { OpsError } from "../core/errors.ts";
import type { AdapterName } from "../core/types.ts";

/** 取数脚本的单个入参声明。 */
export type ManifestToolArg = {
  /** 参数类型（如 string / number / boolean） */
  type: string;
  /** 是否必填 */
  required: boolean;
  /** 缺省值；未声明表示无默认值 */
  default?: string;
};

/** 清单里的一个取数脚本。version 随口径调整升版，口径未变则版本不动。 */
export type ManifestTool = {
  /** 脚本 id，约定为 `<systemId>.<reportId>` */
  id: string;
  /** 脚本版本，非负整数 */
  version: number;
  /** 入参声明表 */
  args: Record<string, ManifestToolArg>;
  /** 返回字段名列表 */
  returns: string[];
  /** 该脚本使用的取数形态 */
  adapter: AdapterName;
};

/** 清单里的一张院内报表（一个口径块）。 */
export type ManifestReport = {
  /** 报表 id，系统内唯一 */
  id: string;
  /** 报表中文名 */
  name: string;
  /** 所用取数形态 */
  adapter: AdapterName;
  /** 口径说明：一句话讲清这个数怎么取、按什么口径归集 */
  desc: string;
  /** 生效期间起，YYYY-MM */
  effective_from: string;
  /** 生效期间止，YYYY-MM；空串表示至今仍在用 */
  effective_to: string;
  /** 确认人；未确认时缺省 */
  confirmed_by?: string;
  /** 确认时间；未确认时缺省 */
  confirmed_at?: string;
  /** 上次成功抓取时刻；探测失败时保持旧值不被覆盖 */
  last_success_at?: string;
  /** 筛选条件说明（键 → 可读值） */
  args?: Record<string, string>;
  /** 返回字段名列表 */
  returns?: string[];
  /** 连续未引用期数，由批次引用记录统计得出；用于长期未引用下线提示 */
  unreferenced_periods?: number;
};

/** 口径基线条目：与 mapping/aliases.ts 的 BaselineEntry 同形，随清单一起版本化。 */
export type ManifestAlias = {
  id: string;
  metric: string;
  canonical: string;
  basis: string;
  confirmed_by: string;
  confirmed_at: string;
};

/** 一份完整的口径清单。 */
export type Manifest = {
  /** 来源系统 id，如 his-ops */
  systemId: string;
  /** 院内报表域列表 */
  domains: string[];
  /** 报表清单 */
  reports: ManifestReport[];
  /** 口径备注 */
  notes: string[];
  /** 取数脚本清单 */
  tools: ManifestTool[];
  /** 清单整体版本，非负整数 */
  version: number;
  /** 口径基线（别名表段），可选 */
  aliases?: ManifestAlias[];
};

/** 字段缺失：稳定码 ERR_MANIFEST_MISSING_FIELD，detail.path 指到字段路径。 */
function missingField(fieldPath: string): never {
  throw new OpsError("ERR_MANIFEST_MISSING_FIELD", `口径清单缺少必填字段 ${fieldPath}`, {
    path: fieldPath,
  });
}

/** 类型不符：稳定码 ERR_MANIFEST_INVALID。 */
function invalidField(fieldPath: string, expected: string): never {
  throw new OpsError("ERR_MANIFEST_INVALID", `口径清单字段 ${fieldPath} 应为 ${expected}`, {
    path: fieldPath,
  });
}

/** 取对象上的自有字段；字段不存在按缺失处理（区分 undefined 值与真的没写）。 */
function field(obj: Record<string, unknown>, key: string, fieldPath: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) missingField(fieldPath);
  return obj[key];
}

function asObject(value: unknown, fieldPath: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidField(fieldPath, "对象");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string") invalidField(fieldPath, "字符串");
  return value;
}

function asNonEmptyString(value: unknown, fieldPath: string): string {
  const text = asString(value, fieldPath);
  if (text.length === 0) invalidField(fieldPath, "非空字符串");
  return text;
}

function asNumber(value: unknown, fieldPath: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    invalidField(fieldPath, "整数");
  }
  return value;
}

function asStringArray(value: unknown, fieldPath: string): string[] {
  if (!Array.isArray(value)) invalidField(fieldPath, "字符串数组");
  return value.map((item, index) => asString(item, `${fieldPath}[${index}]`));
}

function optionalString(value: unknown, fieldPath: string): string | undefined {
  return value === undefined ? undefined : asString(value, fieldPath);
}

function parseReport(value: unknown, fieldPath: string): ManifestReport {
  const obj = asObject(value, fieldPath);
  const id = asNonEmptyString(field(obj, "id", `${fieldPath}.id`), `${fieldPath}.id`);
  const name = asNonEmptyString(field(obj, "name", `${fieldPath}.name`), `${fieldPath}.name`);
  const adapter = asNonEmptyString(field(obj, "adapter", `${fieldPath}.adapter`), `${fieldPath}.adapter`) as AdapterName;
  const desc = asString(field(obj, "desc", `${fieldPath}.desc`), `${fieldPath}.desc`);
  const effectiveFrom = asString(
    field(obj, "effective_from", `${fieldPath}.effective_from`),
    `${fieldPath}.effective_from`,
  );
  const effectiveTo = asString(
    field(obj, "effective_to", `${fieldPath}.effective_to`),
    `${fieldPath}.effective_to`,
  );

  const report: ManifestReport = { id, name, adapter, desc, effective_from: effectiveFrom, effective_to: effectiveTo };

  const confirmedBy = optionalString(obj["confirmed_by"], `${fieldPath}.confirmed_by`);
  if (confirmedBy !== undefined) report.confirmed_by = confirmedBy;
  const confirmedAt = optionalString(obj["confirmed_at"], `${fieldPath}.confirmed_at`);
  if (confirmedAt !== undefined) report.confirmed_at = confirmedAt;
  const lastSuccessAt = optionalString(obj["last_success_at"], `${fieldPath}.last_success_at`);
  if (lastSuccessAt !== undefined) report.last_success_at = lastSuccessAt;

  const argsValue = obj["args"];
  if (argsValue !== undefined) {
    const argsObj = asObject(argsValue, `${fieldPath}.args`);
    const args: Record<string, string> = {};
    for (const [key, val] of Object.entries(argsObj)) {
      args[key] = asString(val, `${fieldPath}.args.${key}`);
    }
    report.args = args;
  }

  const returnsValue = obj["returns"];
  if (returnsValue !== undefined) report.returns = asStringArray(returnsValue, `${fieldPath}.returns`);

  const unreferencedValue = obj["unreferenced_periods"];
  if (unreferencedValue !== undefined) report.unreferenced_periods = asNumber(unreferencedValue, `${fieldPath}.unreferenced_periods`);

  return report;
}

function parseTool(value: unknown, fieldPath: string): ManifestTool {
  const obj = asObject(value, fieldPath);
  const id = asNonEmptyString(field(obj, "id", `${fieldPath}.id`), `${fieldPath}.id`);
  const version = asNumber(field(obj, "version", `${fieldPath}.version`), `${fieldPath}.version`);

  // args 与 returns 是脚本签名的必备部分：缺了就不是一份可自描述的脚本。
  const argsValue = field(obj, "args", `${fieldPath}.args`);
  const argsObj = asObject(argsValue, `${fieldPath}.args`);
  const args: Record<string, ManifestToolArg> = {};
  for (const [key, raw] of Object.entries(argsObj)) {
    const argPath = `${fieldPath}.args.${key}`;
    const argObj = asObject(raw, argPath);
    const type = asNonEmptyString(field(argObj, "type", `${argPath}.type`), `${argPath}.type`);
    const requiredValue = field(argObj, "required", `${argPath}.required`);
    if (typeof requiredValue !== "boolean") invalidField(`${argPath}.required`, "布尔值");
    const arg: ManifestToolArg = { type, required: requiredValue };
    const defaultValue = optionalString(argObj["default"], `${argPath}.default`);
    if (defaultValue !== undefined) arg.default = defaultValue;
    args[key] = arg;
  }

  const returns = asStringArray(field(obj, "returns", `${fieldPath}.returns`), `${fieldPath}.returns`);
  const adapter = asNonEmptyString(field(obj, "adapter", `${fieldPath}.adapter`), `${fieldPath}.adapter`) as AdapterName;

  return { id, version, args, returns, adapter };
}

function parseAlias(value: unknown, fieldPath: string): ManifestAlias {
  const obj = asObject(value, fieldPath);
  const keys = ["id", "metric", "canonical", "basis", "confirmed_by", "confirmed_at"] as const;
  const result = {} as Record<string, string>;
  for (const key of keys) {
    result[key] = asString(field(obj, key, `${fieldPath}.${key}`), `${fieldPath}.${key}`);
  }
  return result as unknown as ManifestAlias;
}

/**
 * 读清单并做类型校验。
 *
 * 字段缺失 → ERR_MANIFEST_MISSING_FIELD；类型不符 / JSON 语法错 → ERR_MANIFEST_INVALID；
 * 两者 detail 都带 path 定位，不回显任何凭据原文。
 */
export async function readManifest(file: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof OpsError) throw error;
    throw new OpsError("ERR_MANIFEST_INVALID", `无法读取口径清单 ${file}`, {
      path: file,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new OpsError("ERR_MANIFEST_INVALID", `口径清单 ${file} 不是合法 JSON`, { path: file });
  }

  const root = asObject(parsed, "$");
  const systemId = asNonEmptyString(field(root, "systemId", "systemId"), "systemId");
  const domains = asStringArray(field(root, "domains", "domains"), "domains");
  const notes = asStringArray(field(root, "notes", "notes"), "notes");
  const version = asNumber(field(root, "version", "version"), "version");

  const reportsRaw = field(root, "reports", "reports");
  if (!Array.isArray(reportsRaw)) invalidField("reports", "数组");
  const reports = reportsRaw.map((item, index) => parseReport(item, `reports[${index}]`));

  const toolsRaw = field(root, "tools", "tools");
  if (!Array.isArray(toolsRaw)) invalidField("tools", "数组");
  const tools = toolsRaw.map((item, index) => parseTool(item, `tools[${index}]`));

  const manifest: Manifest = { systemId, domains, reports, notes, tools, version };

  const aliasesRaw = root["aliases"];
  if (aliasesRaw !== undefined) {
    if (!Array.isArray(aliasesRaw)) invalidField("aliases", "数组");
    manifest.aliases = aliasesRaw.map((item, index) => parseAlias(item, `aliases[${index}]`));
  }

  return manifest;
}

/**
 * 原子写清单：先写同目录临时文件，再改名覆盖目标。
 *
 * 中途失败（含改名失败）一律清掉临时文件，磁盘上不会留半个 JSON。
 * 父目录不存在时自动创建 —— 「systems/」随第一份真实清单出现时才建目录。
 */
export async function writeManifest(file: string, manifest: Manifest): Promise<void> {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const tmp = path.join(dir, `.${base}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(dir, { recursive: true });

  try {
    await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 清单整体版本单调性断言：next.version 不得小于 prev.version。
 *
 * 相等允许（原样重存不强制升版），回退拒绝；违反抛 ERR_MANIFEST_VERSION_NOT_MONOTONIC。
 * 同 tool id 的版本回退也在本码上拒绝，逐条路径见 validate.ts。
 */
export function assertVersionMonotonic(
  prev: { version: number; tools?: ManifestTool[] },
  next: { version: number; tools?: ManifestTool[] },
): void {
  if (next.version < prev.version) {
    throw new OpsError("ERR_MANIFEST_VERSION_NOT_MONOTONIC", "清单版本不得回退", {
      path: "version",
      previous: prev.version,
      current: next.version,
    });
  }

  if (prev.tools && next.tools) {
    const prevTools = new Map(prev.tools.map((tool) => [tool.id, tool.version]));
    for (const [index, tool] of next.tools.entries()) {
      const oldVersion = prevTools.get(tool.id);
      if (oldVersion !== undefined && tool.version < oldVersion) {
        throw new OpsError("ERR_MANIFEST_VERSION_NOT_MONOTONIC", `脚本 ${tool.id} 版本不得回退`, {
          path: `tools[${index}].version`,
          tool_id: tool.id,
          previous: oldVersion,
          current: tool.version,
        });
      }
    }
  }
}
