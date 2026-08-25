import * as pixazo from "@/lib/pixazo";
import * as novai from "@/lib/providers/novai";

export type VideoProvider = "pixazo" | "novai";

export function getVideoProvider(override?: string): VideoProvider {
  const v = (override ?? process.env.VIDEO_PROVIDER ?? "pixazo").toLowerCase();
  if (v === "novai") return "novai";
  return "pixazo";
}

export function getProviderLabel(override?: string) {
  return getVideoProvider(override);
}

export async function submitImageToVideo(
  params: {
    prompt: string;
    imageUrl: string;
    duration: number;
    cameraMotion: string;
  },
  providerOverride?: string,
) {
  const provider = getVideoProvider(providerOverride);
  if (provider === "novai") return novai.submitImageToVideo(params);
  return pixazo.submitImageToVideo(params);
}

export async function checkStatus(requestId: string, providerOverride?: string) {
  const provider = getVideoProvider(providerOverride);
  if (provider === "novai") return novai.checkStatus(requestId);
  return pixazo.checkStatus(requestId);
}

export function resolveProviderFromJob(job: { provider?: string }): VideoProvider {
  if (job.provider === "novai" || job.provider === "pixazo") return job.provider as VideoProvider;
  return getVideoProvider();
}
