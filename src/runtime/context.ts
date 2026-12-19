import { Interrupt, type InterruptPayload } from '../util/errors.js';

/**
 * Execution context for one skill job. MCP tool calls run without a job
 * context; sandbox RPC calls always carry the active job's context.
 */
export interface JobContext {
  jobId: string;
  signal: AbortSignal;
  interrupt: InterruptPayload | null;
  /** Throws Interrupt when the job has been interrupted. */
  checkInterrupt(): void;
}

export function interruptFromContext(ctx: JobContext): Interrupt {
  const payload: InterruptPayload = ctx.interrupt ?? {
    reason: 'interrupted',
    message: 'Job was interrupted.',
    source: 'job',
    job_id: ctx.jobId,
  };
  return new Interrupt(payload);
}

export function throwIfInterrupted(ctx: JobContext | undefined | null): void {
  if (!ctx) return;
  if (ctx.interrupt || ctx.signal.aborted) {
    throw interruptFromContext(ctx);
  }
}

/** Race a promise against an abort signal / interrupt flag. */
export function raceAbort<T>(promise: Promise<T>, ctx?: JobContext | null): Promise<T> {
  if (!ctx) return promise;
  throwIfInterrupted(ctx);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      try {
        throwIfInterrupted(ctx);
      } catch (error) {
        reject(error);
      }
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        ctx.signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        ctx.signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function delay(ms: number, ctx?: JobContext | null): Promise<void> {
  if (ms <= 0) {
    throwIfInterrupted(ctx);
    return Promise.resolve();
  }
  if (!ctx) return new Promise((resolve) => setTimeout(resolve, ms));
  throwIfInterrupted(ctx);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      try {
        throwIfInterrupted(ctx);
      } catch (error) {
        reject(error);
      }
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, reason: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
