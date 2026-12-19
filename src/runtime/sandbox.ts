import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorMessage, Interrupt, type InterruptPayload } from '../util/errors.js';

export type SandboxStatus =
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'time_limit'
  | 'step_limit'
  | 'no_progress'
  | 'sandbox_error'
  | 'terminated';

export interface SandboxRunOptions {
  mode: 'skill' | 'test';
  modules: Record<string, string>;
  resolutions?: Record<string, string>;
  entry: string;
  skillEntry?: string;
  params?: unknown;
  timeoutMs: number;
  maxSteps: number;
  callApi?: (method: string, args: Record<string, unknown>) => Promise<unknown>;
}

export interface SandboxOutcome {
  ok: boolean;
  status: SandboxStatus;
  result?: unknown;
  reason: string | null;
  error?: string;
  interrupt?: InterruptPayload;
  coverage: string[];
  duration_ms: number;
  stderr?: string;
}

export interface SandboxHandle {
  promise: Promise<SandboxOutcome>;
  /** Push an interrupt into the sandbox. Force-terminates if ignored for too long. */
  sendInterrupt(payload: InterruptPayload, forceAfterMs?: number): void;
  /** Kill the child immediately with a terminal status. */
  terminate(status: SandboxStatus, message: string): void;
}

interface WireMessage {
  type: string;
  [key: string]: unknown;
}

function workerPaths(): { workerPath: string; runtimeDir: string; packageJsonPath: string } {
  const runtimeDir = path.dirname(fileURLToPath(import.meta.url));
  return {
    workerPath: path.join(runtimeDir, 'sandboxWorker.js'),
    runtimeDir,
    packageJsonPath: path.resolve(runtimeDir, '..', '..', 'package.json'),
  };
}

/**
 * Spawns one isolated worker per run. The child runs with Node's permission
 * model (read access only to the compiled runtime directory) and exposes no
 * filesystem, network helper, child_process, env secrets, or raw bot to the
 * vm context. API calls are JSON-only IPC to the parent's Player API.
 */
export class SandboxRunner {
  run(options: SandboxRunOptions): SandboxHandle {
    const { workerPath, runtimeDir, packageJsonPath } = workerPaths();
    const startedAt = Date.now();
    const child: ChildProcess = fork(workerPath, [], {
      execArgv: [
        '--experimental-vm-modules',
        '--experimental-permission',
        `--allow-fs-read=${runtimeDir}`,
        `--allow-fs-read=${packageJsonPath}`,
      ],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: '/nonexistent',
        TMPDIR: '/nonexistent',
        LANG: 'C',
        CRAFTBOT_WORKER: '1',
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
    });

    let settled = false;
    let ready = false;
    let stderr = '';
    let resolveOutcome!: (outcome: SandboxOutcome) => void;
    const promise = new Promise<SandboxOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    let timeoutTimer: NodeJS.Timeout | null = null;
    let forceInterruptTimer: NodeJS.Timeout | null = null;

    const send = (message: WireMessage): void => {
      try {
        if (child.connected) child.send(message);
      } catch {
        // The exit handler will settle the run.
      }
    };

    const cleanupTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceInterruptTimer) clearTimeout(forceInterruptTimer);
      timeoutTimer = null;
      forceInterruptTimer = null;
    };

    const settle = (outcome: Omit<SandboxOutcome, 'duration_ms'>): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const final: SandboxOutcome = {
        ...outcome,
        duration_ms: Date.now() - startedAt,
        ...(stderr ? { stderr: stderr.slice(-2000) } : {}),
      };
      try {
        child.removeAllListeners();
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // no-op
      }
      resolveOutcome(final);
    };

    const terminate = (status: SandboxStatus, message: string, reason?: string | null, interrupt?: InterruptPayload): void => {
      settle({ ok: false, status, reason: reason ?? status, error: message, coverage: [], ...(interrupt ? { interrupt } : {}) });
    };

    const sendInterrupt = (payload: InterruptPayload, forceAfterMs = 2000): void => {
      if (settled) return;
      send({ type: 'interrupt', payload });
      if (forceAfterMs >= 0) {
        if (forceInterruptTimer) clearTimeout(forceInterruptTimer);
        forceInterruptTimer = setTimeout(() => {
          if (!settled) {
            settle({
              ok: false,
              status: 'interrupted',
              reason: payload.reason ?? 'interrupted',
              error: payload.message ?? 'Job interrupted',
              interrupt: payload,
              coverage: [],
            });
          }
        }, forceAfterMs);
      }
    };

    timeoutTimer = setTimeout(() => {
      if (!settled) terminate('time_limit', `Job exceeded time limit of ${options.timeoutMs} ms`, 'time_limit');
    }, Math.max(100, options.timeoutMs));

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 8000) stderr += String(chunk);
    });

    child.on('message', (raw: unknown) => {
      const msg = raw as WireMessage;
      if (!msg || typeof msg.type !== 'string' || settled) return;
      if (msg.type === 'ready') {
        ready = true;
        send({
          type: 'run',
          mode: options.mode,
          modules: options.modules,
          resolutions: options.resolutions ?? {},
          entry: options.entry,
          skillEntry: options.skillEntry,
          params: options.params ?? {},
          maxSteps: options.maxSteps,
        });
        return;
      }
      if (msg.type === 'api') {
        const callId = Number(msg.callId);
        const method = String(msg.method ?? '');
        const args = (msg.args && typeof msg.args === 'object' ? msg.args : {}) as Record<string, unknown>;
        if (!options.callApi) {
          send({ type: 'api_error', callId, error: { code: 'api_error', message: 'API is not available in this sandbox mode' } });
          return;
        }
        Promise.resolve()
          .then(() => options.callApi!(method, args))
          .then((value) => {
            if (!settled) send({ type: 'api_result', callId, value: value === undefined ? null : value });
          })
          .catch((error: unknown) => {
            if (settled) return;
            if (error instanceof Interrupt) {
              send({
                type: 'api_error',
                callId,
                error: {
                  code: 'interrupted',
                  reason: error.reason,
                  message: error.message,
                  payload: error.toPayload(),
                },
              });
            } else {
              send({ type: 'api_error', callId, error: { code: 'api_error', message: errorMessage(error) } });
            }
          });
        return;
      }
      if (msg.type === 'done') {
        const coverage = Array.isArray(msg.coverage) ? msg.coverage.filter((v): v is string => typeof v === 'string') : [];
        if (msg.ok === true) {
          const result = msg.result ?? { ok: true };
          const failedResult = options.mode === 'skill' && typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false;
          settle({
            ok: !failedResult,
            status: failedResult ? 'failed' : 'completed',
            result,
            reason: failedResult ? String((result as { reason?: unknown }).reason ?? 'skill_failed') : null,
            coverage,
          });
        } else if (msg.interrupted === true) {
          const payload = (msg.interrupt && typeof msg.interrupt === 'object' ? msg.interrupt : {
            reason: 'interrupted',
            message: String(msg.error ?? 'Job interrupted'),
            source: 'job',
          }) as InterruptPayload;
          settle({
            ok: false,
            status: 'interrupted',
            reason: payload.reason ?? 'interrupted',
            error: payload.message ?? 'Job interrupted',
            interrupt: payload,
            coverage,
          });
        } else if (msg.status === 'step_limit') {
          settle({ ok: false, status: 'step_limit', reason: 'step_limit', error: String(msg.error ?? 'Step limit exceeded'), coverage });
        } else if (msg.status === 'terminated') {
          settle({ ok: false, status: 'terminated', reason: String(msg.reason ?? 'terminated'), error: String(msg.error ?? 'Sandbox terminated'), coverage });
        } else {
          settle({ ok: false, status: 'sandbox_error', reason: 'sandbox_error', error: String(msg.error ?? 'Sandbox error'), coverage });
        }
        return;
      }
      if (msg.type === 'fatal') {
        settle({ ok: false, status: 'sandbox_error', reason: 'sandbox_error', error: String(msg.error ?? 'Sandbox fatal error'), coverage: [] });
      }
    });

    child.on('error', (error) => {
      settle({ ok: false, status: 'sandbox_error', reason: 'sandbox_error', error: `Sandbox worker error: ${error.message}`, coverage: [] });
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      if (!ready) {
        settle({
          ok: false,
          status: 'sandbox_error',
          reason: 'sandbox_error',
          error: `Sandbox worker failed to start (code ${String(code)}, signal ${String(signal)})`,
          coverage: [],
        });
      } else {
        settle({
          ok: false,
          status: 'sandbox_error',
          reason: 'sandbox_error',
          error: `Sandbox worker exited before completing (code ${String(code)}, signal ${String(signal)})`,
          coverage: [],
        });
      }
    });

    return { promise, sendInterrupt, terminate };
  }
}
