const NOVAI_BASE = process.env.NOVAI_BASE_URL ?? "https://aiapi-pro.com/v1";
const MODEL = "cogvideox-flash";

export type NovaiSubmitResult = {
  requestId: string;
  status: string;
};

export class NovaiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function headers() {
  const key = process.env.NOVAI_API_KEY;
  if (!key) throw new NovaiError("NOVAI_API_KEY is not configured", 401);
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

export async function submitImageToVideo(params: {
  prompt: string;
  imageUrl: string;
  duration: number;
  cameraMotion: string;
}): Promise<NovaiSubmitResult> {
  const promptWithMotion = `${params.prompt} Camera motion: ${params.cameraMotion}.`;
  const body: Record<string, unknown> = {
    model: MODEL,
    prompt: promptWithMotion,
    image_url: params.imageUrl,
  };

  const res = await fetch(`${NOVAI_BASE}/video/generations`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new NovaiError(
      `NovAI submit failed (${res.status}): ${detail.slice(0, 500)}`,
      res.status,
    );
  }

  const data = (await res.json()) as {
    id?: string;
    request_id?: string;
    status?: string;
  };
  const id = data.id ?? data.request_id;
  if (!id) throw new NovaiError(`NovAI response missing id: ${JSON.stringify(data).slice(0, 300)}`, 500);
  return { requestId: id, status: data.status ?? "queued" };
}

export type NovaiStatus = "QUEUED" | "PROCESSING" | "COMPLETED" | "ERROR" | "UNKNOWN";

export async function checkStatus(requestId: string): Promise<{
  status: NovaiStatus;
  mediaUrl?: string;
  error?: string;
}> {
  const key = process.env.NOVAI_API_KEY;
  if (!key) throw new NovaiError("NOVAI_API_KEY is not configured", 401);

  const res = await fetch(`${NOVAI_BASE}/video/generations/${requestId}`, {
    headers: { Authorization: `Bearer ${key}` },
    cache: "no-store",
  });

  if (!res.ok) {
    return { status: "UNKNOWN", error: `status check failed (${res.status})` };
  }

  const data = (await res.json()) as {
    task_status?: string;
    status?: string;
    video_result?: { url?: string }[];
    error?: string;
    message?: string;
  };

  const raw = data.task_status ?? data.status ?? "UNKNOWN";
  const upper = raw.toUpperCase();

  if (upper === "SUCCESS" || upper === "COMPLETED" || upper === "SUCCEEDED") {
    const url = data.video_result?.[0]?.url;
    if (url) return { status: "COMPLETED", mediaUrl: url };
    return { status: "ERROR", error: "No video URL in success response" };
  }
  if (upper === "FAIL" || upper === "FAILED" || upper === "ERROR") {
    return { status: "ERROR", error: data.error ?? data.message ?? "generation failed" };
  }
  if (upper === "PROCESSING" || upper === "QUEUED" || upper === "PENDING") {
    return { status: "PROCESSING" };
  }
  return { status: "UNKNOWN", error: `Unknown status: ${raw}` };
}
