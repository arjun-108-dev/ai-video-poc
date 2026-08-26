import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { EXPORTS_DIR, CLIPS_DIR, ensureDirs } from "./store";
import { downloadFromBucket, parseS3Url } from "./storage";

const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const TRANSITION_SEC = 0.5;

function run(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(/* turbopackIgnore: true */ FFMPEG, args, {
      windowsHide: true,
    });
    let stderr = "";
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-800)}`));
    });
  });
}

export async function downloadClip(url: string, dest: string) {
  await fs.mkdir(path.dirname(dest), { recursive: true });

  // Push flow: GPU PUTs to S3 and returns s3://bucket/key — download via SDK (no VM fetch, no Cloudflare)
  if (url.startsWith("s3://")) {
    const parsed = parseS3Url(url);
    if (!parsed) throw new Error(`invalid s3 url: ${url}`);
    // Retry S3 GET (file may not be fully consistent for ~1s after PUT)
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await downloadFromBucket(parsed.bucket, parsed.key, dest);
        return dest;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`s3 download retry ${attempt + 1}/3 for ${url}: ${msg}`);
        if (attempt < 2) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`s3 download failed for ${url}`);
  }

  // Build candidates: proxied URL first (always reachable), direct IP second
  // as optional fallback. Previously we did the opposite — direct first —
  // which caused UND_ERR_CONNECT_TIMEOUT (Connect Timeout Error 151.185.34.24:6006)
  // because 6006 is firewalled; only the notebooksll proxy is public.
  const proxiedBase = process.env.JARVISLABS_VIDEO_URL?.replace(/\/$/, "");
  const directBase = process.env.JARVISLABS_DIRECT_URL?.replace(/\/$/, "");
  const candidates: string[] = [];
  const seen = new Set<string>();

  const push = (u: string) => {
    if (!seen.has(u)) {
      seen.add(u);
      candidates.push(u);
    }
  };

  // 1. original url (now proxied, after ltxgpu fix)
  push(url);

  // 2. proxied counterpart (if url was direct, add proxied)
  if (proxiedBase) {
    try {
      const orig = new URL(url);
      const proxied = new URL(orig.pathname + orig.search, proxiedBase);
      push(proxied.toString());
    } catch {}
  }

  // 3. direct counterpart — last resort only
  if (directBase) {
    try {
      const orig = new URL(url);
      const direct = new URL(orig.pathname + orig.search, directBase);
      push(direct.toString());
    } catch {}
  }

  // If url was direct and proxied exists, prefer proxied first
  if (proxiedBase && url.includes(":6006") && candidates.length > 1) {
    const proxiedFirst = candidates.find((c) => c.includes("notebooksll") || c.includes("notebooksc"));
    if (proxiedFirst) {
      const idx = candidates.indexOf(proxiedFirst);
      if (idx > 0) {
        candidates.splice(idx, 1);
        candidates.unshift(proxiedFirst);
      }
    }
  }

  let lastErr: unknown = null;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 120_000);
        const res = await fetch(candidate, { signal: controller.signal });
        clearTimeout(t);
        if (!res.ok) throw new Error(`clip download failed (${res.status}) for ${candidate}`);
        if (!res.body) throw new Error(`no body for ${candidate}`);

        // Stream to file instead of buffering whole clip in memory
        const { createWriteStream } = await import("node:fs");
        await new Promise<void>((resolve, reject) => {
          const ws = createWriteStream(dest);
          const reader = res.body!.getReader();
          const pump = async () => {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) ws.write(Buffer.from(value));
              }
              ws.end(resolve);
            } catch (e) {
              ws.destroy();
              reject(e);
            }
          };
          ws.on("error", reject);
          pump().catch(reject);
        });
        return dest;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        // Don't retry on 4xx
        if (msg.includes("(404)") || msg.includes("(403)")) break;
        if (attempt < 2) {
          const delay = 1000 * 2 ** attempt;
          console.warn(`clip download retry ${attempt + 1}/3 for ${candidate}: ${msg} — waiting ${delay}ms`);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`clip download failed for ${url}: ${String(lastErr)}`);
}

export function clipPathFor(jobId: string, shotId: string) {
  return path.join(CLIPS_DIR, jobId, `${shotId}.mp4`);
}

export function exportPathFor(jobId: string) {
  return path.join(EXPORTS_DIR, `${jobId}.mp4`);
}

const XFADE_MAP: Record<string, string> = {
  cut: "fade",
  fade: "fade",
  zoom: "smoothright",
  slide: "slideleft",
};

async function probeDuration(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    const ffprobe = FFMPEG.endsWith("ffmpeg") ? FFMPEG.replace(/ffmpeg(\.exe)?$/, "ffprobe$1") : "ffprobe";
    const proc = spawn(ffprobe, [
      "-v",
      "quiet",
      "-show_entries",
      "stream=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ], { windowsHide: true } as any);
    let out = "";
    (proc.stdout as any)?.on("data", (d: Buffer) => (out += d.toString()));
    proc.on("close", () => {
      const v = parseFloat(out.trim().split("\n")[0]);
      resolve(!isNaN(v) && v > 0 ? v : 5);
    });
    proc.on("error", () => resolve(5));
  });
}

export async function stitchReel(
  inputs: string[],
  durations: number[],
  transitionTypes: string[],
  output: string,
) {
  const realDurations = await Promise.all(inputs.map((p) => probeDuration(p)));
  const trimDurations = durations.map((desired, i) => {
    const real = realDurations[i] ?? desired;
    if (!real || real <= 0.5) return desired;
    return Math.min(desired, real);
  });

  if (inputs.length === 0) throw new Error("no clips to stitch");
  if (inputs.length === 1) {
    await run([
      "-y",
      "-i",
      inputs[0],
      "-vf",
      "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p",
      "-an",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "veryfast",
      "-crf",
      "22",
      "-movflags",
      "+faststart",
      output,
    ]);
    return output;
  }

  await ensureDirs();
  const args: string[] = ["-y"];
  for (const input of inputs) args.push("-i", input);

  const filterParts: string[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const trim = trimDurations[i];
    filterParts.push(
      `[${i}:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p,trim=duration=${trim.toFixed(3)},setpts=PTS-STARTPTS[n${i}]`,
    );
  }

  let prevLabel = "[n0]";
  let offset = 0;
  for (let i = 1; i < inputs.length; i++) {
    offset += Math.max(trimDurations[i - 1] - TRANSITION_SEC, TRANSITION_SEC);
    const type = XFADE_MAP[transitionTypes[i - 1]] ?? "fade";
    const outLabel = i === inputs.length - 1 ? "[vout]" : `[x${i}]`;
    filterParts.push(
      `${prevLabel}[n${i}]xfade=transition=${type}:duration=${TRANSITION_SEC}:offset=${offset.toFixed(3)}${outLabel}`,
    );
    prevLabel = outLabel;
  }

  await run([
    ...args,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[vout]",
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-crf",
    "22",
    "-movflags",
    "+faststart",
    output,
  ]);
  return output;
}
