import { Worker } from "node:worker_threads";
import type { ExpandRequest, ExpandResult, TaskRequest, TaskResult } from "./ics.js";
import { CaldavError } from "./settings.js";
import type { WorkerJob } from "./worker.js";

/** Hard limit for one job. The worker also keeps its own, shorter, soft limit. */
const HARD_TIMEOUT_MS = 8_000;

/**
 * Runs one parsing job in a worker thread and waits for its answer. The worker is stopped
 * from outside when it runs past the time limit, when the request is cancelled, or when it
 * exceeds its memory limit, so calendar data can never hold up the gateway itself.
 */
async function runIsolated<T>(job: WorkerJob, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
  options.signal?.throwIfAborted();
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    workerData: job,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const tooMuch = () =>
        reject(
          new CaldavError(
            "too_much_work",
            "The calendar holds more than could be read within the limits. Ask for a shorter range or a single calendar.",
          ),
        );
      timer = setTimeout(tooMuch, options.timeoutMs ?? HARD_TIMEOUT_MS);
      onAbort = () => reject(options.signal?.reason ?? new Error("cancelled"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      worker.once("message", (message: { ok: boolean; result?: T }) => {
        if (message?.ok) {
          resolve(message.result as T);
        } else {
          reject(new CaldavError("bad_response", "The calendar data could not be read."));
        }
      });
      // An error here is the worker running out of memory or failing to start.
      worker.once("error", tooMuch);
      worker.once("exit", (code) => {
        if (code !== 0) {
          tooMuch();
        }
      });
    });
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      options.signal?.removeEventListener("abort", onAbort);
    }
    void worker.terminate();
  }
}

export function expandIsolated(request: ExpandRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<ExpandResult> {
  return runIsolated<ExpandResult>({ op: "expand", request }, options);
}

export function inspectIsolated(ics: string, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{ title: string; series: boolean }> {
  return runIsolated<{ title: string; series: boolean }>({ op: "inspect", ics }, options);
}

export function tasksIsolated(request: TaskRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<TaskResult> {
  return runIsolated<TaskResult>({ op: "tasks", request }, options);
}
