/**
 * Self-hosted LTX provider — talks to the FastAPI gateway on the JarvisLabs
 * RTX Pro 6000 instance (port 6006 -> https://<id>.notebooksll.jarvislabs.net).
 *
 * Contract mirrors pixazo/novai so lib/providers/index.ts can dispatch uniformly.
 * Env:
 *   JARVISLABS_VIDEO_URL  e.g. https://abc123.notebooksll.jarvislabs.net
 *   JARVISLABS_API_KEY    optional bearer/shared-secret if you put auth in front
 */

export type LtxGpuSubmitResult = {
  requestId: string;
  status: string;
};

export class LtxGpuError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function baseUrl(override?: string): string {
  const u = (override ?? process.env.JARVISLABS_VIDEO_URL ?? "").replace(/\/$/, "");
  if (!u) throw new LtxGpuError("JARVISLABS_VIDEO_URL is not configured (and no gateway override provided)", 500);
  return u;
}

export function resolveGatewayUrl(explicit?: string): string | null {
  if (explicit) return explicit.replace(/\/$/, "");
  return (process.env.JARVISLABS_VIDEO_URL ?? "").replace(/\/$/, "") || null;
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  const tok = process.env.JARVISLABS_API_KEY;
  if (tok) h["Authorization"] = `Bearer ${tok}`;
  return h;
}

export async function submitImageToVideo(params: {
  prompt: string;
  imageUrl: string;
  duration: number;
  cameraMotion: string;
  gatewayUrl?: string;
  uploadUrl?: string;
}): Promise<LtxGpuSubmitResult> {
  const url = `${baseUrl(params.gatewayUrl)}/generate`;
  const promptWithMotion =
    params.cameraMotion && params.cameraMotion !== "static tripod"
      ? `${params.prompt} Camera motion: ${params.cameraMotion}.`
      : params.prompt;

  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      prompt: promptWithMotion,
      image_url: params.imageUrl,
      duration: params.duration,
      cameraMotion: params.cameraMotion,
      upload_url: params.uploadUrl,
    }),
    cache: "no-store",
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new LtxGpuError(
      `ltxgpu submit failed (${res.status}): ${detail.slice(0, 500)}`,
      res.status,
    );
  }

  const data = (await res.json()) as { request_id?: string; requestId?: string; status?: string };
  const id = data.request_id ?? data.requestId;
  if (!id) throw new LtxGpuError(`ltxgpu response missing request_id: ${JSON.stringify(data).slice(0, 300)}`, 500);
  return { requestId: id, status: data.status ?? "queued" };
}

export type LtxGpuStatus = "QUEUED" | "PROCESSING" | "COMPLETED" | "ERROR" | "UNKNOWN";

export async function checkStatus(requestId: string, gatewayUrl?: string): Promise<{
  status: LtxGpuStatus;
  mediaUrl?: string;
  error?: string;
}> {
  const url = `${baseUrl(gatewayUrl)}/status/${encodeURIComponent(requestId)}`;

  const res = await fetch(url, {
    headers: authHeaders(),
    cache: "no-store",
  });

  if (!res.ok) {
    return { status: "UNKNOWN", error: `ltxgpu status check failed (${res.status})` };
  }

  const data = (await res.json()) as {
    status?: string;
    media_url?: string;
    mediaUrl?: string;
    error?: string;
    metrics?: unknown;
  };

  const raw = (data.status ?? "UNKNOWN").toString().toUpperCase();
  // Gateway uses lowercase: queued/processing/completed/error
  if (raw === "COMPLETED") {
    const mu = data.media_url ?? data.mediaUrl;
    if (!mu) return { status: "ERROR", error: "completed but no media_url" };
    // Push flow: GPU PUTs to S3 and returns s3://bucket/key — stitch will download via SDK, not fetch
    if (mu.startsWith("s3://")) return { status: "COMPLETED", mediaUrl: mu };
    // Pull fallback: media_url is "/media/<file>" (relative). Expand to proxied URL.
    // Direct IP (151.x) is firewalled and times out with UND_ERR_CONNECT_TIMEOUT.
    const proxiedBase = baseUrl(gatewayUrl);
    const abs = mu.startsWith("http") ? mu : `${proxiedBase}${mu}`;
    return { status: "COMPLETED", mediaUrl: abs };
  }
  if (raw === "ERROR") {
    return { status: "ERROR", error: data.error ?? "generation failed" };
  }
  if (raw === "PROCESSING" || raw === "QUEUED") {
    return { status: "PROCESSING" };
  }
  return { status: "UNKNOWN", error: `Unknown status: ${raw}` };
}

// Re-export for diagnostics (health/report passthrough if needed elsewhere)
export function getGatewayBaseUrl(explicit?: string): string | null {
  return resolveGatewayUrl(explicit);
}
