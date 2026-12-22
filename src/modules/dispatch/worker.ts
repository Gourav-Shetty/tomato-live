import { Worker, type ConnectionOptions } from "bullmq";
import {
  dispatchOrder,
  type DispatchDeps,
  type DispatchResult,
} from "./dispatchService.js";
import {
  DISPATCH_JOB_NAME,
  DISPATCH_QUEUE_NAME,
  redisConnectionFromUrl,
  type DispatchJobData,
} from "./queue.js";

/** The worker needs the dispatch deps plus the Redis URL for its own connection. */
export type DispatchWorkerDeps = DispatchDeps & { redisUrl: string };

/**
 * Connection options for any BullMQ worker.
 *
 * A worker's connection blocks (BRPOPLPUSH-style commands), so it must be its
 * own connection and never the application's normal Redis client; BullMQ's
 * documented guidance is also `maxRetriesPerRequest: null`. Shared by the
 * dispatch and offer-timeout workers so both behave the same.
 */
export function workerConnection(redisUrl: string): ConnectionOptions {
  return {
    ...redisConnectionFromUrl(redisUrl),
    maxRetriesPerRequest: null,
  };
}

/** The parts of a BullMQ job the processor reads; keeps it callable in tests. */
export type DispatchJobLike = { name: string; data: DispatchJobData };

/**
 * Processor for one job from the `dispatch` queue.
 *
 * Only `dispatch` jobs are handled here; offer timeouts live on their own
 * queue and are consumed by the timeout worker.
 */
export async function processDispatchJob(
  deps: DispatchDeps,
  job: DispatchJobLike,
): Promise<DispatchResult | undefined> {
  if (job.name !== DISPATCH_JOB_NAME) return undefined;
  return dispatchOrder(deps, job.data.orderId);
}

/**
 * Create the dispatch worker.
 *
 * BullMQ manages this worker's own connection (a blocking connection must not
 * be the application's normal Redis client), so only connection options are
 * passed and `maxRetriesPerRequest: null` follows BullMQ's documented guidance.
 * Connection and job failures are reported to `onError` instead of crashing
 * the process.
 */
export function createDispatchWorker(deps: DispatchWorkerDeps): Worker<DispatchJobData> {
  const worker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    (job) => processDispatchJob(deps, job),
    {
      connection: workerConnection(deps.redisUrl),
    },
  );
  worker.on("error", (error) => deps.onError?.(error));
  worker.on("failed", (_job, error) => deps.onError?.(error));
  return worker;
}
