"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Clapperboard,
  Film,
  Sparkles,
} from "lucide-react";
import UploadZone, { type LocalImage } from "@/components/UploadZone";
import ParamPanel, { type Params } from "@/components/ParamPanel";
import ShotTimeline from "@/components/ShotTimeline";
import { ProgressView, ReelResult, type ShotStatus } from "@/components/ReelPreview";
import GpuWakeModal, {
  type ModelStatus,
  type WakePhase,
} from "@/components/GpuWakeModal";
import type { ReelPlan, Shot } from "@/lib/schemas";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Separator } from "@/components/ui/separator";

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

const WAKE_POLL_MS = 2500;
const WAKE_TIMEOUT_MS = 240_000;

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
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [videoProvider, setVideoProvider] = useState<"novai" | "pixazo" | "ltxgpu">("novai");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Wake modal state — replaces the old wakingGpu banner
  const [wakeOpen, setWakeOpen] = useState(false);
  const [wakePhase, setWakePhase] = useState<WakePhase>("resume");
  const [wakeStatus, setWakeStatus] = useState<ModelStatus | null>(null);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const wakePollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wakeStartedAtRef = useRef<number>(0);
  const wakeEnsureFailedRef = useRef(false);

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
      if (wakePollRef.current) clearInterval(wakePollRef.current);
    },
    [],
  );

  const stopWakePolling = useCallback(() => {
    if (wakePollRef.current) {
      clearInterval(wakePollRef.current);
      wakePollRef.current = null;
    }
  }, []);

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

  const doGenerate = useCallback(async () => {
    if (!plan) return;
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
  }, [plan, uploadedIds, videoProvider]);

  const fetchModelStatus = useCallback(async (): Promise<ModelStatus | null> => {
    try {
      const r = await fetch("/api/vm/model-status", { cache: "no-store" });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        return {
          vm_status: "Unknown",
          gateway_url: null,
          gateway_ok: false,
          model_loaded: false,
          model_error: null,
          vram_mb: null,
          uptime_s: null,
          error: body?.error ?? `model-status ${r.status}`,
        };
      }
      return (await r.json()) as ModelStatus;
    } catch (err) {
      return {
        vm_status: "Unknown",
        gateway_url: null,
        gateway_ok: false,
        model_loaded: false,
        model_error: null,
        vram_mb: null,
        uptime_s: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, []);

  const handleWakeContinueAnyway = useCallback(async () => {
    stopWakePolling();
    setWakeOpen(false);
    setWakePhase("resume");
    try {
      await doGenerate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Generate failed");
    } finally {
      setBusy(false);
    }
  }, [doGenerate, stopWakePolling]);

  const handleWakeClose = useCallback(() => {
    stopWakePolling();
    setWakeOpen(false);
    setWakePhase("resume");
    setWakeError(null);
    setBusy(false);
  }, [stopWakePolling]);

  const startWakeFlow = useCallback(async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    setWakeOpen(true);
    setWakePhase("resume");
    setWakeStatus(null);
    setWakeError(null);
    wakeEnsureFailedRef.current = false;
    wakeStartedAtRef.current = Date.now();
    stopWakePolling();

    // Fire ensure-running in background — server re-confirms anyway in /api/generate
    // so failure here is non-fatal (warn + fall back to static URL).
    void fetch("/api/vm/ensure-running", { method: "POST" })
      .then(async (r) => {
        if (!r.ok) {
          const data = await r.json().catch(() => ({}));
          console.warn("ensure-running warn (falling back to static URL):", data);
          wakeEnsureFailedRef.current = true;
        }
      })
      .catch((err) => {
        console.warn("ensure-running unreachable (falling back to static URL):", err);
        wakeEnsureFailedRef.current = true;
      });

    const tick = async () => {
      if (Date.now() - wakeStartedAtRef.current > WAKE_TIMEOUT_MS) {
        stopWakePolling();
        setWakePhase("error");
        setWakeError("Timed out waiting for the GPU and model to become ready.");
        return;
      }
      const s = await fetchModelStatus();
      if (!s) return;
      setWakeStatus(s);

      if (s.model_error) {
        stopWakePolling();
        setWakePhase("error");
        setWakeError(s.model_error);
        return;
      }
      if (s.error && !s.gateway_ok) {
        // control-plane unreachable — if ensure also failed, surface after a grace period
        const elapsed = Date.now() - wakeStartedAtRef.current;
        if (wakeEnsureFailedRef.current && elapsed > 15000) {
          stopWakePolling();
          setWakePhase("error");
          setWakeError(s.error);
          return;
        }
        return;
      }
      if (s.model_loaded) {
        stopWakePolling();
        setWakePhase("done");
        // brief completion beat before handing off to generate
        setTimeout(async () => {
          setWakeOpen(false);
          try {
            await doGenerate();
          } catch (err) {
            setError(err instanceof Error ? err.message : "Generate failed");
          } finally {
            setBusy(false);
            setWakePhase("resume");
          }
        }, 700);
        return;
      }
      if (s.gateway_ok) {
        setWakePhase((prev) => (prev === "resume" ? "model" : prev));
      }
    };

    await tick();
    wakePollRef.current = setInterval(tick, WAKE_POLL_MS);
  }, [plan, doGenerate, fetchModelStatus, stopWakePolling]);

  const handleWakeRetry = useCallback(() => {
    stopWakePolling();
    setWakePhase("resume");
    setWakeError(null);
    setWakeStatus(null);
    // re-enter flow
    void startWakeFlow();
  }, [startWakeFlow, stopWakePolling]);

  const approveAndGenerate = async () => {
    if (!plan) return;
    if (busy) return;
    if (videoProvider === "ltxgpu") {
      await startWakeFlow();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await doGenerate();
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
    setWakeOpen(false);
    setWakePhase("resume");
    setWakeStatus(null);
    setWakeError(null);
    stopWakePolling();
  };

  const usageBadge = usage && (
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant={usage.mockVideo ? "secondary" : "default"}>
        {usage.mockVideo ? "MOCK MODE · 0 API calls" : "LIVE MODE"}
      </Badge>
      <Badge variant="outline">
        LTX calls: {usage.pixazoCalls}/{usage.estimatedLimit}
      </Badge>
      {!usage.gemmaConfigured && (
        <Badge variant="destructive">GEMINI_API_KEY missing</Badge>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-primary/15 p-2.5">
              <Film className="size-6 text-primary" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight">ReelForge</h1>
              <p className="text-xs text-muted-foreground">AI product reels — plan → approve → generate</p>
            </div>
          </div>
          {usageBadge}
        </div>
      </header>

      <main className="mx-auto flex max-w-4xl flex-col gap-6 px-6 py-10">
        {error && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>Something went wrong</AlertTitle>
            <AlertDescription className="break-words">{error}</AlertDescription>
          </Alert>
        )}

        {step === "upload" && (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Sparkles className="size-4 text-primary" />
                Upload your product photos
              </CardTitle>
              <CardDescription>
                Add 2–5 shots of your product (different angles work best). The AI director will turn
                them into a multi-shot Instagram reel.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
              <UploadZone images={images} onChange={setImages} />
              <div className="flex">
                <Button
                  type="button"
                  disabled={images.length < 1}
                  onClick={() => setStep("configure")}
                  className="w-full sm:w-auto"
                >
                  Continue ({images.length}/5)
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === "configure" && (
          <div className="flex flex-col gap-6">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setStep("upload")}
              className="w-fit"
            >
              <ArrowLeft data-icon="inline-start" />
              Back
            </Button>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Clapperboard className="size-4 text-primary" />
                  Describe the reel you want
                </CardTitle>
                <CardDescription>The director AI will propose a shot-by-shot plan for your approval.</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-6">
                <div className="flex flex-col gap-3">
                  <p className="text-sm font-medium">Video provider</p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <button
                      type="button"
                      onClick={() => setVideoProvider("novai")}
                      className={`rounded-lg border p-3 text-left transition-colors ${
                        videoProvider === "novai"
                          ? "border-primary bg-primary/10"
                          : "border-border bg-card hover:border-primary/50"
                      }`}
                    >
                      <div className="text-sm font-semibold">NovAI CogVideoX-Flash</div>
                      <div className="text-xs text-muted-foreground">Free · 5s · 720p</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setVideoProvider("pixazo")}
                      className={`rounded-lg border p-3 text-left transition-colors ${
                        videoProvider === "pixazo"
                          ? "border-primary bg-primary/10"
                          : "border-border bg-card hover:border-primary/50"
                      }`}
                    >
                      <div className="text-sm font-semibold">Pixazo LTX-Video</div>
                      <div className="text-xs text-muted-foreground">ltx-video · 9:16</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setVideoProvider("ltxgpu")}
                      className={`rounded-lg border p-3 text-left transition-colors ${
                        videoProvider === "ltxgpu"
                          ? "border-primary bg-primary/10"
                          : "border-border bg-card hover:border-primary/50"
                      }`}
                    >
                      <div className="text-sm font-semibold">Self-hosted LTX 2.5</div>
                      <div className="text-xs text-muted-foreground">RTX Pro 6000 · 96GB · 6006</div>
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {videoProvider === "ltxgpu"
                      ? usage?.ltxgpuConfigured
                        ? "Self-hosted LTX 2.5 on JarvisLabs (ensure instance is Running; check /health)."
                        : "Self-hosted selected but JARVISLABS_VIDEO_URL is not set — set it in .env.local."
                      : videoProvider === "novai"
                        ? "NovAI (free) — switch anytime before Approve."
                        : "Pixazo ltx-video (paid) — switch anytime before Approve."}
                  </p>
                </div>

                <Separator />

                <ParamPanel params={params} onChange={setParams} />

                <div className="flex">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setStep("review");
                      requestPlan();
                    }}
                    className="w-full sm:w-auto"
                  >
                    {busy && <Spinner data-icon="inline-start" />}
                    {busy ? "Directing…" : "Create shot plan ✨"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}

        {step === "review" && (
          <div className="flex flex-col gap-4">
            {busy && !plan && (
              <Card>
                <CardContent className="flex flex-col items-center gap-4 p-10 text-center sm:p-12">
                  <Spinner className="size-8 text-primary" />
                  <div className="flex flex-col gap-1">
                    <p className="font-medium">Your AI director is storyboarding…</p>
                    <p className="text-sm text-muted-foreground">
                      Analyzing product images and writing shot prompts
                    </p>
                  </div>
                </CardContent>
              </Card>
            )}
            {plan && (
              <>
                {busy && (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner className="size-3.5" />
                    Reworking the plan in a different style…
                  </div>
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
          </div>
        )}

        {step === "generating" && <ProgressView shots={shotStatuses} overall={overall} />}

        {step === "result" && reelUrl && <ReelResult reelUrl={reelUrl} onRestart={restart} />}
      </main>

      <GpuWakeModal
        open={wakeOpen}
        phase={wakePhase}
        status={wakeStatus}
        error={wakeError}
        onContinueAnyway={handleWakeContinueAnyway}
        onRetry={handleWakeRetry}
        onClose={handleWakeClose}
      />

      <footer className="pb-10 text-center text-xs text-muted-foreground">
        ReelForge POC · Gemma director + LTX video gen ·{" "}
        {usage?.mockVideo === false ? "live mode" : "mock mode: no video API calls are spent"}
      </footer>
    </div>
  );
}
