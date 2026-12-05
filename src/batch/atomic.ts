/**
 * 原子落盘与同批次串行门。
 *
 * 原子落盘：先写 out/.tmp-<batch>-<pid>/，全部写齐再改名到 out/<batch>/。
 * 中途失败只清临时目录，不碰目标；改名失败则回滚旧目录。
 * 调用方纪律：只有批次进入 done 才允许调用本函数落 out/，非 done 不留半份产物。
 *
 * 串行门：同批次内 adapter 严格串行，不同批次排队；状态库写互斥见 store.ts 的 FIFO 队列。
 */

import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import { OpsError } from "../core/errors.ts";

/**
 * 判断「目标不存在」。
 *
 * 标准 Node 返回 code=ENOENT；某些受管文件系统（沙箱/网络盘 shim）会把
 * rename 一个不存在的源返回 code=EIO，但 message 仍是
 * "No such file or directory (os error 2)"。两种都算「不存在」，
 * 否则原子落盘会在「旧目录本来就没有」这一正常路径上误抛。
 * 与 export/workbook.ts 的 isNotFound 保持一致。
 */
function isNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return true;
  return /no such file or directory|os error 2/i.test(error.message);
}

/** 测试注入点：可替换改名动作以模拟改名失败。 */
export type AtomicHooks = {
  rename?: (from: string, to: string) => Promise<void>;
};

/**
 * 在临时目录里构建产物，全部写齐后原子改名为 out/<batch>/。
 * 返回最终目录；任一步失败都不留下半份产物。
 */
export async function atomicWriteDir(
  outRoot: string,
  batch: string,
  build: (tmp: string) => Promise<void>,
  hooks?: AtomicHooks,
): Promise<string> {
  const target = path.join(outRoot, batch);
  const tmp = path.join(outRoot, `.tmp-${batch}-${process.pid}`);
  const old = path.join(outRoot, `.old-${batch}-${process.pid}`);
  const doRename = hooks?.rename ?? rename;

  await rm(tmp, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });

  try {
    await build(tmp);
  } catch (error) {
    await rm(tmp, { recursive: true, force: true });
    throw error;
  }

  // 目标已存在时先挪走旧目录；不存在是正常情况。
  // 不靠 access 探测也不只认 ENOENT：受管 shim 会把「源不存在」报成 EIO +
  // "No such file or directory (os error 2)"，统一交给 isNotFound 兜住。
  let hadOld = false;
  try {
    await doRename(target, old);
    hadOld = true;
  } catch (error) {
    if (!isNotFound(error)) {
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  try {
    await doRename(tmp, target);
  } catch (error) {
    if (hadOld) await doRename(old, target).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
    throw new OpsError("ERR_EXPORT_WRITE", `导出包改名失败：${target}`, {
      batch,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  if (hadOld) await rm(old, { recursive: true, force: true });
  return target;
}

/** 把单个函数包装成进程内 FIFO 串行执行（同批次 adapter 顺序执行）。 */
export function serialize<T>(fn: () => Promise<T> | T): () => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return () => {
    const run = tail.then(() => Promise.resolve(fn()));
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** 排队等待时的可选提示回调。 */
export type WaitHandler = (batch: string, waiting: number) => void;

/** 按批次键的串行门 Map：同批次第二个调用排队而非并行。 */
const gates = new Map<string, Promise<void>>();
/** 尚未完成的调用数（含正在执行与排队中），用于判断是否需要提示等待。 */
const pending = new Map<string, number>();

/** 同批次串行门；onWait 在需要排队时触发。 */
export async function withBatchGate<T>(
  batch: string,
  fn: () => Promise<T> | T,
  onWait?: WaitHandler,
): Promise<T> {
  const waiting = pending.get(batch) ?? 0;
  if (waiting > 0) onWait?.(batch, waiting);

  const tail = gates.get(batch) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = tail.then(() => gate);
  gates.set(batch, next);
  pending.set(batch, waiting + 1);

  await tail;
  try {
    return await fn();
  } finally {
    release();
    const left = (pending.get(batch) ?? 1) - 1;
    if (left <= 0) {
      pending.delete(batch);
      gates.delete(batch);
    } else {
      pending.set(batch, left);
    }
  }
}

/** 等待提示的默认实现：给 CLI 用的一句中文文案。 */
export function defaultWaitHint(batch: string, waiting: number): void {
  process.stderr.write(`批次 ${batch} 正在等待前序任务完成（排队 ${waiting} 个）\n`);
}
