import { NextResponse } from "next/server";
import { vmStatus } from "@/lib/control-plane";

export const runtime = "nodejs";
export const maxDuration = 30;

type Health = {
  ok?: boolean;
  model_loaded?: boolean;
  model_error?: string | null;
  vram_mb?: number | null;
  uptime_s?: number | null;
};

export async function GET() {
  let vm: Awaited<ReturnType<typeof vmStatus>>;
  try {
    vm = await vmStatus();
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "control-plane unavailable",
      },
      { status: 502 }
    );
  }

  const gateway = (vm as { gateway_url?: string }).gateway_url as
    | string
    | undefined;

  let health: Health | null = null;
  if (gateway) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${gateway.replace(/\/$/, "")}/health`, {
        cache: "no-store",
        signal: controller.signal,
      });
      clearTimeout(t);
      if (res.ok) {
        health = (await res.json()) as Health;
      }
    } catch {
      health = null;
    }
  }

  return NextResponse.json({
    vm_status: vm.status as string,
    gateway_url: gateway ?? null,
    gateway_ok: Boolean(health?.ok),
    model_loaded: Boolean(health?.model_loaded),
    model_error: (health?.model_error as string | null) ?? null,
    vram_mb:
      typeof health?.vram_mb === "number" ? (health.vram_mb as number) : null,
    uptime_s:
      typeof health?.uptime_s === "number"
        ? (health.uptime_s as number)
        : null,
  });
}
