import { NextResponse } from "next/server";
import { PlanRequestSchema, resolvePreset } from "@/lib/schemas";
import { readImageBase64 } from "@/lib/store";
import { generateReelPlan } from "@/lib/gemma";

export const runtime = "nodejs";
export const maxDuration = 120;

const DEFAULT_MAX_SHOTS = Number(process.env.MAX_SHOTS ?? 6);

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = PlanRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", details: parsed.error.flatten() },
        { status: 400 },
      );
    }
    const req = parsed.data;

    const images: { base64: string; mime: string }[] = [];
    for (const id of req.imageIds) {
      const img = await readImageBase64(id);
      if (!img) {
        return NextResponse.json(
          { error: `Image not found: ${id}` },
          { status: 404 },
        );
      }
      images.push({ base64: img.base64, mime: img.meta.mime });
    }

    const preset = {
      ...resolvePreset(req.targetDuration, DEFAULT_MAX_SHOTS),
      totalDuration: req.targetDuration,
    };

    const plan = await generateReelPlan(req, images, preset);

    return NextResponse.json({
      plan,
      preset,
      planVersion: req.planVersion ?? 1,
    });
  } catch (err) {
    console.error(err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Planning failed" },
      { status: 500 },
    );
  }
}
