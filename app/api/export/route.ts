import { promises as fs } from "node:fs";
import { NextResponse } from "next/server";
import { getJob, jobOverallStatus, updateJob } from "@/lib/jobs";
import {
  clipPathFor,
  exportPathFor,
  stitchReel,
  downloadClip,
} from "@/lib/stitch";
import { uploadToBucket } from "@/lib/storage";
import { pause as controlPlanePause } from "@/lib/control-plane";

export const runtime = "nodejs";
export const maxDuration = 300;

const OUTPUT_BUCKET_NAME =
  process.env.SUPABASE_OUTPUT_BUCKET ?? "reels-outputs";

function fireAndForgetPause(jobId: string, gatewayUrl?: string) {
  const gateway = gatewayUrl || process.env.JARVISLABS_VIDEO_URL;
  void (async () => {
    try {
      const res = await controlPlanePause();
      console.log(`[export] control-plane /vm/pause ok (${res.status}) for job ${jobId}`);
    } catch (err) {
      console.warn(
        `[export] control-plane /vm/pause failed (${err instanceof Error ? err.message : err})`,
      );
    }
    if (gateway) {
      try {
        const r = await fetch(`${gateway.replace(/\/$/, "")}/admin/pause`, {
          method: "POST",
          cache: "no-store",
        });
        console.log(`[export] GPU /admin/pause -> ${r.status} for job ${jobId}`);
      } catch (err) {
        console.warn(
          `[export] GPU /admin/pause failed (${err instanceof Error ? err.message : err})`,
        );
      }
    }
  })();
}

export async function POST(request: Request) {
  try {
    const { jobId, force } = (await request.json()) as { jobId?: string; force?: boolean };
    if (!jobId) {
      return NextResponse.json({ error: "jobId required" }, { status: 400 });
    }
    let job = await getJob(jobId);
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    const overall = jobOverallStatus(job);
    if (overall !== "ready_to_export" && !job.reelUrl && !force) {
      return NextResponse.json(
        { error: `Job not ready to export (status: ${overall})` },
        { status: 409 },
      );
    }

    if (!job.reelUrl || force) {
      const localClips: string[] = [];
      for (let i = 0; i < job.plan.shots.length; i++) {
        const shotState = job.shots[i];
        let p = shotState.clipPath;
        if (!p || !(await fs.stat(p).catch(() => null))) {
          if (shotState.mediaUrl) {
            p = clipPathFor(job.id, shotState.shotId);
            await downloadClip(shotState.mediaUrl, p);
          } else {
            return NextResponse.json(
              { error: `Clip missing for ${shotState.shotId}` },
              { status: 500 },
            );
          }
        }
        localClips.push(p);
      }

      const output = exportPathFor(job.id);
      await stitchReel(
        localClips,
        job.plan.shots.map((s) => s.duration),
        job.plan.shots.map((s) => s.transition),
        output,
      );

      let reelUrl = `/api/reel/${job.id}`;
      try {
        const buf = await fs.readFile(output);
        const remote = await uploadToBucket(
          OUTPUT_BUCKET_NAME,
          `reels/${job.id}.mp4`,
          buf,
          "video/mp4",
        );
        if (remote?.signedUrl) reelUrl = remote.signedUrl;
      } catch (err) {
        console.error("Reel bucket upload failed, serving locally:", err);
      }

      await updateJob(job.id, (j) => {
        j.reelUrl = `/api/reel/${j.id}`;
      });
      job = (await getJob(job.id))!;

      // Stitch + upload succeeded — fire-and-forget: pause the VM via the control-plane
      // and ask the GPU to drain + self-pause. Never blocks the export response.
      fireAndForgetPause(job.id, job.gatewayUrl);

      return NextResponse.json({
        reelUrl,
        localReelUrl: `/api/reel/${job.id}`,
        durationSec: job.plan.totalDuration,
      });
    }

    return NextResponse.json({
      reelUrl: job.reelUrl,
      durationSec: job.plan.totalDuration,
    });
  } catch (err) {
    console.error(err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Export failed" },
      { status: 500 },
    );
  }
}
