"use client";

import { useState } from "react";
import {
  Camera,
  Clapperboard,
  Clock,
  Image as ImageIcon,
  Pencil,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { CAMERA_MOTIONS, FRAMINGS, type ReelPlan, type Shot } from "@/lib/schemas";
import { cn } from "@/lib/utils";

const REJECT_REASONS = [
  "Wrong overall style",
  "Shots feel too static",
  "Framings too similar",
  "Doesn't match my notes",
];

export default function ShotTimeline({
  plan,
  imagePreviews,
  planVersion,
  busy,
  onApprove,
  onReject,
  onChangeShot,
}: {
  plan: ReelPlan;
  imagePreviews: string[];
  planVersion: number;
  busy: boolean;
  onApprove: () => void;
  onReject: (reason: string) => void;
  onChangeShot: (shotId: string, patch: Partial<Shot>) => void;
}) {
  const [rejectOpen, setRejectOpen] = useState(false);
  const [customReason, setCustomReason] = useState("");
  const [editing, setEditing] = useState<string | null>(null);

  return (
    <section aria-label="Shot plan review">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-semibold text-zinc-100">
            <Clapperboard className="h-5 w-5 text-violet-300" />
            {plan.title}
          </h2>
          {plan.concept && (
            <p className="mt-1 max-w-2xl text-sm text-zinc-400">{plan.concept}</p>
          )}
        </div>
        <span className="rounded-full border border-violet-400/40 bg-violet-500/10 px-3 py-1 text-xs font-medium whitespace-nowrap text-violet-200">
          Plan v{planVersion} · {plan.totalDuration}s
        </span>
      </div>

      <ol className="space-y-3">
        {plan.shots.map((shot, i) => (
          <li
            key={shot.id}
            className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4"
          >
            <div className="flex gap-4">
              <div className="relative h-24 w-[54px] shrink-0 overflow-hidden rounded-lg border border-zinc-700 bg-zinc-800">
                {imagePreviews[shot.sourceImageIndex] ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={imagePreviews[shot.sourceImageIndex]}
                    alt={`Source ${shot.sourceImageIndex}`}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center">
                    <ImageIcon className="h-5 w-5 text-zinc-600" />
                  </div>
                )}
                <span className="absolute top-1 left-1 rounded bg-black/75 px-1 text-[10px] font-bold text-white">
                  #{i + 1}
                </span>
              </div>

              <div className="min-w-0 flex-1 space-y-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" /> {shot.duration}s
                  </span>
                  <span>🖼️ image {shot.sourceImageIndex}</span>
                  <span className="inline-flex items-center gap-1">
                    <Camera className="h-3.5 w-3.5" /> {shot.cameraMotion}
                  </span>
                  <span>{shot.framing}</span>
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5",
                      shot.transition === "cut"
                        ? "bg-zinc-800"
                        : "bg-sky-500/15 text-sky-300",
                    )}
                  >
                    → {shot.transition}
                  </span>
                  {shot.textOverlay && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
                      “{shot.textOverlay}”
                    </span>
                  )}
                </div>

                {editing === shot.id ? (
                  <textarea
                    autoFocus
                    value={shot.prompt}
                    rows={3}
                    maxLength={900}
                    onChange={(e) =>
                      onChangeShot(shot.id, { prompt: e.target.value })
                    }
                    onBlur={() => setEditing(null)}
                    className="w-full resize-none rounded-lg border border-violet-500/50 bg-zinc-950 p-2 text-sm text-zinc-200 focus:border-violet-400 focus:outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setEditing(shot.id)}
                    disabled={busy}
                    className="group w-full cursor-text rounded-lg bg-zinc-950 p-2 text-left text-sm leading-relaxed text-zinc-300 hover:bg-zinc-800"
                  >
                    {shot.prompt}
                    <Pencil className="ml-2 inline h-3 w-3 text-zinc-600 group-hover:text-violet-300" />
                  </button>
                )}

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-2">
                  <label className="text-xs text-zinc-500">
                    Camera motion
                    <select
                      value={shot.cameraMotion}
                      disabled={busy}
                      onChange={(e) =>
                        onChangeShot(shot.id, {
                          cameraMotion: e.target
                            .value as (typeof CAMERA_MOTIONS)[number],
                        })
                      }
                      className="mt-1 block w-full rounded-lg border border-zinc-700 bg-zinc-950 p-1.5 text-xs text-zinc-200 focus:border-violet-400 focus:outline-none"
                    >
                      {CAMERA_MOTIONS.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs text-zinc-500">
                    Framing
                    <select
                      value={shot.framing}
                      disabled={busy}
                      onChange={(e) =>
                        onChangeShot(shot.id, {
                          framing: e.target.value as (typeof FRAMINGS)[number],
                        })
                      }
                      className="mt-1 block w-full rounded-lg border border-zinc-700 bg-zinc-950 p-1.5 text-xs text-zinc-200 focus:border-violet-400 focus:outline-none"
                    >
                      {FRAMINGS.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            </div>
          </li>
        ))}
      </ol>

      {!rejectOpen ? (
        <div className="mt-6 flex flex-col gap-3 sm:flex-row">
          <button
            type="button"
            onClick={onApprove}
            disabled={busy}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-violet-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ThumbsUp className="h-4 w-4" />
            Approve &amp; Generate Videos ({plan.shots.length}{" "}
            {plan.shots.length === 1 ? "call" : "calls"})
          </button>
          <button
            type="button"
            onClick={() => setRejectOpen(true)}
            disabled={busy}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-6 py-3 font-semibold text-zinc-300 transition-colors hover:border-red-400/60 hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ThumbsDown className="h-4 w-4" />
            Reject — try different style
          </button>
        </div>
      ) : (
        <div className="mt-6 rounded-2xl border border-red-400/30 bg-red-500/5 p-4">
          <p className="mb-3 text-sm font-medium text-zinc-200">
            What should the director change?
          </p>
          <div className="mb-3 flex flex-wrap gap-2">
            {REJECT_REASONS.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => {
                  setRejectOpen(false);
                  onReject(r);
                }}
                className="rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-red-400/60 hover:text-red-200"
              >
                {r}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!customReason.trim()) return;
              setRejectOpen(false);
              onReject(customReason.trim());
              setCustomReason("");
            }}
            className="flex gap-2"
          >
            <input
              value={customReason}
              onChange={(e) => setCustomReason(e.target.value)}
              placeholder="Describe the new direction you want…"
              maxLength={300}
              className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600 focus:border-violet-400 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!customReason.trim()}
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-40"
            >
              Reject &amp; replan
            </button>
          </form>
        </div>
      )}

      <p className="mt-3 text-xs text-zinc-500">
        No video API calls are made until you approve this plan. Click a prompt to
        fine-tune it before generating.
      </p>
    </section>
  );
}
