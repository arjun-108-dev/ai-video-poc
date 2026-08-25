import { z } from "zod";

export const PRODUCT_CATEGORIES = [
  "shoe",
  "shirt",
  "jeans",
  "coat",
  "bag",
  "other",
] as const;

export const THEMES = [
  "Minimal Studio",
  "Streetwear Urban",
  "Luxury Boutique",
  "Outdoor Adventure",
  "Cozy Lifestyle",
  "Hype Neon",
] as const;

export const VIBES = ["energetic", "elegant", "cozy", "bold"] as const;

export const FRAMINGS = [
  "extreme close-up",
  "close-up",
  "medium",
  "full body",
  "wide",
] as const;

export const CAMERA_MOTIONS = [
  "static tripod",
  "slow dolly in",
  "pan left",
  "pan right",
  "orbit around product",
  "handheld follow",
  "crane up reveal",
  "top-down descend",
] as const;

export const TRANSITIONS = ["cut", "fade", "zoom", "slide"] as const;

export const SHOT_DURATIONS = [1.5, 2, 2.5, 3, 3.5, 4, 5, 6] as const;
export const LTX_DURATIONS = [6, 8, 10] as const;

export const TARGET_DURATIONS = [12, 18, 24, 30] as const;

export const ShotSchema = z.object({
  id: z.string().min(1),
  sourceImageIndex: z.number().int().min(0).max(4),
  duration: z.number().min(1.5).max(6),
  framing: z.enum(FRAMINGS),
  cameraMotion: z.enum(CAMERA_MOTIONS),
  prompt: z.string().min(20).max(900),
  transition: z.enum(TRANSITIONS).default("cut"),
  textOverlay: z.string().max(40).optional(),
});

export const ReelPlanSchema = z.object({
  title: z.string().min(1).max(80),
  totalDuration: z.number(),
  aspectRatio: z.literal("9:16"),
  fps: z.literal(24),
  concept: z.string().max(400).optional(),
  shots: z.array(ShotSchema).min(3).max(10),
  musicMood: z.string().max(60).optional(),
});

export type Shot = z.infer<typeof ShotSchema>;
export type ReelPlan = z.infer<typeof ReelPlanSchema>;

export const PlanRequestSchema = z.object({
  imageIds: z.array(z.string()).min(1).max(5),
  productCategory: z.enum(PRODUCT_CATEGORIES),
  theme: z.enum(THEMES),
  vibe: z.enum(VIBES),
  targetDuration: z.union([
    z.literal(12),
    z.literal(18),
    z.literal(24),
    z.literal(30),
  ]),
  notes: z.string().max(500).optional(),
  previousPlan: z.unknown().optional(),
  rejectionReason: z.string().max(300).optional(),
  planVersion: z.number().int().min(1).optional(),
});

export type PlanRequest = z.infer<typeof PlanRequestSchema>;

type Preset = { shotCount: number; durations: number[] };

const PROFESSIONAL_PRESETS: Record<number, number[]> = {
  12: [2, 2, 2.5, 2.5, 3],
  18: [2, 2.5, 3, 3, 3, 2, 2.5],
  24: [2, 2, 3, 3.5, 2.5, 3, 4, 4],
  30: [2.5, 2.5, 3, 3, 4, 3, 4, 4, 4],
};

export function resolvePreset(targetDuration: number, maxShots: number) {
  let durations = PROFESSIONAL_PRESETS[targetDuration] ?? PROFESSIONAL_PRESETS[12];
  let total = durations.reduce((a, b) => a + b, 0);
  let scale = targetDuration / total;
  durations = durations.map((d) => Math.round(d * scale * 2) / 2);
  durations = durations.map((d) => Math.min(6, Math.max(1.5, d)));
  let currTotal = durations.reduce((a, b) => a + b, 0);
  let diff = Math.round((targetDuration - currTotal) * 2) / 2;
  let idx = durations.length - 1;
  while (Math.abs(diff) >= 0.5) {
    const step = diff > 0 ? 0.5 : -0.5;
    const next = durations[idx] + step;
    if (next >= 1.5 && next <= 6) {
      durations[idx] = Math.round(next * 2) / 2;
      diff = Math.round((diff - step) * 2) / 2;
    }
    idx = (idx - 1 + durations.length) % durations.length;
    if (idx === durations.length - 1 && Math.abs(diff) < 0.5) break;
  }

  if (maxShots < durations.length) {
    while (durations.length > maxShots) {
      const a = durations.shift()!;
      const b = durations.shift() ?? 0;
      durations.unshift(Math.min(6, Math.round((a + b) * 2) / 2));
      if (durations.length > maxShots) {
        durations[durations.length - 1] += durations.pop()! - durations[durations.length - 1];
      }
    }
    const t = durations.reduce((a, b) => a + b, 0);
    let d2 = Math.round((targetDuration - t) * 2) / 2;
    durations[durations.length - 1] = Math.round((durations[durations.length - 1] + d2) * 2) / 2;
  }

  const shotCount = durations.length;
  const perShot = durations[0];
  return { shotCount, perShot, durations, totalDuration: targetDuration };
}

export function normalizePlan(
  raw: unknown,
  ctx: { shotCount: number; perShot: number; imageCount: number; durations?: number[]; totalDuration?: number },
): ReelPlan {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const shotsRaw = Array.isArray(obj.shots) ? obj.shots : [];
  const targetTotal = ctx.totalDuration ?? ctx.shotCount * ctx.perShot;
  const hintDurations = ctx.durations;
  const shots: Shot[] = [];
  const rawDurations: number[] = [];
  for (let i = 0; i < ctx.shotCount; i++) {
    const s = (shotsRaw[i] ?? {}) as Record<string, unknown>;
    const rawDur = Number(s.duration);
    let dur: number;
    if (!isNaN(rawDur) && rawDur >= 1.5 && rawDur <= 6) {
      dur = Math.round(rawDur * 2) / 2;
    } else if (hintDurations?.[i]) {
      dur = hintDurations[i];
    } else {
      dur = ctx.perShot;
    }
    rawDurations.push(dur);
  }
  let sum = rawDurations.reduce((a, b) => a + b, 0);
  let diff = Math.round((targetTotal - sum) * 2) / 2;
  if (Math.abs(diff) >= 0.5) {
    const adjustable = rawDurations.map((_, i) => i).sort((a, b) => rawDurations[b] - rawDurations[a]);
    for (const idx of adjustable) {
      if (Math.abs(diff) < 0.5) break;
      const step = diff > 0 ? 0.5 : -0.5;
      const next = Math.round((rawDurations[idx] + step) * 2) / 2;
      if (next >= 1.5 && next <= 6) {
        rawDurations[idx] = next;
        diff = Math.round((diff - step) * 2) / 2;
      }
    }
  }
  if (Math.abs(diff) >= 0.5) {
    rawDurations[rawDurations.length - 1] = Math.round((rawDurations[rawDurations.length - 1] + diff) * 2) / 2;
  }

  for (let i = 0; i < ctx.shotCount; i++) {
    const s = (shotsRaw[i] ?? {}) as Record<string, unknown>;
    const srcIdx = Number(s.sourceImageIndex);
    const parsed = ShotSchema.safeParse({
      id: typeof s.id === "string" && s.id ? s.id : `shot_${String(i + 1).padStart(2, "0")}`,
      sourceImageIndex:
        Number.isInteger(srcIdx) && srcIdx >= 0 && srcIdx < ctx.imageCount
          ? srcIdx
          : i % ctx.imageCount,
      duration: rawDurations[i],
      framing: FRAMINGS.includes(s.framing as (typeof FRAMINGS)[number])
        ? s.framing
        : "medium",
      cameraMotion: CAMERA_MOTIONS.includes(
        s.cameraMotion as (typeof CAMERA_MOTIONS)[number],
      )
        ? s.cameraMotion
        : "slow dolly in",
      prompt:
        typeof s.prompt === "string" && s.prompt.trim().length >= 20
          ? s.prompt.trim()
          : `Cinematic product showcase of the item in the reference image, ${rawDurations[i]} seconds, vertical composition, soft studio lighting`,
      transition: TRANSITIONS.includes(s.transition as (typeof TRANSITIONS)[number])
        ? s.transition
        : i === ctx.shotCount - 1
          ? "cut"
          : "fade",
      textOverlay:
        typeof s.textOverlay === "string" && s.textOverlay.length <= 40
          ? s.textOverlay
          : undefined,
    });
    if (!parsed.success) {
      throw new Error(`Invalid shot ${i + 1} in plan`);
    }
    shots.push(parsed.data);
  }
  const total = shots.reduce((acc, s) => acc + s.duration, 0);
  return {
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim().slice(0, 80) : "Product Reel",
    totalDuration: total,
    aspectRatio: "9:16",
    fps: 24,
    concept: typeof obj.concept === "string" ? obj.concept.slice(0, 400) : undefined,
    shots,
    musicMood: typeof obj.musicMood === "string" ? obj.musicMood.slice(0, 60) : undefined,
  };
}
