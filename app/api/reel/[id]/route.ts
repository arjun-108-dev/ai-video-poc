import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Readable } from "node:stream";
import { EXPORTS_DIR } from "@/lib/store";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/reel/[id]">,
) {
  const { id } = await ctx.params;
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }
  const filePath = path.join(EXPORTS_DIR, `${id}.mp4`);
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) {
    return NextResponse.json({ error: "Reel not found" }, { status: 404 });
  }

  const nodeStream = createReadStream(filePath);
  const webStream = Readable.toWeb(nodeStream) as WebReadableStream<Uint8Array>;

  return new Response(webStream as unknown as ReadableStream, {
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(stat.size),
      "Accept-Ranges": "none",
      "Cache-Control": "private, max-age=3600",
      "Content-Disposition": `inline; filename="reel-${id}.mp4"`,
    },
  });
}
