"use client";

import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Server,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Progress, ProgressLabel } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { Separator } from "@/components/ui/separator";

const VRAM_TARGET_MB = 76_000;

const RESUME_MESSAGES = [
  "Contacting control-plane…",
  "Resuming RTX Pro 6000…",
  "Booting GPU instance…",
  "Waiting for instance to respond…",
];

export type WakePhase = "resume" | "model" | "done" | "error";

export type ModelStatus = {
  vm_status: string;
  gateway_url: string | null;
  gateway_ok: boolean;
  model_loaded: boolean;
  model_error: string | null;
  vram_mb: number | null;
  uptime_s: number | null;
  error?: string;
};

export default function GpuWakeModal({
  open,
  phase,
  status,
  error,
  onContinueAnyway,
  onRetry,
  onClose,
}: {
  open: boolean;
  phase: WakePhase;
  status: ModelStatus | null;
  error: string | null;
  onContinueAnyway: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [resumeMsgIdx, setResumeMsgIdx] = useState(0);

  useEffect(() => {
    if (!open || phase !== "resume") return;
    const id = setInterval(() => {
      setResumeMsgIdx((i) => (i + 1) % RESUME_MESSAGES.length);
    }, 1800);
    return () => clearInterval(id);
  }, [open, phase]);

  const vram = status?.vram_mb;
  const pct =
    vram != null ? Math.max(0, Math.min(100, (vram / VRAM_TARGET_MB) * 100)) : 0;
  const gbText =
    vram != null ? `${(vram / 1024).toFixed(1)} GB / 76.0 GB` : "— / 76.0 GB";

  const isBlocked = phase === "resume" || phase === "model";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && isBlocked) return;
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!isBlocked}
        className="gap-6 sm:max-w-md"
        aria-describedby={undefined}
      >
        <DialogHeader>
          <DialogTitle>
            {phase === "error"
              ? "GPU wake hit a snag"
              : phase === "done"
                ? "GPU ready"
                : "Starting your generation"}
          </DialogTitle>
          <DialogDescription>
            {phase === "resume" &&
              "Waking the RTX Pro 6000 and bringing the gateway online. This usually takes up to a minute."}
            {phase === "model" &&
              "Instance is up — loading the LTX 2.5 model onto the GPU. First boot can take ~2 min."}
            {phase === "done" && "Everything’s ready. Handing off to generation…"}
            {phase === "error" && "We couldn’t confirm the GPU is ready. You can retry or continue anyway."}
          </DialogDescription>
        </DialogHeader>

        {phase !== "error" ? (
          <div className="flex flex-col gap-5">
            {/* Step 1 */}
            <div className="flex gap-3">
              <div className="mt-0.5">
                {phase === "resume" ? (
                  <span className="flex size-7 items-center justify-center rounded-full bg-primary/15">
                    <Spinner className="size-3.5 text-primary" />
                  </span>
                ) : (
                  <span className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground">
                    <CheckCircle2 className="size-4" />
                  </span>
                )}
              </div>
              <div className="flex flex-1 flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Server className="size-3.5 text-muted-foreground" />
                  <span className="text-sm font-medium">Resuming GPU instance</span>
                  {phase !== "resume" && (
                    <span className="ml-auto text-xs text-muted-foreground">
                      {status?.vm_status ?? "Running"}
                    </span>
                  )}
                </div>
                {phase === "resume" ? (
                  <p
                    key={resumeMsgIdx}
                    className="animate-in fade-in text-xs text-muted-foreground duration-200"
                  >
                    {RESUME_MESSAGES[resumeMsgIdx]}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">Instance online</p>
                )}
                {phase === "resume" && (
                  <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full w-1/3 animate-[shimmer_1.2s_ease-in-out_infinite] rounded-full bg-primary/60" />
                  </div>
                )}
              </div>
            </div>

            <Separator />

            {/* Step 2 */}
            <div className="flex gap-3">
              <div className="mt-0.5">
                {phase === "resume" ? (
                  <span className="flex size-7 items-center justify-center rounded-full border border-border bg-muted">
                    <Cpu className="size-3.5 text-muted-foreground" />
                  </span>
                ) : phase === "model" ? (
                  <span className="flex size-7 items-center justify-center rounded-full bg-primary/15">
                    <Spinner className="size-3.5 text-primary" />
                  </span>
                ) : (
                  <span className="flex size-7 items-center justify-center rounded-full bg-primary text-primary-foreground">
                    <CheckCircle2 className="size-4" />
                  </span>
                )}
              </div>
              <div className="flex flex-1 flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Cpu className="size-3.5 text-muted-foreground" />
                  <span className="text-sm font-medium">Loading model</span>
                  {phase === "model" && vram != null && (
                    <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                      {Math.round(vram)} MB
                    </span>
                  )}
                  {phase === "done" && (
                    <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
                      <CheckCircle2 className="size-3" />
                      loaded
                    </span>
                  )}
                </div>

                {phase === "resume" && (
                  <p className="text-xs text-muted-foreground">
                    Waiting for instance — model progress will appear next.
                  </p>
                )}

                {(phase === "model" || phase === "done") && (
                  <>
                    <Progress value={phase === "done" ? 100 : pct} className="gap-2">
                      <div className="flex w-full items-center justify-between">
                        <ProgressLabel className="text-xs">
                          {phase === "done" ? "Model ready" : "VRAM usage"}
                        </ProgressLabel>
                        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                          {phase === "done" ? "76.0 GB / 76.0 GB" : gbText}
                        </span>
                      </div>
                    </Progress>
                    {status?.model_error && (
                      <p className="text-xs text-destructive">{status.model_error}</p>
                    )}
                    {phase === "model" && vram == null && (
                      <p className="text-xs text-muted-foreground">
                        Gateway responding — measuring VRAM…
                      </p>
                    )}
                  </>
                )}

                {phase === "done" && (
                  <p className="text-xs text-muted-foreground">
                    Handing off to the generation pipeline.
                  </p>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>Couldn’t confirm GPU readiness</AlertTitle>
              <AlertDescription className="text-pretty">
                {error ?? status?.model_error ?? status?.error ?? "The wake request timed out or the control-plane is unreachable. Generation can still try the static gateway URL."}
              </AlertDescription>
            </Alert>
            {status?.model_error && (
              <p className="rounded-md border border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {status.model_error}
              </p>
            )}
          </div>
        )}

        {phase === "error" && (
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" onClick={onClose}>
              <XCircle data-icon="inline-start" />
              Dismiss
            </Button>
            <Button variant="outline" onClick={onRetry}>
              Retry wake
            </Button>
            <Button onClick={onContinueAnyway}>Continue anyway</Button>
          </div>
        )}

        {phase !== "error" && (
          <p className="text-center text-xs text-muted-foreground">
            {phase === "resume" && "Don’t close this window — we’ll advance automatically."}
            {phase === "model" && "Don’t close — progress updates every few seconds."}
            {phase === "done" && "Almost there…"}
          </p>
        )}

        <style>{`@keyframes shimmer { 0%{transform:translateX(-100%)} 100%{transform:translateX(300%)} }`}</style>
      </DialogContent>
    </Dialog>
  );
}
