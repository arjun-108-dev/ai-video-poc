import * as pixazo from "@/lib/pixazo";
import * as novai from "@/lib/providers/novai";
import * as ltxgpu from "@/lib/providers/ltxgpu";

export type VideoProvider = "pixazo" | "novai" | "ltxgpu";

export function getVideoProvider(override?: string): VideoProvider {
  const v = (override ?? process.env.VIDEO_PROVIDER ?? "pixazo").toLowerCase();
  if (v === "novai") return "novai";
  if (v === "ltxgpu" || v === "jarvislabs" || v === "selfhosted") return "ltxgpu";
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
    gatewayUrl?: string;
    uploadUrl?: string;
  },
  providerOverride?: string,
) {
  const provider = getVideoProvider(providerOverride);
  if (provider === "novai") return novai.submitImageToVideo(params);
  if (provider === "ltxgpu") return ltxgpu.submitImageToVideo(params);
  return pixazo.submitImageToVideo(params);
}

export async function checkStatus(requestId: string, providerOverride?: string, gatewayUrl?: string) {
  const provider = getVideoProvider(providerOverride);
  if (provider === "novai") return novai.checkStatus(requestId);
  if (provider === "ltxgpu") return ltxgpu.checkStatus(requestId, gatewayUrl);
  return pixazo.checkStatus(requestId);
}

export function resolveProviderFromJob(job: { provider?: string }): VideoProvider {
  if (job.provider === "novai" || job.provider === "pixazo" || job.provider === "ltxgpu") return job.provider as VideoProvider;
  return getVideoProvider();
}
