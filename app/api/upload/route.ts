import { promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import {
  UPLOADS_DIR,
  ensureDirs,
  newId,
  writeJson,
  type StoredImage,
} from "@/lib/store";
import { isStorageConfigured, uploadToBucket } from "@/lib/storage";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_FILES = 5;
const MAX_SIZE = 10 * 1024 * 1024;
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function POST(request: Request) {
  try {
    const form = await request.formData();
    const files = form.getAll("files").filter((f): f is File => f instanceof File);
    if (files.length === 0) {
      return NextResponse.json({ error: "No files provided" }, { status: 400 });
    }
    if (files.length > MAX_FILES) {
      return NextResponse.json(
        { error: `Maximum ${MAX_FILES} images allowed` },
        { status: 400 },
      );
    }

    await ensureDirs();
    const stored: StoredImage[] = [];

    for (const file of files) {
      if (!ALLOWED.has(file.type)) {
        return NextResponse.json(
          { error: `Unsupported file type: ${file.type}` },
          { status: 400 },
        );
      }
      if (file.size > MAX_SIZE) {
        return NextResponse.json(
          { error: `${file.name} exceeds 10MB` },
          { status: 400 },
        );
      }

      const id = newId();
      const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
      const localPath = path.join(UPLOADS_DIR, `${id}.${ext}`);
      const buf = Buffer.from(await file.arrayBuffer());
      await fs.writeFile(localPath, buf);

      const meta: StoredImage = {
        id,
        name: file.name,
        mime: file.type,
        size: file.size,
        localPath,
      };

      if (isStorageConfigured()) {
        try {
          const remote = await uploadToBucket(
            process.env.SUPABASE_INPUT_BUCKET ?? "reels-inputs",
            `uploads/${id}.${ext}`,
            buf,
            file.type,
          );
          if (remote) {
            meta.remoteUrl = remote.signedUrl;
            meta.remotePath = remote.path;
          }
        } catch (err) {
          console.error("Bucket upload failed, using local only:", err);
        }
      }

      await writeJson(path.join(UPLOADS_DIR, `${id}.json`), meta);
      stored.push(meta);
    }

    return NextResponse.json({
      images: stored.map((s) => ({
        id: s.id,
        name: s.name,
        hasRemoteUrl: Boolean(s.remoteUrl),
      })),
    });
  } catch (err) {
    console.error(err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Upload failed" },
      { status: 500 },
    );
  }
}
