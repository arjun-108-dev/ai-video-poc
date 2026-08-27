"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Clapperboard,
  Film,
  Loader2,
  Sparkles,
} from "lucide-react";
import UploadZone, { type LocalImage } from "@/components/UploadZone";
import ParamPanel, { type Params } from "@/components/ParamPanel";
import ShotTimeline from "@/components/ShotTimeline";
import { ProgressView, ReelResult, type ShotStatus } from "@/components/ReelPreview";
import type { ReelPlan, Shot } from "@/lib/schemas";

type Usage = {
  pixazoCalls: number;
  estimatedLimit: number;
  mockVideo: boolean;
  videoProvider: string;
  activeProvider?: string;
  supabaseConfigured: boolean;
  gemmaConfigured: boolean;
  novaiConfigured?: boolean;
  ltxgpuConfigured?: boolean;
};

type Step = "upload" | "configure" | "review" | "generating" | "result";

const DEFAULT_PARAMS: Params = {
  productCategory: "shoe",
  theme: "Streetwear Urban",
  vibe: "energetic",
  targetDuration: 12,
  notes: "",
};

export default function Home() {
  const [step, setStep] = useState<Step>("upload");
  const [images, setImages] = useState<LocalImage[]>([]);
  const [uploadedIds, setUploadedIds] = useState<string[]>([]);
  const [params, setParams] = useState<Params>(DEFAULT_PARAMS);
  const [plan, setPlan] = useState<ReelPlan | null>(null);
  const [planVersion, setPlanVersion] = useState(1);
  const [rejectionHistory, setRejectionHistory] = useState<
    { plan: unknown; reason: string }[]
  >([]);
  const [jobId, setJobId] = useState<string | null>(null);
  const [shotStatuses, setShotStatuses] = useState<ShotStatus[]>([]);
  const [overall, setOverall] = useState("generating");
  const [reelUrl, setReelUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [wakingGpu, setWakingGpu] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [videoProvider, setVideoProvider] = useState<"novai" | "pixazo" | "ltxgpu">("novai");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    fetch("/api/usage")
      .then((r) => r.json())
      .then((u) => {
        setUsage(u);
        if (u.videoProvider === "pixazo" || u.videoProvider === "novai") setVideoProvider(u.videoProvider);
      })
      .catch(() => {});
  }, []);

  useEffect(
    () => () => {
      if (pollRef.current) clearInterval(pollRef.current);
    },
    [],
  );

  const uploadImages = useCallback(async (): Promise<string[]> => {
    const form = new FormData();
    images.forEach((img) => form.append("files", img.file));
    const res = await fetch("/api/upload", { method: "POST", body: form });
    if (!res.ok) throw new Error((await res.json()).error ?? "Upload failed");
    const data = (await res.json()) as { images: { id: string }[] };
    return data.images.map((i) => i.id);
  }, [images]);

  const runExport = useCallback(async (id: string) => {
    try {
      const res = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: id }),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Export failed");
      const data = (await res.json()) as { reelUrl: string };
      setReelUrl(data.reelUrl);
      setStep("result");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed");
    }
  }, []);

  const requestPlan = useCallback(
    async (opts?: { rejected?: { plan: unknown; reason: string }[] }) => {
      setBusy(true);
      setError(null);
      try {
        let ids = uploadedIds;
        if (ids.length === 0) {
          ids = await uploadImages();
          setUploadedIds(ids);
        }
        const isReplan = Boolean(opts?.rejected?.length);
        const version = isReplan ? planVersion + 1 : 1;

        const res = await fetch("/api/plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            imageIds: ids,
            productCategory: params.productCategory,
            theme: params.theme,
            vibe: params.vibe,
            targetDuration: params.targetDuration,
            notes: params.notes || undefined,
            previousPlan:
              opts?.rejected && opts.rejected.length > 0
                ? opts.rejected[opts.rejected.length - 1].plan
                : undefined,
            rejectionReason:
              opts?.rejected && opts.rejected.length > 0
                ? opts.rejected[opts.rejected.length - 1].reason
                : undefined,
            planVersion: version,
          }),
        });
        if (!res.ok) throw new Error((await res.json()).error ?? "Planning failed");
        const data = (await res.json()) as { plan: ReelPlan };
        setPlan(data.plan);
        if (isReplan) setPlanVersion(version);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Planning failed");
      } finally {
        setBusy(false);
      }
    },
    [uploadedIds, params, planVersion, uploadImages],
  );

  const approveAndGenerate = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      if (videoProvider === "ltxgpu") {
        setWakingGpu(true);
        try {
          const res = await fetch("/api/vm/ensure-running", { method: "POST" });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            console.warn("ensure-running warn (falling back to static URL):", data);
          }
        } catch (err) {
          console.warn("ensure-running unreachable (falling back to static URL):", err);
        } finally {
          setWakingGpu(false);
        }
      }
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageIds: uploadedIds, plan, provider: videoProvider }),
      });
      if (!res.ok) throw new Error((await res.json()).error ?? "Generate failed");
      const data = (await res.json()) as { jobId: string };
      setJobId(data.jobId);
      setShotStatuses(plan.shots.map((s) => ({ ...s, status: "pending" })));
      setStep("generating");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Generate failed");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (step !== "generating" || !jobId) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch(`/api/status/${jobId}`, { cache: "no-store" });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error ?? `Status check failed (${res.status})`);
        }
        const data = (await res.json()) as {
          overall: string;
          error?: string;
          reelUrl?: string;
          shots: ShotStatus[];
        };
        if (cancelled) return;
        setShotStatuses(data.shots);
        setOverall(data.overall);
        if (data.error) setError(data.error);
        if (
          data.overall === "ready_to_export" ||
          data.overall === "done" ||
          data.overall === "partial_error"
        ) {
          if (pollRef.current) clearInterval(pollRef.current);
          if (data.reelUrl) {
            setReelUrl(data.reelUrl);
            setStep("result");
          } else if (data.overall === "ready_to_export") {
            await runExport(jobId);
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (pollRef.current) clearInterval(pollRef.current);
        setError(err instanceof Error ? err.message : "Status check failed");
      }
    };

    poll();
    pollRef.current = setInterval(poll, 4000);
    return () => {
      cancelled = true;
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [step, jobId, runExport]);

  const rejectPlan = (reason: string) => {
    if (!plan) return;
    const history = [...rejectionHistory, { plan, reason }];
    setRejectionHistory(history);
    requestPlan({ rejected: history });
  };

  const changeShot = (shotId: string, patch: Partial<Shot>) => {
    setPlan((p) =>
      p
        ? { ...p, shots: p.shots.map((s) => (s.id === shotId ? { ...s, ...patch } : s)) }
        : p,
    );
  };

  const restart = () => {
    images.forEach((i) => URL.revokeObjectURL(i.previewUrl));
    setStep("upload");
    setImages([]);
    setUploadedIds([]);
    setPlan(null);
    setPlanVersion(1);
    setRejectionHistory([]);
    setJobId(null);
    setShotStatuses([]);
    setReelUrl(null);
    setError(null);
  };

  const usageBadge = usage && (
    <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
      <span
        className={`rounded-full px-2.5 py-1 font-medium ${
          usage.mockVideo
            ? "bg-emerald-500/15 text-emerald-300"
            : "bg-amber-500/15 text-amber-300"
        }`}
      >
        {usage.mockVideo ? "MOCK MODE · 0 API calls used" : "LIVE MODE"}
      </span>
      <span className="rounded-full bg-zinc-800 px-2.5 py-1 text-zinc-400">
        LTX calls: {usage.pixazoCalls}/{usage.estimatedLimit}
      </span>
      {!usage.gemmaConfigured && (
        <span className="rounded-full bg-red-500/15 px-2.5 py-1 text-red-300">
          GEMINI_API_KEY missing
        </span>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800 bg-zinc-950/80 backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-violet-600/20 p-2.5">
              <Film className="h-6 w-6 text-violet-300" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight">ReelForge</h1>
              <p className="text-xs text-zinc-500">
                AI product reels — plan → approve → generate
              </p>
            </div>
          </div>
          {usageBadge}
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-6 py-10">
        {error && (
          <div
            role="alert"
            className="mb-6 flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {wakingGpu && (
          <div
            role="status"
            className="mb-6 flex items-center gap-3 rounded-xl border border-violet-400/30 bg-violet-500/10 p-4 text-sm text-violet-200"
          >
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            <span>
              Waking GPU… resuming the RTX Pro 6000 and loading the model. First time takes ~2–3
              min; you&apos;ll go straight to generation once it&apos;s ready.
            </span>
          </div>
        )}

        {step === "upload" && (
          <section aria-label="Upload products">
            <h2 className="mb-2 flex items-center gap-2 text-xl font-semibold">
              <Sparkles className="h-5 w-5 text-violet-300" />
              Upload your product photos
            </h2>
            <p className="mb-6 text-sm text-zinc-400">
              Add 2–5 shots of your product (different angles work best). The AI
              director will turn them into a multi-shot Instagram reel.
            </p>
            <UploadZone images={images} onChange={setImages} />
            <button
              type="button"
              disabled={images.length < 1}
              onClick={() => setStep("configure")}
              className="mt-6 w-full rounded-xl bg-violet-600 py-3 font-semibold text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40 sm:w-auto sm:px-10"
            >
              Continue ({images.length}/5)
            </button>
          </section>
        )}

        {step === "configure" && (
          <section aria-label="Configure reel">
            <button
              type="button"
              onClick={() => setStep("upload")}
              className="mb-4 inline-flex items-center gap-1.5 text-sm text-zinc-400 hover:text-zinc-200"
            >
              <ArrowLeft className="h-4 w-4" /> Back
            </button>
            <h2 className="mb-2 flex items-center gap-2 text-xl font-semibold">
              <Clapperboard className="h-5 w-5 text-violet-300" />
              Describe the reel you want
            </h2>
            <p className="mb-6 text-sm text-zinc-400">
              The director AI will propose a shot-by-shot plan for your approval.
            </p>
            <div className="mb-6 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
              <label className="mb-2 block text-sm font-medium text-zinc-300">Video provider</label>
              <div className="grid grid-cols-3 gap-3">
                <button
                  type="button"
                  onClick={() => setVideoProvider("novai")}
                  className={`rounded-xl border p-3 text-left text-sm font-medium transition-colors ${videoProvider === "novai" ? "border-violet-400 bg-violet-500/20 text-violet-100" : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"}`}
                >
                  <div className="font-semibold">NovAI CogVideoX-Flash</div>
                  <div className="text-xs opacity-70">Free · 5s · 720p</div>
                </button>
                <button
                  type="button"
                  onClick={() => setVideoProvider("pixazo")}
                  className={`rounded-xl border p-3 text-left text-sm font-medium transition-colors ${videoProvider === "pixazo" ? "border-violet-400 bg-violet-500/20 text-violet-100" : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"}`}
                >
                  <div className="font-semibold">Pixazo LTX-Video</div>
                  <div className="text-xs opacity-70">ltx-video · 9:16</div>
                </button>
                <button
                  type="button"
                  onClick={() => setVideoProvider("ltxgpu")}
                  className={`rounded-xl border p-3 text-left text-sm font-medium transition-colors ${videoProvider === "ltxgpu" ? "border-violet-400 bg-violet-500/20 text-violet-100" : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"}`}
                >
                  <div className="font-semibold">Self-hosted LTX 2.5</div>
                  <div className="text-xs opacity-70">RTX Pro 6000 · 96GB · 6006</div>
                </button>
              </div>
              <p className="mt-2 text-xs text-zinc-500">
                {videoProvider === "ltxgpu"
                  ? usage?.ltxgpuConfigured
                    ? "Self-hosted LTX 2.5 on JarvisLabs (ensure instance is Running; check /health)."
                    : "Self-hosted selected but JARVISLABS_VIDEO_URL is not set — set it in .env.local."
                  : videoProvider === "novai"
                    ? "NovAI (free) — switch anytime before Approve."
                    : "Pixazo ltx-video (paid) — switch anytime before Approve."}
              </p>
            </div>
            <ParamPanel params={params} onChange={setParams} />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setStep("review");
                requestPlan();
              }}
              className="mt-6 w-full rounded-xl bg-violet-600 py-3 font-semibold text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40 sm:w-auto sm:px-10"
            >
              {busy ? "Directing…" : "Create shot plan ✨"}
            </button>
          </section>
        )}

        {step === "review" && (
          <section aria-label="Review plan">
            {busy && !plan && (
              <div className="flex flex-col items-center gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-16 text-center">
                <Sparkles className="h-8 w-8 animate-pulse text-violet-300" />
                <p className="font-medium text-zinc-200">
                  Your AI director is storyboarding…
                </p>
                <p className="text-sm text-zinc-500">
                  Analyzing product images and writing shot prompts
                </p>
              </div>
            )}
            {plan && (
              <>
                {busy && (
                  <p className="mb-4 animate-pulse text-sm text-violet-300">
                    Reworking the plan in a different style…
                  </p>
                )}
                <ShotTimeline
                  plan={plan}
                  imagePreviews={images.map((i) => i.previewUrl)}
                  planVersion={planVersion}
                  busy={busy}
                  onApprove={approveAndGenerate}
                  onReject={rejectPlan}
                  onChangeShot={changeShot}
                />
              </>
            )}
          </section>
        )}

        {step === "generating" && (
          <ProgressView shots={shotStatuses} overall={overall} />
        )}

        {step === "result" && reelUrl && <ReelResult reelUrl={reelUrl} onRestart={restart} />}
      </main>

      <footer className="pb-10 text-center text-xs text-zinc-600">
        ReelForge POC · Gemma director + LTX video gen ·{" "}
        {usage?.mockVideo === false
          ? "live mode"
          : "mock mode: no video API calls are spent"}
      </footer>
    </div>
  );
}
