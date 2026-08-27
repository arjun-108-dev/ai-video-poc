"use client";

import { THEMES, VIBES, TARGET_DURATIONS, PRODUCT_CATEGORIES } from "@/lib/schemas";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";

export type Params = {
  productCategory: (typeof PRODUCT_CATEGORIES)[number];
  theme: (typeof THEMES)[number];
  vibe: (typeof VIBES)[number];
  targetDuration: (typeof TARGET_DURATIONS)[number];
  notes: string;
};

const THEME_EMOJI: Record<string, string> = {
  "Minimal Studio": "◻️",
  "Streetwear Urban": "🛹",
  "Luxury Boutique": "💎",
  "Outdoor Adventure": "🏔️",
  "Cozy Lifestyle": "🕯️",
  "Hype Neon": "⚡",
};

const DURATION_LABEL: Record<number, string> = {
  12: "12s · quick teaser",
  18: "18s · standard reel",
  24: "24s · full story",
  30: "30s · deep dive",
};

export default function ParamPanel({
  params,
  onChange,
}: {
  params: Params;
  onChange: (p: Params) => void;
}) {
  const set = <K extends keyof Params>(key: K, value: Params[K]) =>
    onChange({ ...params, [key]: value });

  return (
    <FieldGroup>
      <Field>
        <FieldLabel>Product category</FieldLabel>
        <ToggleGroup
          variant="outline"
          size="sm"
          className="flex flex-wrap gap-2"
          value={[params.productCategory]}
          onValueChange={(v) => {
            const next = (v as string[])[0] as Params["productCategory"] | undefined;
            if (next) set("productCategory", next);
          }}
        >
          {PRODUCT_CATEGORIES.map((c) => (
            <ToggleGroupItem key={c} value={c} aria-label={c}>
              {c}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>

      <Field>
        <FieldLabel>Theme</FieldLabel>
        <ToggleGroup
          variant="outline"
          size="sm"
          className="grid grid-cols-2 gap-2 sm:grid-cols-3"
          value={[params.theme]}
          onValueChange={(v) => {
            const next = (v as string[])[0] as Params["theme"] | undefined;
            if (next) set("theme", next);
          }}
        >
          {THEMES.map((t) => (
            <ToggleGroupItem
              key={t}
              value={t}
              aria-label={t}
              className="justify-start gap-1.5"
            >
              <span aria-hidden>{THEME_EMOJI[t]}</span>
              {t}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>

      <Field>
        <FieldLabel>Vibe</FieldLabel>
        <ToggleGroup
          variant="outline"
          size="sm"
          className="flex flex-wrap gap-2"
          value={[params.vibe]}
          onValueChange={(v) => {
            const next = (v as string[])[0] as Params["vibe"] | undefined;
            if (next) set("vibe", next);
          }}
        >
          {VIBES.map((v) => (
            <ToggleGroupItem key={v} value={v} aria-label={v}>
              {v}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>

      <Field>
        <FieldLabel>Reel duration</FieldLabel>
        <ToggleGroup
          variant="outline"
          size="sm"
          className="flex flex-wrap gap-2"
          value={[String(params.targetDuration)]}
          onValueChange={(v) => {
            const raw = (v as string[])[0];
            if (raw) set("targetDuration", Number(raw) as Params["targetDuration"]);
          }}
        >
          {TARGET_DURATIONS.map((d) => (
            <ToggleGroupItem key={d} value={String(d)} aria-label={DURATION_LABEL[d]}>
              {DURATION_LABEL[d]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>

      <Field>
        <FieldLabel htmlFor="notes">
          Notes for the director <span className="font-normal text-muted-foreground">(optional)</span>
        </FieldLabel>
        <Textarea
          id="notes"
          value={params.notes}
          onChange={(e) => set("notes", e.target.value)}
          maxLength={500}
          rows={2}
          placeholder="e.g. emphasize the red laces, autumn mood, no people in frame…"
        />
        <FieldDescription>{params.notes.length}/500</FieldDescription>
      </Field>
    </FieldGroup>
  );
}
