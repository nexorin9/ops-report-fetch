/**
 * 架构文档一致性核对脚本。
 *
 * 运行：node scripts/check-architecture.ts
 *
 * 核对三件事：
 *   1. 文档里引用的 src/<目录>/<文件>.ts 模块路径在磁盘上真实存在；
 *   2. 文档里的错误码 token 与 src/core/errors.ts 的稳定错误码全表双向一致；
 *   3. 文档包含数据流、状态机、幂等、审计链、错误码五个小节关键词。
 *
 * 有任一差异时逐条输出到 stderr 并置 process.exitCode 为 1；零差异输出通过信息。
 * 本脚本只读文件，不修改文档或源码。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DOC_PATH = path.join(ROOT, "docs", "architecture.md");
const ERRORS_PATH = path.join(ROOT, "src", "core", "errors.ts");

/** 文档必须出现的小节关键词。 */
const REQUIRED_SECTIONS = ["数据流", "状态机", "幂等", "审计链", "错误码"] as const;

/** 模块路径形如 src/xxx/yyy.ts，只取路径本身，不取后面的说明文字。 */
const MODULE_PATH_RE = /src\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.ts/g;

/** 错误码 token 形如 ERR_XXXX。 */
const CODE_TOKEN_RE = /ERR_[A-Z0-9_]+/g;

const diffs: string[] = [];

function readOrDiff(file: string, label: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    diffs.push(`无法读取${label}：${file}（${reason}）`);
    return null;
  }
}

function sorted(list: Iterable<string>): string[] {
  return [...list].sort((a, b) => a.localeCompare(b));
}

const doc = readOrDiff(DOC_PATH, "架构文档");
const errorsSource = readOrDiff(ERRORS_PATH, "错误码源码");

if (doc !== null && errorsSource !== null) {
  // 核对一：文档中出现的模块路径必须真实存在。
  const docModules = new Set<string>(doc.match(MODULE_PATH_RE) ?? []);
  for (const modulePath of sorted(docModules)) {
    if (!existsSync(path.join(ROOT, modulePath))) {
      diffs.push(`文档引用但磁盘不存在的模块路径：${modulePath}`);
    }
  }

  // 核对二：文档错误码与源码错误码全表双向一致。
  const tableMatch = errorsSource.match(/export const ERR_CODES = \[([\s\S]*?)\] as const/);
  const tableBody = tableMatch?.[1];
  if (tableBody === undefined) {
    diffs.push("错误码源码中找不到 ERR_CODES 全表定义");
  } else {
    const quotedCodes = tableBody.match(/"(ERR_[A-Z0-9_]+)"/g) ?? [];
    const codeSet = new Set<string>(quotedCodes.map((entry) => entry.slice(1, -1)));
    const docCodes = new Set<string>(doc.match(CODE_TOKEN_RE) ?? []);

    for (const code of sorted(docCodes)) {
      if (!codeSet.has(code)) {
        diffs.push(`文档提到但代码没有的错误码：${code}`);
      }
    }
    for (const code of sorted(codeSet)) {
      if (!docCodes.has(code)) {
        diffs.push(`代码有但文档漏写的错误码：${code}`);
      }
    }

    // 核对三：五个必含小节关键词。
    for (const keyword of REQUIRED_SECTIONS) {
      if (!doc.includes(keyword)) {
        diffs.push(`文档缺少必含小节关键词：${keyword}`);
      }
    }

    if (diffs.length === 0) {
      console.log(
        `架构文档一致性核对通过：模块路径 ${docModules.size} 个、错误码 ${codeSet.size} 个，零差异`,
      );
    }
  }
}

if (diffs.length > 0) {
  for (const diff of diffs) {
    console.error(diff);
  }
  process.exitCode = 1;
}
