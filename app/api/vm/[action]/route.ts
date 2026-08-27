import { NextRequest, NextResponse } from "next/server";
import { ensureRunning, pause, resume, vmStatus, type VmResponse } from "@/lib/control-plane";

export const runtime = "nodejs";
export const maxDuration = 600;

const POST_ACTIONS = new Set(["ensure-running", "pause", "resume", "status"]);

export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ action: string }> },
) {
  const { action } = await ctx.params;
  if (action !== "status") {
    return NextResponse.json({ error: `Unsupported action: ${action}` }, { status: 400 });
  }
  try {
    return NextResponse.json(await vmStatus());
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "control-plane unavailable" },
      { status: 502 },
    );
  }
}

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ action: string }> },
) {
  const { action } = await ctx.params;
  if (!POST_ACTIONS.has(action)) {
    return NextResponse.json({ error: `Unsupported action: ${action}` }, { status: 400 });
  }
  try {
    let data: VmResponse;
    if (action === "ensure-running") data = await ensureRunning();
    else if (action === "pause") data = await pause();
    else if (action === "resume") data = await resume(await req.json().catch(() => undefined));
    else data = await vmStatus();
    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "control-plane unavailable" },
      { status: 502 },
    );
  }
}
