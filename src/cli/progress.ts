/**
 * 阶段进度行：什么时候该说话，说多少。
 *
 * 院内跑批一件取数动辄几十秒，进度回显有两条规矩：
 *   - **超过 2 秒才打一行**：秒级完成的阶段不该刷屏，几十行的日志没人看；
 *   - **超过 10 秒才分步**：十分钟的活要能看出卡在哪一步，否则只能干等。
 *
 * 这两条阈值是可配的（`stageLineMs` / `stageSplitMs`），且时钟可注入，
 * 所以「2 秒 / 10 秒」这条策略能用假时钟直接断言，不靠真的睡 10 秒。
 *
 * 阶段与步骤都是**流水式**的：一个阶段开始 → 若干步骤 → 阶段结束。
 * 结束时按耗时决定补什么行：
 *   < 2 秒  → 什么都不补（只有调用方那行结论）
 *   ≥ 2 秒  → 补一行「本阶段耗时 X.Xs」
 *   ≥ 10 秒 → 补上分步明细（每步一行）
 */

import { renderNote, renderStateLine } from "./layout.ts";
import { statusLine, type StatusKind } from "./tokens.ts";

/** 进度阈值（毫秒）。 */
export type ProgressThresholds = {
  /** 阶段耗时超过这个值才打一行进度 */
  stageLineMs: number;
  /** 阶段耗时超过这个值才分步 */
  stageSplitMs: number;
};

/** 默认阈值：2 秒一行、10 秒分步。 */
export const DEFAULT_PROGRESS_THRESHOLDS: ProgressThresholds = {
  stageLineMs: 2000,
  stageSplitMs: 10000,
};

/** 一个阶段的计时状态。 */
type StageState = {
  name: string;
  startedAt: number;
  steps: string[];
  split: boolean;
};

/**
 * 进度回显器。
 *
 * 用法：
 * ```ts
 * const progress = new ProgressReporter();
 * progress.stage("取数阶段");
 * progress.step("读 his-ops 报表");
 * progress.end("ok", "取数阶段 · 3 张报表");
 * ```
 */
export class ProgressReporter {
  private readonly clock: () => number;
  private readonly thresholds: ProgressThresholds;
  private readonly sink: (line: string) => void;
  private readonly collected: string[] = [];
  private current: StageState | null = null;

  constructor(
    options: {
      /** 注入时钟（默认 Date.now） */
      now?: () => number;
      /** 覆盖阈值 */
      thresholds?: Partial<ProgressThresholds>;
      /** 输出回调（默认 console.log） */
      sink?: (line: string) => void;
    } = {},
  ) {
    this.clock = options.now ?? (() => Date.now());
    this.thresholds = { ...DEFAULT_PROGRESS_THRESHOLDS, ...(options.thresholds ?? {}) };
    this.sink = options.sink ?? ((line: string) => console.log(line));
  }

  /** 开始一个阶段。 */
  stage(name: string): void {
    this.current = { name, startedAt: this.clock(), steps: [], split: false };
  }

  /**
   * 阶段内的一步。
   *
   * 阶段还没到分步阈值时先攒着；一旦越过阈值，后续每步立刻打一行，
   * 已经攒下的步子在阶段结束时补齐（免得慢活儿前半段看不到任何进展）。
   */
  step(name: string): void {
    if (!this.current) return;
    const elapsed = this.clock() - this.current.startedAt;
    if (elapsed >= this.thresholds.stageSplitMs) {
      this.current.split = true;
      this.emit(renderStateLine("loading", `  ${name}`));
      return;
    }
    this.current.steps.push(name);
  }

  /**
   * 结束一个阶段并按阈值决定补什么行。
   *
   * `conclusion` 是调用方给的结论行（如「取数阶段 · 3 张报表」），
   * 一定会打；耗时行与分步明细按阈值补。
   */
  end(conclusion: string, state: StatusKind = "ok"): void {
    const stage = this.current;
    this.current = null;
    if (!stage) return;

    const elapsed = Math.max(0, this.clock() - stage.startedAt);
    const seconds = (elapsed / 1000).toFixed(1);

    if (elapsed >= this.thresholds.stageSplitMs) {
      for (const step of stage.steps) {
        this.emit(renderNote(`  · ${step}`));
      }
      this.emit(statusLine(state, `${stage.name} · 分步完成，耗时 ${seconds}s`));
      this.emit(statusLine(state, conclusion));
      return;
    }

    if (elapsed >= this.thresholds.stageLineMs) {
      this.emit(statusLine(state, `${stage.name} · 耗时 ${seconds}s`));
      this.emit(statusLine(state, conclusion));
      return;
    }

    this.emit(statusLine(state, conclusion));
  }

  /** 已打出的行（便于测试断言与回放）。 */
  lines(): string[] {
    return [...this.collected];
  }

  private emit(line: string): void {
    this.collected.push(line);
    this.sink(line);
  }
}
