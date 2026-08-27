import { NextResponse } from "next/server";
import path from "node:path";
import { ReelPlanSchema } from "@/lib/schemas";
import type { StoredImage } from "@/lib/store";
import {
  createJob,
  type Job,
  type ShotState,
} from "@/lib/jobs";
import { newId, readImageMeta, incrementPixazoUsage } from "@/lib/store";
import { getVideoProvider, submitImageToVideo } from "@/lib/providers";
import { ensureRunning } from "@/lib/control-plane";
import { OUTPUT_BUCKET, getPresignedPutUrl, isStorageConfigured } from "@/lib/storage";

export const runtime = "nodejs";
export const maxDuration = 600;

const MOCK_VIDEO = process.env.MOCK_VIDEO !== "false";
const MOCK_CLIP_NAMES = ["mock-shot-1.mp4", "mock-shot-2.mp4", "mock-shot-3.mp4"];

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { imageIds?: string[]; plan?: unknown; provider?: string };
    const providerOverride = body.provider;
    const imageIds = body.imageIds ?? [];
    const planResult = ReelPlanSchema.safeParse(body.plan);
    if (imageIds.length === 0 || !planResult.success) {
      return NextResponse.json(
        { error: "imageIds and a valid plan are required" },
        { status: 400 },
      );
    }
    const plan = planResult.data;

    if (MOCK_VIDEO) {
      const jobId = newId();
      const shots: ShotState[] = plan.shots.map((shot, i) => ({
        shotId: shot.id,
        status: "completed",
        clipPath: path.join(
          process.cwd(),
          "public",
          "mocks",
          MOCK_CLIP_NAMES[i % MOCK_CLIP_NAMES.length],
        ),
      }));
      const job: Job = {
        id: jobId,
        mode: "mock",
        createdAt: new Date().toISOString(),
        plan,
        imageIds,
        shots,
        lastPolledAt: Date.now(),
      };
      await createJob(job);
      return NextResponse.json({ jobId, mode: "mock" }, { status: 201 });
    }

    const metas: (StoredImage | null)[] = await Promise.all(
      imageIds.map((id) => readImageMeta(id)),
    );
    for (let i = 0; i < metas.length; i++) {
      if (!metas[i]?.remoteUrl) {
        return NextResponse.json(
          {
            error: `Image ${i} has no public URL. Configure Supabase so uploads get a signed URL for the video API.`,
          },
          { status: 400 },
        );
      }
    }

    const provider = getVideoProvider(providerOverride ?? process.env.VIDEO_PROVIDER ?? "pixazo");
    // Self-hosted LTX: wake the GPU (resume + model load) before submitting shots, and pin
    // the (rotating) gateway URL onto the job so status polling never hits a stale env URL.
    let gatewayUrl: string | undefined;
    if (provider === "ltxgpu") {
      try {
        const vm = await ensureRunning();
        gatewayUrl = vm.gateway_url;
        console.log(
          `[generate] control-plane ensure-running -> ${vm.status} (action=${vm.action ?? "none"}, machine=${vm.machine_id}, gateway=${gatewayUrl ?? "none"})`,
        );
      } catch (err) {
        console.warn(
          `[generate] control-plane ensure-running failed (${err instanceof Error ? err.message : err}) — falling back to static JARVISLABS_VIDEO_URL`,
        );
      }
    }

    const jobId = newId();
    // For ltxgpu: pre-create clip S3 keys + presigned PUTs so GPU *pushes* instead of Next.js pulling from /media
    const usePush = provider === "ltxgpu" && isStorageConfigured() && !MOCK_VIDEO;
    const presignedPuts: (string | null)[] = [];
    const clipKeys: string[] = [];
    if (usePush) {
      for (let i = 0; i < plan.shots.length; i++) {
        const key = `clips/${jobId}/${plan.shots[i].id}.mp4`;
        clipKeys.push(key);
        const put = await getPresignedPutUrl(OUTPUT_BUCKET, key, "video/mp4", 60 * 60 * 2);
        presignedPuts.push(put);
        if (!put) console.warn(`[generate] failed to create presigned PUT for ${key} — will fallback to pull`);
      }
    }
    const shots: ShotState[] = plan.shots.map((shot, i) => ({
      shotId: shot.id,
      status: "pending" as const,
      clipKey: clipKeys[i],
    }));

    const job: Job = {
      id: jobId,
      mode: "real",
      createdAt: new Date().toISOString(),
      plan,
      imageIds,
      shots,
      lastPolledAt: Date.now(),
      provider,
      gatewayUrl,
    };

    let submitted = 0;
    try {
      for (let i = 0; i < plan.shots.length; i++) {
        const shot = plan.shots[i];
        const imageUrl = metas[shot.sourceImageIndex]!.remoteUrl!;
        const uploadUrl = presignedPuts[i] ?? undefined;
        const result = await submitImageToVideo(
          {
            prompt: shot.prompt,
            imageUrl,
            duration: shot.duration,
            cameraMotion: shot.cameraMotion,
            uploadUrl,
            gatewayUrl,
          },
          providerOverride,
        );
        shots[i] = {
          ...shots[i],
          status: "queued",
          requestId: result.requestId,
          mediaUrl: (result as { pollingUrl?: string }).pollingUrl,
        };
        // If we have a PUT url, the final mediaUrl after completion will be s3://... — keep clipKey
        if (uploadUrl) shots[i].clipKey = clipKeys[i];
        submitted++;
      }
    } catch (err) {
      job.error =
        err instanceof Error
          ? `Submitted ${submitted}/${plan.shots.length} shots before failing: ${err.message}`
          : "Submission failed";
    }

    await incrementPixazoUsage(submitted);
    await createJob(job);
    return NextResponse.json(
      { jobId, mode: "real", submitted, total: plan.shots.length },
      { status: 201 },
    );
  } catch (err) {
    console.error(err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Generation failed to start" },
      { status: 500 },
    );
  }
}
