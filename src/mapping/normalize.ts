/**
 * 列名归一：把「厂商随手起的表头」压成可比较的口径主干 + 修饰语 + 单位。
 *
 * 院内报表的表头长这样：
 *   「床位费(元)」        → 主干 床位费，单位 元，无修饰语
 *   「诊察费」            → 主干 诊察费
 *   「科室业务收入(含药品)」→ 主干 科室业务收入，修饰语 含药品
 *   「医疗收入分类(单位：元)」→ 分组表头，单位 元
 *
 * 归一必须幂等：normalize(normalize(x)) === normalize(x)。
 * 这是判定内核能稳定复算的前提（见 src/mapping/decide.ts）。
 */

/** 单位词表，长词在前，避免「万元」被拆成「元」。 */
const UNIT_TOKENS = [
  "元/床日",
  "元/人次",
  "万元",
  "千元",
  "人次",
  "床日",
  "元",
  "次",
  "件",
  "%",
];

/** 把全角字符转成半角（只处理 ASCII 可映射区，中文与生僻字原样保留）。 */
export function toHalfWidth(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x3000) {
      out += " ";
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else {
      out += ch;
    }
  }
  return out;
}

/** 归一后的表头。 */
export type ParsedHeader = {
  /** 原始表头原文（用于引用依据） */
  raw: string;
  /** 口径主干：去掉单位与修饰语后的名称 */
  stem: string;
  /** 口径修饰语：括号里不是单位的内容，如「含药品」 */
  modifiers: string[];
  /** 从表头自身解析出的单位；分组表头里的单位另由 parseGroupUnit 取 */
  unit: string | null;
};

/** 表头归一的主入口。 */
export function parseHeader(raw: string): ParsedHeader {
  const flat = toHalfWidth(String(raw ?? "")).replace(/\s+/g, "").trim();
  const modifiers: string[] = [];
  let unit: string | null = null;

  // 先摘括号内容：单位进 unit，其余进 modifiers。
  const withoutParens = flat.replace(/\(([^)]*)\)/g, (_match, inner: string) => {
    const content = inner.trim();
    if (content === "") return "";
    const unitToken = matchUnit(content);
    if (unitToken) {
      unit = unitToken;
      return "";
    }
    modifiers.push(content);
    return "";
  });

  // 再摘裸露在结尾的单位后缀，如「床位费元」。
  let stem = withoutParens;
  for (const token of UNIT_TOKENS) {
    if (stem.length > token.length && stem.endsWith(token)) {
      stem = stem.slice(0, -token.length);
      unit = unit ?? token;
      break;
    }
  }

  return { raw: String(raw ?? ""), stem, modifiers, unit };
}

/** 从分组表头文字里取单位，如「医疗收入分类(单位:元)」「收入(万元)」。 */
export function parseGroupUnit(raw: string): string | null {
  const flat = toHalfWidth(String(raw ?? "")).replace(/\s+/g, "");
  const inner = flat.match(/\(([^)]*)\)/);
  const innerText = inner ? inner[1] : undefined;
  const candidates: string[] = innerText ? [innerText] : [flat];
  for (const candidate of candidates) {
    const afterPrefix = candidate.replace(/^单位[:：]/, "");
    const token = matchUnit(afterPrefix);
    if (token) return token;
  }
  return null;
}

/** 从文本里识别单位词（长词优先）。 */
function matchUnit(text: string): string | null {
  for (const token of UNIT_TOKENS) {
    if (text === token || text.endsWith(token)) return token;
  }
  return null;
}

/** 只做「同口径候选」比较用的归一串：主干 + 修饰语。 */
export function normalizeForCompare(header: ParsedHeader): string {
  return `${header.stem}|${header.modifiers.join(",")}`;
}

/** 编辑距离（Levenshtein），用于口径基线的近似匹配。 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = new Array<number>(b.length + 1);
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        (curr[j - 1] ?? 0) + 1,
        (prev[j] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
    }
    prev = curr;
  }
  return prev[b.length] ?? 0;
}
