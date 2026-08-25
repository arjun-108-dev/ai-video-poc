import { GoogleGenAI, Type } from "@google/genai";
import {
  CAMERA_MOTIONS,
  FRAMINGS,
  TRANSITIONS,
  normalizePlan,
  type PlanRequest,
  type ReelPlan,
} from "./schemas";

const MODEL = process.env.GEMMA_MODEL ?? "gemma-4-31b-it";

function buildResponseSchema(shotCount: number) {
  return {
    type: Type.OBJECT,
    required: ["title", "shots"],
    properties: {
      title: { type: Type.STRING, description: "Short catchy reel title" },
      concept: {
        type: Type.STRING,
        description: "One-sentence creative direction for the whole reel",
      },
      musicMood: { type: Type.STRING, description: "e.g. upbeat electronic" },
      shots: {
        type: Type.ARRAY,
        minItems: String(shotCount) as unknown as number,
        maxItems: String(shotCount) as unknown as number,
        items: {
          type: Type.OBJECT,
          required: [
            "sourceImageIndex",
            "framing",
            "cameraMotion",
            "prompt",
            "transition",
            "duration",
          ],
          properties: {
            sourceImageIndex: {
              type: Type.INTEGER,
              description: `0-based index of the reference image to animate (0-${shotCount - 1})`,
            },
            duration: {
              type: Type.NUMBER,
              description: "Shot duration in seconds. Pick from 1.5, 2, 2.5, 3, 3.5, 4, 5, 6. Vary across shots for professional rhythm.",
            },
            framing: { type: Type.STRING, enum: [...FRAMINGS] },
            cameraMotion: { type: Type.STRING, enum: [...CAMERA_MOTIONS] },
            prompt: {
              type: Type.STRING,
              description:
                "Video generation prompt describing the scene, motion, lighting and mood. Mention the product from the reference image. Max 400 chars. Do NOT include duration or text overlays in the prompt.",
            },
            transition: { type: Type.STRING, enum: [...TRANSITIONS] },
            textOverlay: {
              type: Type.STRING,
              description: "Optional short on-screen text like 'New Drop' or '50% OFF'. Empty if none.",
            },
          },
        },
      },
    },
  };
}

function buildInstruction(
  req: PlanRequest,
  preset: { shotCount: number; perShot: number; totalDuration: number; durations: number[] },
  imageCount: number,
) {
  const durationHint = preset.durations.join("s + ") + "s";
  let base = `You are an expert Instagram Reels director for product marketing.

TASK: Create a shot-by-shot plan for a vertical 9:16 silent product reel.

INPUTS
- Product category: ${req.productCategory}
- Theme: ${req.theme}
- Vibe: ${req.vibe}
- Total reel duration: ${preset.totalDuration} seconds
- Reference images provided: ${imageCount} (${[...Array(imageCount).keys()].map((i) => `image ${i}`).join(", ")})
- Suggested rhythm: ${preset.shotCount} shots totalling ${preset.totalDuration}s (hint: ${durationHint} — vary like this, don't make all equal)

GUARDRAILS — PROFESSIONAL PACING (MANDATORY)
1. Return EXACTLY ${preset.shotCount} shots. Durations must sum to EXACTLY ${preset.totalDuration} seconds. Use varied durations from [1.5, 2, 2.5, 3, 3.5, 4, 5, 6] — mix short hooks (1.5-2.5s) with longer hero holds (3.5-5s). Never make all shots 6s — that looks amateur.
2. Structure like a real reel:
   - Shot 1: Hook (1.5-2.5s) — extreme close-up, fast energy to stop scroll
   - Middle: Detail/build (2-3.5s) — texture, stitching, material, motion
   - Hero: Full/wide (3-5s) — silhouette, lifestyle
   - Closer: Impact (2-3s) — logo/mood, strong end frame
3. Each shot's prompt must describe a SINGLE continuous scene animating ONE of the reference images (set sourceImageIndex accordingly). Vary which images you use across shots.
4. Vary framings across shots (mix extreme close-up, close-up, medium, full body, wide) so the reel feels edited, not monotonous.
5. Prompts must be self-contained video-generation prompts: describe subject, environment, lighting, mood and subtle motion. Vertical-friendly composition. No text/watermarks/logos inside the scene itself.
6. Keep each prompt under 400 characters.
7. textOverlay: at most one short punchy phrase per shot, or omit entirely. Use for rhythm (e.g., shot 1: hook text, last shot: CTA).`;

  if (req.notes) base += `\n8. User notes to respect: ${req.notes}`;

  if (req.previousPlan && req.rejectionReason) {
    return `${base}

REJECTION CONTEXT
The user REJECTED the previous plan (version ${req.planVersion ?? 1}) for this reason: "${req.rejectionReason}"

PREVIOUS PLAN (do NOT repeat its style, prompts, framings or camera moves):
${JSON.stringify(req.previousPlan)}

Produce a clearly DIFFERENT creative direction that addresses the rejection reason while staying true to the inputs above.`;
  }

  return base;
}

export async function generateReelPlan(
  req: PlanRequest,
  images: { base64: string; mime: string }[],
  preset: { shotCount: number; perShot: number; totalDuration: number; durations: number[] },
): Promise<ReelPlan> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured");

  const ai = new GoogleGenAI({ apiKey });

  const parts: Record<string, unknown>[] = images.map((img) => ({
    inlineData: { mimeType: img.mime, data: img.base64 },
  }));
  parts.push({ text: buildInstruction(req, preset, images.length) });

  const response = await ai.models.generateContent({
    model: MODEL,
    contents: [{ role: "user", parts }],
    config: {
      responseMimeType: "application/json",
      responseSchema: buildResponseSchema(preset.shotCount),
      temperature: 0.8,
    },
  });

  const text = response.text;
  if (!text) throw new Error("Empty response from director model");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("Director model returned non-JSON output");
    raw = JSON.parse(match[0]);
  }

  return normalizePlan(raw, {
    shotCount: preset.shotCount,
    perShot: preset.perShot,
    durations: preset.durations,
    totalDuration: preset.totalDuration,
    imageCount: images.length,
  });
}
