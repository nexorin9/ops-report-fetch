/**
 * CLI 文档一致性核对（T48）。
 *
 * 真源是 src/cli/commands.ts 的 COMMANDS，本脚本只读两份文档和命令表，
 * 核对命令名、参数名、环境变量、回显关键词与凭据，发现差异时退出 1。
 *
 *   node scripts/check-cli-doc.ts
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { COMMANDS } from "../src/cli/commands.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const cliDoc = readFileSync(path.join(projectRoot, "docs", "cli.md"), "utf8");
const examplesDoc = readFileSync(path.join(projectRoot, "docs", "examples.md"), "utf8");

const problems: string[] = [];
function flag(message: string): void {
  problems.push(message);
}

// 1. 子命令：docs/cli.md 中形如 opsfetch <子命令> 的名字必须都在 COMMANDS.name 中。
const commandNames = new Set(COMMANDS.map((spec) => spec.name));
const usedCommands = new Set<string>();
for (const match of cliDoc.matchAll(/\bopsfetch\s+([a-z][a-z0-9-]*)/g)) {
  usedCommands.add(match[1] ?? "");
}
for (const name of usedCommands) {
  if (!commandNames.has(name)) flag(`docs/cli.md 出现未定义子命令：opsfetch ${name}`);
}
for (const name of commandNames) {
  if (!usedCommands.has(name)) flag(`docs/cli.md 缺少子命令：opsfetch ${name}`);
}

// 2. 参数：宽松策略，出现在任一 param.name 或 COMMANDS.usage 中即算定义。
const allowedParams = new Set<string>();
for (const spec of COMMANDS) {
  for (const param of spec.params) allowedParams.add(param.name);
  for (const match of spec.usage.matchAll(/--([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    allowedParams.add(match[1] ?? "");
  }
}
const usedParams = new Set<string>();
for (const match of cliDoc.matchAll(/--([a-zA-Z][a-zA-Z0-9-]*)/g)) {
  usedParams.add(match[1] ?? "");
}
for (const name of usedParams) {
  if (!allowedParams.has(name)) flag(`docs/cli.md 出现未定义参数：--${name}`);
}

// 3. 环境变量：两个文档中的变量说明以 docs/cli.md 为准，必须含全部 12 个名字。
const envNames = [
  "REPORT_BASE_URL",
  "REPORT_SYS_USER",
  "REPORT_SYS_PASSWORD",
  "HIS_DB_DSN",
  "HIS_DB_USER",
  "HIS_DB_PASSWORD",
  "BROWSER_CDP_ENDPOINT",
  "OPS_LEDGER_TOKEN",
  "MODEL_BASE_URL",
  "MODEL_API_KEY",
  "MODEL_NAME",
  "MODEL_TIMEOUT_MS",
] as const;
for (const name of envNames) {
  if (!cliDoc.includes(name)) flag(`docs/cli.md 缺少环境变量：${name}`);
}

// 4. 回显样例关键词：5 种状态与 3 类导出片段。
const statusKeywords = ["正常跑批", "空批次", "部分失败", "全失败", "待确认队列非空"];
const snippetKeywords = ["底表", "口径来源表", "异常清单"];
for (const keyword of [...statusKeywords, ...snippetKeywords]) {
  if (!examplesDoc.includes(keyword)) flag(`docs/examples.md 缺少关键词：${keyword}`);
}

// 5. 凭据断言：出现疑似真实令牌或口令赋值即判失败，只报行号与规则名，不回显值。
const credentialRules = [
  { name: "sk 令牌", test: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "Bearer 令牌", test: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
  { name: "口令赋值", test: /\b(?:PASSWORD|TOKEN|API_KEY|SECRET)\s*=\s*[^\s'"`,;)]{6,}/i },
  { name: "中文口令赋值", test: /(?:密码|口令|令牌)\s*[:：]\s*[^\s'"`,;)]{8,}/ },
];
const docs: Array<[string, string]> = [
  ["docs/cli.md", cliDoc],
  ["docs/examples.md", examplesDoc],
];
for (const [docName, text] of docs) {
  const lines = text.split("\n");
  for (const rule of credentialRules) {
    for (let index = 0; index < lines.length; index += 1) {
      if (rule.test.test(lines[index] ?? "")) {
        flag(`${docName}:${index + 1} 出现疑似${rule.name}，请脱敏后再提交`);
      }
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`[差异] ${problem}`);
  console.error(`CLI 文档一致性核对失败：${problems.length} 处差异`);
  process.exitCode = 1;
} else {
  console.log(
    `CLI 文档一致性核对通过：子命令 ${usedCommands.size} 个、参数 ${usedParams.size} 个、环境变量 12 个，零凭据`,
  );
  process.exitCode = 0;
}
