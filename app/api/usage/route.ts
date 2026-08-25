import { NextResponse } from "next/server";
import { getUsage } from "@/lib/store";

export const runtime = "nodejs";

export async function GET() {
  const usage = await getUsage();
  return NextResponse.json({
    pixazoCalls: usage.pixazoCalls,
    estimatedLimit: 100,
    mockVideo: process.env.MOCK_VIDEO !== "false",
    videoProvider: process.env.VIDEO_PROVIDER ?? "pixazo",
    storageConfigured: Boolean(
      process.env.SUPABASE_BUCKET_ENDPOINT &&
        process.env.SUPABASE_BUCKET_ACCESS_KEY &&
        process.env.SUPABASE_BUCKET_ACCESS_SECRET,
    ),
    gemmaConfigured: Boolean(process.env.GEMINI_API_KEY),
    novaiConfigured: Boolean(process.env.NOVAI_API_KEY),
  });
}
