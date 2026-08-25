import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { EXPORTS_DIR, CLIPS_DIR, ensureDirs } from "./store";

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
  const res = await fetch(url);
  if (!res.ok) throw new Error(`clip download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
  return dest;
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
