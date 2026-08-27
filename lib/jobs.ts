import path from "node:path";
import { JOBS_DIR, ensureDirs, readJson, writeJson } from "./store";
import type { ReelPlan } from "./schemas";

export type ShotState = {
  shotId: string;
  status: "pending" | "queued" | "processing" | "completed" | "error";
  requestId?: string;
  mediaUrl?: string;
  clipPath?: string;
  clipKey?: string;
  error?: string;
};

export type Job = {
  id: string;
  mode: "mock" | "real";
  createdAt: string;
  plan: ReelPlan;
  imageIds: string[];
  shots: ShotState[];
  reelUrl?: string;
  error?: string;
  lastPolledAt?: number;
  provider?: string;
  gatewayUrl?: string;
};

// Per-job async mutex: serializes read-modify-write access to the same job file
// so concurrent updateJob calls never interleave writes or drop each other's
// mutations (the status route polls several shots in parallel per tick).
const jobLocks = new Map<string, Promise<void>>();

function withJobLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = jobLocks.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  jobLocks.set(
    id,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export async function createJob(job: Job) {
  await withJobLock(job.id, async () => {
    await ensureDirs();
    await writeJson(path.join(JOBS_DIR, `${job.id}.json`), job);
  });
}

export async function getJob(id: string): Promise<Job | null> {
  return readJson<Job>(path.join(JOBS_DIR, `${id}.json`));
}

export async function updateJob(id: string, mutate: (job: Job) => void): Promise<Job | null> {
  return withJobLock(id, async () => {
    const job = await getJob(id);
    if (!job) return null;
    mutate(job);
    job.lastPolledAt = Date.now();
    await writeJson(path.join(JOBS_DIR, `${id}.json`), job);
    return job;
  });
}

export function jobOverallStatus(job: Job) {
  if (job.error) return "error";
  if (job.reelUrl) return "done";
  if (job.shots.every((s) => s.status === "completed")) return "ready_to_export";
  if (job.shots.some((s) => s.status === "error")) return "partial_error";
  return "generating";
}
