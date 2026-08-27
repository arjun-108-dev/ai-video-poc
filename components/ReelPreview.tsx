"use client";

import { CheckCircle2, Download, Loader2, XCircle } from "lucide-react";
import type { Shot } from "@/lib/schemas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress, ProgressLabel } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";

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

const STATUS_VARIANT: Record<ShotStatus["status"], "secondary" | "default" | "destructive" | "outline"> = {
  pending: "outline",
  queued: "secondary",
  processing: "default",
  completed: "secondary",
  error: "destructive",
};

export function ProgressView({
  shots,
  overall,
}: {
  shots: ShotStatus[];
  overall: string;
}) {
  const done = shots.filter((s) => s.status === "completed").length;
  const pct = shots.length ? (done / shots.length) * 100 : 0;
  const isDone = overall === "ready_to_export" || overall === "done";

  return (
    <section aria-label="Generation progress" className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span>{isDone ? "All shots ready" : "Generating your reel…"}</span>
            <Badge variant="secondary">
              {done}/{shots.length} shots
            </Badge>
          </CardTitle>
          <CardDescription>
            {isDone ? "Stitching and preparing your final reel." : "Each shot renders in parallel on the GPU."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Progress value={pct} className="gap-2">
            <div className="flex w-full items-center justify-between">
              <ProgressLabel>Overall progress</ProgressLabel>
              <span className="ml-auto text-xs/relaxed text-muted-foreground tabular-nums">
                {done}/{shots.length}
              </span>
            </div>
          </Progress>
          <Separator />
          <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {shots.map((shot, i) => (
              <li key={shot.id}>
                <Card className="h-full">
                  <CardContent className="flex items-start gap-3">
                    <span className="mt-0.5">
                      {shot.status === "completed" ? (
                        <CheckCircle2 className="size-5 text-primary" />
                      ) : shot.status === "error" ? (
                        <XCircle className="size-5 text-destructive" />
                      ) : (
                        <Loader2 className="size-5 animate-spin text-muted-foreground" />
                      )}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex items-center gap-2">
                        <span className="text-sm font-medium">
                          #{i + 1} · {STATUS_LABEL[shot.status]} ({shot.duration}s)
                        </span>
                        <Badge variant={STATUS_VARIANT[shot.status]} className="px-1.5 py-0 text-[10px]">
                          {shot.status}
                        </Badge>
                      </span>
                      <span className="truncate text-xs text-muted-foreground">{shot.prompt}</span>
                      {shot.shotError && (
                        <span className="text-xs text-destructive">{shot.shotError}</span>
                      )}
                    </span>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>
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
    <section aria-label="Final reel" className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Your reel is ready 🎬</CardTitle>
          <CardDescription>Preview below — download the 9:16 silent MP4 for Instagram.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6 sm:flex-row sm:items-start">
          <div className="mx-auto aspect-[9/16] w-full max-w-xs overflow-hidden rounded-xl border bg-black shadow-lg">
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
            <Button render={<a href={reelUrl} download="reelforge-reel.mp4" />}>
              <Download data-icon="inline-start" />
              Download MP4 (9:16 · silent)
            </Button>
            <Button variant="outline" onClick={onRestart}>
              Create another reel
            </Button>
            <p className="text-xs text-muted-foreground">
              Upload straight to Instagram — the vertical format and pacing follow a real reels
              structure with distinct shots and transitions.
            </p>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
