/**
 * CLI 命令表与帮助自描述（T42）。
 *
 * 改写自参考实现的 `help()` / `formatHelp()`：**帮助文本从命令表生成**，
 * 不手写第二份会与实现漂移的说明。新增子命令只改这张表，帮助与退出码约定同步更新。
 */

export type ParamSpec = {
  name: string;
  type: "string" | "number" | "flag" | "repeat";
  required: boolean;
  default?: string;
  desc: string;
};

export type CommandSpec = {
  name: string;
  summary: string;
  usage: string;
  params: ParamSpec[];
  /** 成功 / 部分失败 / 失败的退出码约定 */
  exitCodes: string;
  /** 常见错误码 */
  codes: string[];
};

/** 命令表：帮助、参数校验、退出码约定的唯一真源。 */
export const COMMANDS: CommandSpec[] = [
  {
    name: "run",
    summary: "一条命令跑完取数矩阵并落导出包",
    usage: "opsfetch run --batch <期间> [--only <系统id>] [--report <报表id>] [--only ...] [--dry-run]",
    params: [
      { name: "batch", type: "string", required: true, desc: "本期批次，格式 YYYY-MM" },
      { name: "only", type: "repeat", required: false, desc: "只跑指定来源系统，可重复" },
      { name: "report", type: "string", required: false, desc: "只跑指定报表" },
      { name: "period", type: "string", required: false, desc: "覆盖期间，缺省取 batch" },
      { name: "plan", type: "string", required: false, desc: "批次计划路径，默认 inbox/<期间>/plan.json" },
      { name: "out", type: "string", required: false, default: "out", desc: "导出包根目录" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
      { name: "dry-run", type: "flag", required: false, desc: "只跑探测不落盘不写状态库" },
    ],
    exitCodes: "0 全成功 / 2 部分失败 / 3 全失败 / 1 参数或计划错误",
    codes: ["ERR_PLAN_INVALID", "ERR_PLAN_ITEM_MISSING_FIELD", "ERR_EMPTY_REPORT", "ERR_HTTP_TIMEOUT"],
  },
  {
    name: "scripts",
    summary: "列出各系统清单版本、报表数、工具版本与最后成功抓取时刻",
    usage: "opsfetch scripts [--system <系统id>]",
    params: [
      { name: "system", type: "string", required: false, desc: "只列指定系统" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
    ],
    exitCodes: "0 成功 / 1 错误",
    codes: ["ERR_MANIFEST_MISSING_FIELD", "ERR_MANIFEST_INVALID"],
  },
  {
    name: "check",
    summary: "失效探测：谁 / 哪张表 / 哪个定位点 / 上次成功时刻",
    usage: "opsfetch check [--system <系统id>]",
    params: [
      { name: "system", type: "string", required: false, desc: "只探测指定系统" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
    ],
    exitCodes: "0 全部有效 / 2 部分失效 / 1 错误",
    codes: ["ERR_REPORT_RENAMED", "ERR_COLUMN_MISSING", "ERR_REPORT_GONE", "ERR_VIEW_COLUMN_RENAMED"],
  },
  {
    name: "verify",
    summary: "齐备度校验 + 勾稽预检 + 漂移预检",
    usage: "opsfetch verify [--batch <期间>] [--drift]",
    params: [
      { name: "batch", type: "string", required: false, desc: "要校验的批次" },
      { name: "drift", type: "flag", required: false, desc: "输出漂移预检结果" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
    ],
    exitCodes: "0 通过 / 2 有不通过项 / 1 错误",
    codes: ["ERR_PROVENANCE_INCOMPLETE", "ERR_UNMAPPED_CLASS"],
  },
  {
    name: "explain",
    summary: "口径自描述：脚本签名表 + 《口径清单.md》",
    usage: "opsfetch scripts --explain  或  opsfetch explain [--system <系统id>]",
    params: [
      { name: "system", type: "string", required: false, desc: "只解释指定系统" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
    ],
    exitCodes: "0 成功 / 1 错误",
    codes: ["ERR_MANIFEST_MISSING_FIELD"],
  },
  {
    name: "confirm",
    summary: "人工确认：列出待确认项，逐条确认 / 拒绝或批量导入",
    usage: "opsfetch confirm [--from-csv <路径>] [--id <条目id>] [--decision same|different|reject] [--opinion <意见>]",
    params: [
      { name: "from-csv", type: "string", required: false, desc: "从 CSV 批量导入线下确认结果" },
      { name: "id", type: "string", required: false, desc: "要确认的条目 id" },
      { name: "decision", type: "string", required: false, desc: "确认结论：same / different / reject" },
      { name: "opinion", type: "string", required: false, desc: "确认意见（拒绝必填理由）" },
      { name: "root", type: "string", required: false, default: "(当前目录)", desc: "工作根目录" },
    ],
    exitCodes: "0 成功 / 1 错误",
    codes: ["ERR_CONFIRM_REQUIRED"],
  },
  {
    name: "help",
    summary: "从命令表生成用法说明",
    usage: "opsfetch help [子命令]",
    params: [{ name: "子命令", type: "string", required: false, desc: "要看的具体子命令" }],
    exitCodes: "0 成功",
    codes: [],
  },
];

/** 按名字取命令定义。 */
export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find((command) => command.name === name);
}

/** 生成总帮助：从命令表推导，不手写第二份。 */
export function formatHelp(commandName?: string): string {
  if (commandName) {
    const spec = findCommand(commandName);
    if (!spec) return `未知子命令：${commandName}\n`;
    return formatOne(spec);
  }
  const lines = [
    "科室经营分析取数系统 · opsfetch",
    "",
    "用法：opsfetch <子命令> [参数]",
    "",
    "子命令：",
    ...COMMANDS.map((spec) => `  ${spec.name.padEnd(10)} ${spec.summary}`),
    "",
    "用 opsfetch help <子命令> 查看某个子命令的参数。",
  ];
  return `${lines.join("\n")}\n`;
}

function formatOne(spec: CommandSpec): string {
  const lines = [
    `${spec.name} — ${spec.summary}`,
    "",
    `用法：${spec.usage}`,
    "",
    "参数：",
    ...spec.params.map(
      (param) =>
        `  --${param.name.padEnd(12)} ${param.type}${param.required ? "（必填）" : ""}${param.default !== undefined ? ` 默认 ${param.default}` : ""}  ${param.desc}`,
    ),
    "",
    `退出码：${spec.exitCodes}`,
  ];
  if (spec.codes.length > 0) lines.push(`常见错误码：${spec.codes.join(" · ")}`);
  return `${lines.join("\n")}\n`;
}
