/**
 * Server-side client for the local control-plane (control-plane/app.py on :8001).
 * The browser never talks to :8001 — it goes through app/api/vm/[action]/route.ts.
 *
 * Every call throws on non-2xx / unreachable; callers decide whether to hard-fail
 * or fall back to the static JARVISLABS_VIDEO_URL with a warning.
 */

const BASE = (process.env.CONTROL_PLANE_URL ?? "http://127.0.0.1:8001").replace(/\/$/, "");

export type VmResponse = {
  ok: boolean;
  machine_id: string;
  status: string;
  gateway_url?: string;
  region?: string;
  action?: string;
  resumed?: boolean;
  error?: string;
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      cache: "no-store",
    });
  } catch (err) {
    throw new Error(
      `control-plane unreachable at ${BASE} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`control-plane ${path} failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export function ensureRunning(): Promise<VmResponse> {
  return call<VmResponse>("/vm/ensure-running", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wait: true }),
  });
}

export function pause(): Promise<VmResponse> {
  return call<VmResponse>("/vm/pause", { method: "POST" });
}

export function resume(body?: { wait?: boolean; timeout_s?: number }): Promise<VmResponse> {
  return call<VmResponse>("/vm/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? { wait: true }),
  });
}

export function vmStatus(): Promise<VmResponse> {
  return call<VmResponse>("/vm/status");
}
