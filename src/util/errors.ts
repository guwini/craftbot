export interface InterruptPayload {
  reason: string;
  message: string;
  source: string;
  watcher?: string;
  job_id?: string;
}

/**
 * Thrown at the next Player API call or guard.check() after a watcher or
 * jobs_interrupt asks a skill to stop. Control returns to the LLM.
 */
export class Interrupt extends Error {
  readonly code = 'interrupted';
  readonly reason: string;
  readonly source: string;
  readonly watcher?: string;
  readonly job_id?: string;

  constructor(payload: InterruptPayload) {
    super(payload.message);
    this.name = 'Interrupt';
    this.reason = payload.reason;
    this.source = payload.source;
    this.watcher = payload.watcher;
    this.job_id = payload.job_id;
  }

  toPayload(): InterruptPayload {
    return {
      reason: this.reason,
      message: this.message,
      source: this.source,
      ...(this.watcher ? { watcher: this.watcher } : {}),
      ...(this.job_id ? { job_id: this.job_id } : {}),
    };
  }
}

export class CraftbotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CraftbotError';
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
