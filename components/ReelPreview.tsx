"use client";

import { CheckCircle2, Download, Loader2, XCircle } from "lucide-react";
import type { Shot } from "@/lib/schemas";

export type ShotStatus = Shot & {
  status: "pending" | "queued" | "processing" | "completed" | "error";
  shotError?: string;
};

const STATUS_LABEL: Record<ShotStatus["status"], string> = {
  pending: "Waiting",
  queued: "Queued",
  processing: "Rendering",
  completed: "Done",
  error: "Failed",
};

export function ProgressView({
  shots,
  overall,
}: {
  shots: ShotStatus[];
  overall: string;
}) {
  const done = shots.filter((s) => s.status === "completed").length;
  return (
    <section aria-label="Generation progress">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-xl font-semibold text-zinc-100">
          {overall === "ready_to_export" || overall === "done"
            ? "All shots ready"
            : "Generating your reel…"}
        </h2>
        <span className="text-sm text-zinc-400">
          {done}/{shots.length} shots
        </span>
      </div>
      <div className="mb-4 h-2 w-full overflow-hidden rounded-full bg-zinc-800">
        <div
          className="h-full rounded-full bg-violet-500 transition-all duration-500"
          style={{ width: `${(done / Math.max(shots.length, 1)) * 100}%` }}
        />
      </div>
      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {shots.map((shot, i) => (
          <li
            key={shot.id}
            className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-3"
          >
            <div className="mt-0.5">
              {shot.status === "completed" ? (
                <CheckCircle2 className="h-5 w-5 text-emerald-400" />
              ) : shot.status === "error" ? (
                <XCircle className="h-5 w-5 text-red-400" />
              ) : (
                <Loader2 className="h-5 w-5 animate-spin text-violet-400" />
              )}
            </div>
            <div className="min-w-0">
              <p className="text-sm font-medium text-zinc-200">
                #{i + 1} · {STATUS_LABEL[shot.status]} ({shot.duration}s)
              </p>
              <p className="truncate text-xs text-zinc-500">{shot.prompt}</p>
              {shot.shotError && (
                <p className="mt-1 text-xs text-red-300">{shot.shotError}</p>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function ReelResult({
  reelUrl,
  onRestart,
}: {
  reelUrl: string;
  onRestart: () => void;
}) {
  return (
    <section aria-label="Final reel">
      <h2 className="mb-4 text-xl font-semibold text-zinc-100">
        Your reel is ready 🎬
      </h2>
      <div className="flex flex-col gap-6 sm:flex-row sm:items-start">
        <div className="mx-auto aspect-[9/16] w-full max-w-xs overflow-hidden rounded-2xl border border-zinc-700 bg-black shadow-2xl shadow-violet-900/20">
          <video
            src={reelUrl}
            controls
            autoPlay
            loop
            playsInline
            className="h-full w-full object-contain"
          />
        </div>
        <div className="flex flex-1 flex-col justify-center gap-3">
          <a
            href={reelUrl}
            download="reelforge-reel.mp4"
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-violet-600 px-6 py-3 font-semibold text-white hover:bg-violet-500"
          >
            <Download className="h-4 w-4" />
            Download MP4 (9:16 · silent)
          </a>
          <button
            type="button"
            onClick={onRestart}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-6 py-3 font-semibold text-zinc-300 hover:border-zinc-500"
          >
            Create another reel
          </button>
          <p className="text-xs text-zinc-500">
            Upload straight to Instagram — the vertical format and pacing follow a
            real reels structure with distinct shots and transitions.
          </p>
        </div>
      </div>
    </section>
  );
}
