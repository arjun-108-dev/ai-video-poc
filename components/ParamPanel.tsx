"use client";

import { THEMES, VIBES, TARGET_DURATIONS, PRODUCT_CATEGORIES } from "@/lib/schemas";
import { cn } from "@/lib/utils";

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

function Pill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full border px-4 py-2 text-sm font-medium transition-colors",
        active
          ? "border-violet-400 bg-violet-500/20 text-violet-200"
          : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200",
      )}
    >
      {children}
    </button>
  );
}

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
    <div className="space-y-6">
      <div>
        <label className="mb-2 block text-sm font-medium text-zinc-300">
          Product category
        </label>
        <div className="flex flex-wrap gap-2">
          {PRODUCT_CATEGORIES.map((c) => (
            <Pill key={c} active={params.productCategory === c} onClick={() => set("productCategory", c)}>
              {c}
            </Pill>
          ))}
        </div>
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-zinc-300">Theme</label>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {THEMES.map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => set("theme", t)}
              className={cn(
                "rounded-xl border px-3 py-3 text-left text-sm font-medium transition-colors",
                params.theme === t
                  ? "border-violet-400 bg-violet-500/20 text-violet-100"
                  : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500",
              )}
            >
              <span className="mr-1.5">{THEME_EMOJI[t]}</span>
              {t}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-zinc-300">Vibe</label>
        <div className="flex flex-wrap gap-2">
          {VIBES.map((v) => (
            <Pill key={v} active={params.vibe === v} onClick={() => set("vibe", v)}>
              {v}
            </Pill>
          ))}
        </div>
      </div>

      <div>
        <label className="mb-2 block text-sm font-medium text-zinc-300">
          Reel duration
        </label>
        <div className="flex flex-wrap gap-2">
          {TARGET_DURATIONS.map((d) => (
            <Pill key={d} active={params.targetDuration === d} onClick={() => set("targetDuration", d)}>
              {DURATION_LABEL[d]}
            </Pill>
          ))}
        </div>
      </div>

      <div>
        <label htmlFor="notes" className="mb-2 block text-sm font-medium text-zinc-300">
          Notes for the director <span className="text-zinc-500">(optional)</span>
        </label>
        <textarea
          id="notes"
          value={params.notes}
          onChange={(e) => set("notes", e.target.value)}
          maxLength={500}
          rows={2}
          placeholder="e.g. emphasize the red laces, autumn mood, no people in frame…"
          className="w-full resize-none rounded-xl border border-zinc-700 bg-zinc-900 p-3 text-sm text-zinc-200 placeholder:text-zinc-600 focus:border-violet-400 focus:outline-none"
        />
      </div>
    </div>
  );
}
