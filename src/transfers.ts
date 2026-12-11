import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';

const targetQueues = new Map<string, { promise: Promise<unknown>; subtree: boolean }>();
const hostQueues = new Map<string, { active: number; waiting: Array<() => void> }>();

/** 等待锁时可取消，但锁本身仍等待前一项退出，防止取消者提前释放其他请求的互斥关系。 */
function cancellable<T>(promise: Promise<T>, signal?: AbortSignal, waiting = () => true): Promise<T> {
  if (!signal) return promise;
  const failure = () => signal.reason instanceof AppError ? signal.reason : new AppError('transfer_cancelled', 'The file transfer was cancelled.');
  return new Promise((resolve, reject) => {
    const cancel = () => { if (waiting()) reject(failure()); };
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel)).catch(() => {});
    if (signal.aborted) cancel();
  });
}

export function serializeTarget<T>(key: string, run: () => Promise<T>, signal?: AbortSignal, subtree = false): Promise<T> {
  let started = false;
  // 目录发布必须与其后代文件互斥，否则子文件可能在目录换名时被意外移入旧目录备份。
  const dependencies = [...targetQueues].filter(([path, queued]) => path === key || (queued.subtree && key.startsWith(path + '/')) || (subtree && path.startsWith(key + '/'))).map(([, queued]) => queued.promise);
  const inheritedSubtree = targetQueues.get(key)?.subtree ?? false;
  const operation = Promise.allSettled(dependencies).then(() => {
    started = true;
    if (signal?.aborted) throw new AppError('transfer_cancelled', 'The queued transfer was cancelled.');
    return run();
  });
  targetQueues.set(key, { promise: operation, subtree: subtree || inheritedSubtree });
  void operation.finally(() => { if (targetQueues.get(key)?.promise === operation) targetQueues.delete(key); }).catch(() => {});
  return cancellable(operation, signal, () => !started);
}

/** 同一主机最多同时运行四个文件任务，文件内部另有独立的分块并发上限。 */
export async function limitTransfers<T>(host: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const queue = hostQueues.get(host) ?? { active: 0, waiting: [] };
  hostQueues.set(host, queue);
  if (queue.active >= 4) await new Promise<void>((resolve, reject) => {
    const ready = () => { signal?.removeEventListener('abort', cancelled); resolve(); };
    const cancelled = () => {
      const index = queue.waiting.indexOf(ready);
      if (index >= 0) queue.waiting.splice(index, 1);
      signal?.removeEventListener('abort', cancelled);
      reject(signal?.reason instanceof AppError ? signal.reason : new AppError('transfer_cancelled', 'The queued transfer was cancelled.'));
    };
    queue.waiting.push(ready);
    signal?.addEventListener('abort', cancelled, { once: true });
    if (signal?.aborted) cancelled();
  });
  else queue.active++;
  try {
    if (signal?.aborted) throw new AppError('transfer_cancelled', 'The queued transfer was cancelled.');
    return await run();
  } finally {
    const next = queue.waiting.shift();
    if (next) next(); else { queue.active--; if (queue.active === 0) hostQueues.delete(host); }
  }
}

export type TransferStage = 'queued' | 'packing' | 'uploading' | 'downloading' | 'backup' | 'verifying' | 'extracting' | 'publishing' | 'completed';
export interface TransferProgress {
  stage: TransferStage;
  bytesTransferred: number;
  totalBytes: number;
}
export interface TransferOptions {
  concurrency?: number;
  idleTimeout?: number;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}

/**
 * 一个传输只使用一个取消信号：用户取消、总时限和 I/O 空闲超时都会沿此信号传给底层。
 * 空闲计时只在传输阶段启用；打包与远端解包可能长时间没有输出，仍受独立总时限约束。
 */
export class TransferControl {
  private readonly controller = new AbortController();
  private readonly totalTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private readonly cancel = () => this.abort(new AppError('transfer_cancelled', 'The file transfer was cancelled.'));
  private progress: TransferProgress = { stage: 'queued', bytesTransferred: 0, totalBytes: 0 };
  readonly concurrency: number;

  constructor(readonly options: TransferOptions, timeout: number) {
    this.concurrency = options.concurrency ?? 16;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 64) throw new AppError('invalid_concurrency', 'Transfer concurrency must be between 1 and 64.');
    if (timeout > 0) this.totalTimer = setTimeout(() => this.abort(new AppError('transfer_timeout', `The transfer exceeded its total timeout of ${timeout} seconds.`)), timeout * 1000);
    options.signal?.addEventListener('abort', this.cancel, { once: true });
    if (options.signal?.aborted) this.cancel();
  }

  get signal(): AbortSignal { return this.controller.signal; }
  check(): void { if (this.signal.aborted) throw this.signal.reason; }
  abort(error: AppError): void { if (!this.signal.aborted) this.controller.abort(error); }

  report(stage: TransferStage, bytesTransferred = 0, totalBytes = 0): void {
    if (stage !== 'completed') this.check();
    this.progress = { stage, bytesTransferred, totalBytes };
    this.activity();
    // 进度接收者不能破坏传输；例如客户端断开后的通知失败不应覆盖真实业务结果。
    try { this.options.onProgress?.({ ...this.progress }); } catch { /* 进度展示属于尽力通知。 */ }
  }

  activity(): void {
    clearTimeout(this.idleTimer);
    const seconds = this.options.idleTimeout ?? 60;
    if (seconds > 0 && ['uploading', 'downloading', 'backup', 'verifying'].includes(this.progress.stage)) {
      this.idleTimer = setTimeout(() => this.abort(new AppError('transfer_idle_timeout', `No transfer I/O completed for ${seconds} seconds.`)), seconds * 1000);
    }
  }

  /** 即使第三方回调迟迟不返回，也能立即响应取消；调用方仍须检查提交点并清理资源。 */
  wait<T>(operation: Promise<T>): Promise<T> {
    if (this.signal.aborted) { void operation.catch(() => {}); throw this.signal.reason; }
    return new Promise((resolve, reject) => {
      const aborted = () => reject(this.signal.reason);
      this.signal.addEventListener('abort', aborted, { once: true });
      operation.then(resolve, reject).finally(() => this.signal.removeEventListener('abort', aborted)).catch(() => {});
      if (this.signal.aborted) aborted();
    });
  }

  close(): void {
    clearTimeout(this.totalTimer);
    clearTimeout(this.idleTimer);
    this.options.signal?.removeEventListener('abort', this.cancel);
  }
}

/**
 * 同一文件内按偏移并发复制。每个工人独占 32 KiB 缓冲区，最大仅 64 × 32 KiB。
 * 首个失败后不再领取新块，等待所有已领取任务结束，避免复用仍被底层请求持有的缓冲区。
 */
export async function copyChunks(
  size: number,
  read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<number>,
  write: (buffer: Buffer, length: number, position: number) => Promise<void>,
  control: TransferControl,
  stage: TransferStage,
  start = 0,
  confirmed?: (position: number, length: number) => void,
): Promise<number> {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(start) || start < 0 || start > size) throw new AppError('invalid_file_size', 'The file size or resume offset cannot be represented safely.');
  const chunkSize = 32768;
  let next = start;
  let transferred = start;
  let failure: unknown;
  control.report(stage, transferred, size);
  const worker = async () => {
    const buffer = Buffer.alloc(chunkSize);
    while (!failure) {
      control.check();
      const position = next;
      if (position >= size) return;
      const length = Math.min(chunkSize, size - position);
      next += length;
      try {
        let used = 0;
        while (used < length) {
          const bytes = await control.wait(read(buffer, used, length - used, position + used));
          if (bytes <= 0) throw new AppError('source_changed', 'The source file ended before its initial size. The target was not published.');
          used += bytes;
          control.activity();
        }
        control.check();
        await control.wait(write(buffer, length, position));
        control.check();
        transferred += length;
        confirmed?.(position, length);
        control.report(stage, transferred, size);
      } catch (error) { failure ??= error; }
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: Math.min(control.concurrency, Math.max(1, Math.ceil((size - start) / chunkSize))) }, worker));
  for (const result of workers) if (result.status === 'rejected') failure ??= result.reason;
  if (failure) throw failure;
  control.check();
  return transferred;
}

interface Job {
  transferId: string;
  server: string;
  kind: string;
  state: 'running' | 'completed' | 'failed' | 'cancelled';
  progress: TransferProgress;
  startedAt: string;
  updatedAt: string;
  result?: unknown;
  error?: { code: string; message: string; details: Record<string, unknown> };
  resumable: boolean;
  canResume?: () => boolean;
  discard?: () => Promise<void>;
  controller: AbortController;
  run: (options: TransferOptions) => Promise<unknown>;
  pending?: Promise<void>;
}

/** 后台任务只保留在当前 MCP 进程中，避免客户端单次请求超时中断大型传输。 */
export class TransferJobs {
  private readonly jobs = new Map<string, Job>();
  private stopped = false;
  private closing?: Promise<void>;

  start(server: string, kind: string, run: Job['run'], canResume?: () => boolean, discard?: () => Promise<void>) {
    if (this.stopped) throw new AppError('server_stopping', 'The MCP server is shutting down.');
    // 限制的是历史任务记录，不是文件大小或目录内文件数量；仍可续传的失败任务不会被静默淘汰。
    if (this.jobs.size >= 64) {
      const disposable = [...this.jobs.values()].find((job) => job.state === 'completed' || job.state === 'cancelled' || (job.state === 'failed' && !job.discard));
      if (disposable) this.jobs.delete(disposable.transferId);
      else throw new AppError('transfer_queue_full', 'Too many retained transfer tasks. Complete or cancel a task first.');
    }
    const now = new Date().toISOString();
    const job: Job = { transferId: randomUUID(), server, kind, state: 'running', progress: { stage: 'queued', bytesTransferred: 0, totalBytes: 0 }, startedAt: now, updatedAt: now, resumable: Boolean(canResume), canResume, discard, controller: new AbortController(), run };
    this.jobs.set(job.transferId, job);
    this.launch(job);
    return this.status(job.transferId);
  }

  status(id: string) {
    const job = this.require(id);
    const { controller: _controller, run: _run, canResume: _canResume, discard: _discard, pending: _pending, ...view } = job;
    return { ...view, progress: { ...view.progress }, cancellationRequested: job.controller.signal.aborted, canResume: job.resumable && job.state === 'failed' };
  }

  async cancel(id: string) {
    const job = this.require(id);
    if (job.state === 'running') job.controller.abort();
    if (job.state === 'failed') { await job.discard?.(); job.resumable = false; job.state = 'cancelled'; }
    return this.status(id);
  }

  resume(id: string) {
    const job = this.require(id);
    if (this.stopped || job.state !== 'failed' || !job.resumable) throw new AppError('transfer_not_resumable', 'Only a failed resumable upload in this MCP process can be resumed.');
    job.controller = new AbortController();
    job.state = 'running';
    delete job.error;
    delete job.result;
    this.launch(job);
    return this.status(id);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    for (const job of this.jobs.values()) if (job.state === 'running') job.controller.abort();
    this.closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cleanup = async () => {
          await Promise.allSettled([...this.jobs.values()].map((job) => job.pending));
          await Promise.allSettled([...this.jobs.values()].filter((job) => job.state === 'failed').map((job) => job.discard?.()));
        };
        // 正常退出给传输与临时文件清理留出窗口，网络不可达时也不能无限阻塞 MCP 退出。
        await Promise.race([cleanup(), new Promise<void>((resolve) => { timer = setTimeout(resolve, 10_000); })]);
      } finally { clearTimeout(timer); }
    })();
    return this.closing;
  }

  private require(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new AppError('unknown_transfer', 'Unknown transfer ID. Transfer tasks are retained only in the current MCP process.');
    return job;
  }

  private launch(job: Job): void {
    // 总是接住后台 Promise；异常只作为状态返回，不能变成未处理拒绝使 MCP 进程退出。
    job.pending = Promise.resolve().then(() => job.run({ signal: job.controller.signal, onProgress: (progress) => { job.progress = progress; job.updatedAt = new Date().toISOString(); } })).then(
      (result) => { job.result = result; job.state = 'completed'; job.progress.stage = 'completed'; job.updatedAt = new Date().toISOString(); },
      (error: unknown) => {
        const safe = error instanceof AppError ? error : new AppError('transfer_failed', 'Unable to complete the transfer.');
        job.error = { code: safe.code, message: safe.message, details: safe.details };
        job.state = safe.code === 'transfer_cancelled' ? 'cancelled' : 'failed';
        job.resumable = (job.canResume?.() ?? false) && !['source_changed', 'resume_mismatch'].includes(safe.code);
        job.updatedAt = new Date().toISOString();
      },
    );
  }
}
