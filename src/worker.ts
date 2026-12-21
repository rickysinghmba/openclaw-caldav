import { parentPort, workerData } from "node:worker_threads";
import { expandObjects, expandTasks, inspectObject, type ExpandRequest, type TaskRequest } from "./ics.js";

/**
 * Runs in a worker thread. Calendar text comes from a server and from people who send
 * invitations, so it is parsed here, away from the gateway's main thread, where it can be
 * stopped from outside if it takes too long or uses too much memory.
 */
export type WorkerJob =
  | { op: "expand"; request: ExpandRequest }
  | { op: "tasks"; request: TaskRequest }
  | { op: "inspect"; ics: string };

const job = workerData as WorkerJob;
try {
  const result =
    job.op === "expand" ? await expandObjects(job.request) : job.op === "tasks" ? expandTasks(job.request) : inspectObject(job.ics);
  parentPort?.postMessage({ ok: true, result });
} catch {
  // Never pass on error text built from calendar data.
  parentPort?.postMessage({ ok: false });
}
