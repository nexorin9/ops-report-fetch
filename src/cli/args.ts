/**
 * 命令行参数解析（极简）。
 *
 * 院内现场的用法只有「一条命令 + 几个开关」，不引第三方参数库：
 * `--key value` / `--key=value` / `--flag` 三种写法都认，
 * `--only` 这类可重复的开关收在 `repeated` 里。
 *
 * 单独成文件的原因：骨架预览命令（`src/cli/skeleton.ts`）要复用同一套解析，
 * 而 `src/cli/main.ts` 一被 import 就会执行 `main()` —— 不能从那儿借。
 */

export type Args = {
  command: string;
  flags: Record<string, string | boolean>;
  repeated: Record<string, string[]>;
};

/** 解析参数。 */
export function parseArgs(argv: string[]): Args {
  const [command = "", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? "";
    if (!token.startsWith("--")) continue;
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      const key = body.slice(0, eq);
      const value = body.slice(eq + 1);
      flags[key] = value;
      (repeated[key] ??= []).push(value);
      continue;
    }
    const next = rest[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[body] = next;
      (repeated[body] ??= []).push(next);
      index += 1;
    } else {
      flags[body] = true;
    }
  }
  return { command, flags, repeated };
}

/** 取字符串型开关；缺省或类型不符时返回 fallback。 */
export function flagString(args: Args, name: string, fallback: string): string {
  const value = args.flags[name];
  return typeof value === "string" ? value : fallback;
}
