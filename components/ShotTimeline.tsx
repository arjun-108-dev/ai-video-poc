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
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Field, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { Separator } from "@/components/ui/separator";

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
    <section aria-label="Shot plan review" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Clapperboard className="size-4 text-primary" />
            {plan.title}
          </h2>
          {plan.concept && (
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{plan.concept}</p>
          )}
        </div>
        <Badge variant="secondary">Plan v{planVersion} · {plan.totalDuration}s</Badge>
      </div>

      <ol className="flex flex-col gap-3">
        {plan.shots.map((shot, i) => (
          <li key={shot.id}>
            <Card>
              <CardContent className="flex gap-4">
                <div className="relative h-24 w-[54px] shrink-0 overflow-hidden rounded-md border bg-muted">
                  {imagePreviews[shot.sourceImageIndex] ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={imagePreviews[shot.sourceImageIndex]}
                      alt={`Source ${shot.sourceImageIndex}`}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center">
                      <ImageIcon className="size-5 text-muted-foreground" />
                    </div>
                  )}
                  <span className="absolute top-1 left-1 rounded bg-black/75 px-1 text-[10px] font-bold text-white">
                    #{i + 1}
                  </span>
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3.5" /> {shot.duration}s
                    </span>
                    <span>🖼️ image {shot.sourceImageIndex}</span>
                    <span className="inline-flex items-center gap-1">
                      <Camera className="size-3.5" /> {shot.cameraMotion}
                    </span>
                    <span>{shot.framing}</span>
                    <Badge
                      variant={shot.transition === "cut" ? "outline" : "secondary"}
                      className="px-1.5 py-0 text-[10px]"
                    >
                      → {shot.transition}
                    </Badge>
                    {shot.textOverlay && (
                      <Badge variant="secondary" className="max-w-[14rem] truncate px-1.5 py-0 text-[10px]">
                        “{shot.textOverlay}”
                      </Badge>
                    )}
                  </div>

                  {editing === shot.id ? (
                    <Textarea
                      autoFocus
                      value={shot.prompt}
                      rows={3}
                      maxLength={900}
                      onChange={(e) => onChangeShot(shot.id, { prompt: e.target.value })}
                      onBlur={() => setEditing(null)}
                      placeholder="Shot prompt…"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditing(shot.id)}
                      disabled={busy}
                      className="group w-full rounded-md border border-transparent bg-muted/50 p-2 text-left text-sm leading-relaxed hover:bg-muted disabled:opacity-50"
                    >
                      {shot.prompt}
                      <Pencil className="ml-2 inline size-3 text-muted-foreground group-hover:text-primary" />
                    </button>
                  )}

                  <div className="grid grid-cols-2 gap-3">
                    <Field>
                      <FieldLabel>Camera motion</FieldLabel>
                      <Select
                        value={shot.cameraMotion}
                        disabled={busy}
                        onValueChange={(v) =>
                          onChangeShot(shot.id, {
                            cameraMotion: v as (typeof CAMERA_MOTIONS)[number],
                          })
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {CAMERA_MOTIONS.map((m) => (
                              <SelectItem key={m} value={m}>
                                {m}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field>
                      <FieldLabel>Framing</FieldLabel>
                      <Select
                        value={shot.framing}
                        disabled={busy}
                        onValueChange={(v) =>
                          onChangeShot(shot.id, {
                            framing: v as (typeof FRAMINGS)[number],
                          })
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {FRAMINGS.map((f) => (
                              <SelectItem key={f} value={f}>
                                {f}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>
                </div>
              </CardContent>
            </Card>
          </li>
        ))}
      </ol>

      {!rejectOpen ? (
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button onClick={onApprove} disabled={busy} className="flex-1">
            {busy ? <Spinner data-icon="inline-start" /> : <ThumbsUp data-icon="inline-start" />}
            Approve &amp; Generate ({plan.shots.length} {plan.shots.length === 1 ? "call" : "calls"})
          </Button>
          <Button
            variant="outline"
            onClick={() => setRejectOpen(true)}
            disabled={busy}
            className="flex-1"
          >
            <ThumbsDown data-icon="inline-start" />
            Reject — try different style
          </Button>
        </div>
      ) : (
        <Card className="border-destructive/30">
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm font-medium">What should the director change?</p>
            <div className="flex flex-wrap gap-2">
              {REJECT_REASONS.map((r) => (
                <Button
                  key={r}
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setRejectOpen(false);
                    onReject(r);
                  }}
                >
                  {r}
                </Button>
              ))}
            </div>
            <Separator />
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
              <Input
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
                placeholder="Describe the new direction you want…"
                maxLength={300}
                className="flex-1"
              />
              <Button type="submit" variant="destructive" disabled={!customReason.trim()}>
                Reject &amp; replan
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        No video API calls are made until you approve this plan. Click a prompt to fine-tune it
        before generating.
      </p>
    </section>
  );
}
