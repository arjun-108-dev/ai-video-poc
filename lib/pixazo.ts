const GATEWAY = "https://gateway.pixazo.ai";

export const LTX_MODEL = process.env.LTX_MODEL ?? "ltx-v2-3-free";
const IS_FREE_TIER = LTX_MODEL === "ltx-v2-3-free";

function submitUrl() {
  const custom = process.env.LTX_SUBMIT_PATH;
  if (custom) return `${GATEWAY}${custom}`;
  if (IS_FREE_TIER) {
    return `${GATEWAY}/ltx-2-3-image-to-video/v1/ltx-2-3-image-to-video-request`;
  }
  return `${GATEWAY}/${LTX_MODEL}/v1/image-to-video`;
}

export type PixazoSubmitResult = {
  requestId: string;
  pollingUrl?: string;
  status: string;
};

export class PixazoError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function headers() {
  const key = process.env.PIXAZO_API_KEY;
  if (!key) throw new PixazoError("PIXAZO_API_KEY is not configured", 401);
  return {
    "Content-Type": "application/json",
    "Ocp-Apim-Subscription-Key": key,
  };
}

async function fetchWithBackoff(
  url: string,
  init: RequestInit,
  maxAttempts = 3,
): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const res = await fetch(url, init);
    if (res.status === 429 || res.status >= 500) {
      lastErr = new PixazoError(
        `Pixazo returned ${res.status}`,
        res.status,
      );
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    return res;
  }
  throw lastErr instanceof Error
    ? lastErr
    : new PixazoError("Pixazo request failed", 500);
}

export async function submitImageToVideo(params: {
  prompt: string;
  imageUrl: string;
  duration: number;
  cameraMotion: string;
}): Promise<PixazoSubmitResult> {
  const promptWithMotion = `${params.prompt} Camera motion: ${params.cameraMotion}.`;
  const isLtxVideo = LTX_MODEL === "ltx-video";
  const body: Record<string, unknown> = isLtxVideo
    ? {
        prompt: promptWithMotion,
        image_url: params.imageUrl,
      }
    : {
        prompt: promptWithMotion,
        image_url: params.imageUrl,
        duration: params.duration,
        aspect_ratio: "9:16",
        resolution: process.env.LTX_RESOLUTION ?? (IS_FREE_TIER ? "1080p" : "720p"),
        fps: 24,
        generate_audio: false,
      };

  const res = await fetchWithBackoff(submitUrl(), {
    method: "POST",
    headers: { ...headers(), "Cache-Control": "no-cache" },
    body: JSON.stringify(body),
  });

  if (res.status === 202) {
    const data = (await res.json()) as {
      request_id: string;
      polling_url?: string;
      status: string;
    };
    return {
      requestId: data.request_id,
      pollingUrl: data.polling_url,
      status: data.status,
    };
  }

  let detail = "";
  try {
    detail = await res.text();
  } catch {}
  throw new PixazoError(
    `Pixazo submit failed (${res.status}): ${detail.slice(0, 300)}`,
    res.status,
  );
}

export type PixazoStatus =
  | "QUEUED"
  | "PROCESSING"
  | "COMPLETED"
  | "ERROR"
  | "UNKNOWN";

export async function checkStatus(requestId: string): Promise<{
  status: PixazoStatus;
  mediaUrl?: string;
  error?: string;
}> {
  const key = process.env.PIXAZO_API_KEY;
  if (!key) throw new PixazoError("PIXAZO_API_KEY is not configured", 401);

  const res = await fetch(`${GATEWAY}/v2/requests/status/${requestId}`, {
    headers: { "Ocp-Apim-Subscription-Key": key },
    cache: "no-store",
  });

  if (!res.ok) {
    return {
      status: "UNKNOWN",
      error: `status check failed (${res.status})`,
    };
  }

  const data = (await res.json()) as {
    status?: string;
    output?: { media_url?: string[] };
    error?: string;
  };

  const status = (data.status as PixazoStatus) ?? "UNKNOWN";
  return {
    status,
    mediaUrl: data.output?.media_url?.[0],
    error: status === "ERROR" ? (data.error ?? "generation failed") : undefined,
  };
}
