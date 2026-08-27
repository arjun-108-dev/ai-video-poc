import { NextResponse } from "next/server";
import { getJob, jobOverallStatus, updateJob, type Job } from "@/lib/jobs";
import { checkStatus } from "@/lib/providers";
import { clipPathFor, downloadClip } from "@/lib/stitch";

export const runtime = "nodejs";
export const maxDuration = 60;

const POLL_INTERVAL_MS = 4000;

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/status/[id]">,
) {
  const { id } = await ctx.params;
  let job = await getJob(id);
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }

  if (job.mode === "real" && jobOverallStatus(job) === "generating") {
    const due = !job.lastPolledAt || Date.now() - job.lastPolledAt >= POLL_INTERVAL_MS;
    if (due) {
      const pending = job.shots.filter(
        (s) => s.status === "queued" || s.status === "processing",
      );

      // Parallel network polls, single write — avoid concurrent read-modify-
      // write cycles that corrupt the job file or drop each other's mutations.
      const results = await Promise.all(
        pending.map(async (shot) => {
          if (!shot.requestId) return null;
          try {
            const result = await checkStatus(shot.requestId, job!.provider, job!.gatewayUrl);
            return { shotId: shot.shotId, result };
          } catch (err) {
            console.error("poll failed", shot.shotId, err);
            return null;
          }
        }),
      );
      const resolved: { shotId: string; result: { status: string; mediaUrl?: string; error?: string } }[] = [];
      for (const r of results) if (r) resolved.push(r);

      if (resolved.length > 0) {
        await updateJob(id, (j: Job) => {
          for (const { shotId, result } of resolved) {
            const target = j.shots.find((s) => s.shotId === shotId);
            if (!target) continue;
            if (result.status === "COMPLETED" && result.mediaUrl) {
              target.status = "completed";
              target.mediaUrl = result.mediaUrl;
            } else if (result.status === "ERROR") {
              target.status = "error";
              target.error = result.error;
            } else if (result.status === "PROCESSING") {
              target.status = "processing";
            }
          }
        });
      }

      const refetched = await getJob(id);
      if (!refetched) {
        return NextResponse.json({ error: "Job not found" }, { status: 404 });
      }
      job = refetched;
    }

    const newlyDone = job.shots.filter((s) => s.status === "completed" && s.mediaUrl && !s.clipPath);
    for (const shot of newlyDone) {
      try {
        const dest = clipPathFor(job.id, shot.shotId);
        await downloadClip(shot.mediaUrl!, dest);
        await updateJob(id, (j) => {
          const target = j.shots.find((s) => s.shotId === shot.shotId);
          if (target) target.clipPath = dest;
        });
      } catch (err) {
        console.error("clip download failed", shot.shotId, err);
      }
    }
    {
      const refetched2 = await getJob(id);
      if (refetched2) job = refetched2;
    }

    if (job.shots.some((s) => s.status === "error")) {
      const errors = job.shots.filter((s) => s.status === "error");
      await updateJob(id, (j) => {
        j.error = `${errors.length} shot(s) failed: ${errors.map((s) => s.error).join("; ")}`;
      });
      const refetched3 = await getJob(id);
      if (refetched3) job = refetched3;
    }
  }

  return NextResponse.json({
    jobId: job.id,
    mode: job.mode,
    overall: jobOverallStatus(job),
    error: job.error,
    reelUrl: job.reelUrl,
    shots: job.plan.shots.map((planShot, i) => ({
      ...planShot,
      status: job.shots[i]?.status ?? "pending",
      shotError: job.shots[i]?.error,
    })),
  });
}
