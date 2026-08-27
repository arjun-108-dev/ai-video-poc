# ReelForge — AI Product Reels

Upload a few photos of a product, let an AI "director" plan the shots, approve the plan, and get a polished product reel — rendered on demand by a GPU instance that sleeps when you aren't using it.

## How it works

1. **Upload** — drop up to 5 product images (JPG/PNG/WebP, up to 10 MB each).
2. **Plan** — the Next.js app calls the Gemini API (`lib/gemma.ts`, default model `gemma-4-31b-it`) with your category / theme / vibe / duration to produce a structured shot-by-shot plan (prompt, camera motion, framing, duration).
3. **Approve** — review each shot in the timeline; edit prompts, swap camera motion/framing, approve or reject shots.
4. **Wake** — the control-plane resumes the JarvisLabs GPU instance (idempotent `ensure-running`, ~90–150 s warm resume) and returns the live gateway URL.
5. **Render** — each shot is queued to the GPU gateway (`gpu-service/main.py`, LTX-2.5 image-to-video) with micro-batching; completed clips are pushed to Supabase S3.
6. **Stitch** — once all shots are done, ffmpeg stitches the clips into a single reel (`lib/stitch.ts`).
7. **Sleep** — after export the GPU drains and self-pauses; idle (10 min) and session (90 min) watchdogs pause it too. You only pay for compute while actually rendering.

## Architecture

Three components:

| Component | Where it runs | Port | Tech |
|---|---|---|---|
| **Web app** | Your machine (or anywhere Next.js runs) | `3000` | Next.js 16 (App Router), React 19, TypeScript, Tailwind v4, shadcn/ui |
| **Control-plane** | Your machine (separate terminal) | `8001` | Python 3.12, FastAPI (uv) |
| **GPU service** | JarvisLabs RTX Pro 6000 instance | `6006` | Python 3.10, FastAPI, diffusers (LTX-2.5) |

```mermaid
flowchart LR
    B["Browser (Web UI)"]
    N["Next.js app (:3000)"]
    CP["Control-plane (FastAPI :8001)"]
    JL["JarvisLabs API"]
    GPU["GPU service (FastAPI :6006)<br/>LTX-2.5 I2V on RTX Pro 6000"]
    S3["Supabase S3"]
    G["Gemini API"]

    B <-->|upload / plan / result| N
    N -->|shot planning| G
    N -->|/api/vm/* resume/pause| CP
    CP -->|Bearer JL_API_KEY| JL
    JL -->|ensure-running → gateway URL| CP
    N -->|job.gatewayUrl /generate, /status| GPU
    GPU -->|presigned PUT clips| S3
    N -->|stitched reel| B
    GPU -.->|self-pause watchdogs| JL
```

- The **control-plane** fronts the JarvisLabs API (Bearer `JL_API_KEY`) so the Next.js app never talks to `backend*.jarvislabs.net` directly. The Next.js app proxies it through `/api/vm/*`.
- The **GPU service** is a single shared LTX-2.5 image-to-video model with a micro-batching queue (`MAX_BATCH=4`). It loads the model lazily, serves `:6006`, pushes finished clips straight to S3 via presigned PUT, and self-pauses.
- A **single VM is shared by all users**: resumed on Generate, paused after Export.

## Prerequisites

- Node.js 20+ and [pnpm](https://pnpm.io/installation)
- Python 3.12+ and [uv](https://docs.astral.sh/uv/)
- [ffmpeg](https://ffmpeg.org/) (for stitching; `FFMPEG_PATH` default `ffmpeg`)
- Accounts/keys:
  - **Gemini API key** (Google AI Studio) — required for shot planning
  - **Supabase S3 credentials** — for input/output clip storage
  - A video provider: **NovAI** (free CogVideoX-Flash), **Pixazo** (paid ltx-video), or **self-hosted LTX** on JarvisLabs (see below)

## Local setup

### 1. Install & configure the web app

```bash
cp .env.example .env.local
pnpm install
pnpm dev
```

Open http://localhost:3000.

### 2. Run the control-plane (separate terminal)

The control-plane reads its env from the repo root (`.env.local`), so set it up first.

```bash
uv --project control-plane sync
uv --project control-plane run uvicorn app:app --app-dir control-plane --host 127.0.0.1 --port 8001 --reload --reload-dir control-plane
```

Health check:

```bash
curl http://127.0.0.1:8001/health
```

`CONTROL_PLANE_URL` defaults to `http://127.0.0.1:8001`; override in `.env.local` if needed. Keep it running while you use the app.

## GPU instance setup (JarvisLabs)

This project renders shots with **LTX-2.5** on a single **RTX Pro 6000** instance (`gpu-service/main.py`). The instance is paused/resumed on demand, so it only bills while rendering.

### Create the instance

In the [JarvisLabs dashboard](https://jarvislabs.ai):

| Field | Value |
|---|---|
| Template | `pytorch` |
| GPU | `RTX-PRO6000` (auto-routes to region IN1) |
| GPUs | 1 |
| **Storage** | **250 GB** — the model snapshot is ~100 GB+; 100 GB is not enough |
| Name | something short, e.g. `ltx-poc` |
| Startup script | `ltx-2.5-bootstrap` (created below) |

> **Storage lives in `/home` and persists across pause/resume.** The root directory (`/root`) is **not** persistent — everything below is intentionally placed under `/home`.

### One-time: copy the files onto the instance

The scripts survive pause/resume because they live in `/home`:

```bash
# 1. Bootstrap stage modules -> /home/ltx-scripts/
scp -r gpu-service/bootstrap/* root@<vm-ip>:/home/ltx-scripts/

# 2. GPU service main.py -> /home/gpu-service/main.py
scp gpu-service/main.py root@<vm-ip>:/home/gpu-service/main.py
```

Or use the dashboard file manager / JupyterLab upload to place them at those exact paths.

### Create the startup script

The full bootstrap is split into modules (a single monolithic script exceeds the startup-script size limit):

- `gpu-service/bootstrap.sh` — the tiny **orchestrator**; paste its contents verbatim into the dashboard startup script field
- `gpu-service/bootstrap/00-common.sh`, `10-python.sh`, `20-weights.sh`, `30-service.sh` — stages that run on the instance from `/home/ltx-scripts/`

In the dashboard: **Scripts / Startup Scripts → Add**:

- **Name:** `ltx-2.5-bootstrap`
- **Content:** paste the entire contents of `gpu-service/bootstrap.sh` (it starts with `#!/usr/bin/env bash` — don't wrap it)
- Save, then select it as the instance's startup script

The orchestrator fails fast (with scp instructions) if a stage is missing from `/home/ltx-scripts`.

### Set VM environment variables

On the instance, create `/home/.ltx-env` (persists across pause/resume) — or `~/.ltx-env`:

```bash
export HF_TOKEN="hf_..."            # REQUIRED — HuggingFace read token with LTX-2.5 access
export JL_API_KEY="..."             # enables the self-pause watchdogs
export MACHINE_ID="..."             # used by the self-pause watchdogs
export MAX_BATCH=4                  # max concurrent shots (default 4)
export IDLE_TIMEOUT_SEC=600         # auto-pause after 10 min idle
export MAX_SESSION_MIN_SEC=90       # hard session cap before auto-pause
```

Also accept the license on HuggingFace for **both** `Lightricks/LTX-2.5` and `Lightricks/LTX-2.5-Diffusers` (otherwise the weight download 401s).

### What the bootstrap does

- `00-common.sh` — loads `/home/.ltx-env`, resolves the persistent home (`/home`), disk pre-flight, shared layout
- `10-python.sh` — installs `uv`, creates a persistent venv at `/home/.venv-ltx`, installs Python deps (Blackwell-aware torch `cu128` for the RTX Pro 6000, transformers/diffusers from git main) — all guarded so a warm resume skips reinstalls (~90–150 s to healthy)
- `20-weights.sh` — targeted download of `Lightricks/LTX-2.5-Diffusers` (~71 GB, only the files `main.py` needs)
- `30-service.sh` — launches `uvicorn main:app --host 0.0.0.0 --port 6006` from `/home/gpu-service/main.py`, polls `/health`

### Verify

```bash
curl https://<your-api-url>/health
# -> {"ok":true,"model_loaded":true,...}   (model load takes 1–2 min after boot)
```

### Wire the web app

In `.env.local`:

```
VIDEO_PROVIDER=ltxgpu
JARVISLABS_VIDEO_URL=https://<your-api-url>   # auto-filled by the control-plane after resume
MOCK_VIDEO=false
```

Restart `pnpm dev`. The **Self-hosted LTX 2.5** provider card becomes selectable, and `GET /api/usage` reports `ltxgpuConfigured: true`.

## Environment variables

Copy `.env.example` to `.env.local` and fill in the values. Key groups:

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY`, `GEMMA_MODEL` | Shot planning ("director" model) |
| `VIDEO_PROVIDER` | `novai` \| `pixazo` \| `ltxgpu` |
| `PIXAZO_API_KEY`, `LTX_MODEL`, `LTX_RESOLUTION` | Pixazo provider |
| `NOVAI_API_KEY`, `NOVAI_BASE_URL` | NovAI provider |
| `SUPABASE_BUCKET_*`, `SUPABASE_INPUT_BUCKET`, `SUPABASE_OUTPUT_BUCKET` | S3-compatible clip storage |
| `JARVISLABS_VIDEO_URL`, `JARVISLABS_DIRECT_URL`, `JARVISLABS_API_KEY` | Self-hosted LTX gateway |
| `CONTROL_PLANE_URL` | Local control-plane base URL (`http://127.0.0.1:8001`) |
| `JL_API_KEY`, `MACHINE_ID`, `JARVISLABS_REGION`, `JARVISLABS_INSTANCE_NAME`, `JARVISLABS_GPU_TYPE`, `JARVISLABS_TEMPLATE` | Control-plane → JarvisLabs API |
| `MOCK_VIDEO`, `MAX_SHOTS` | App behavior (mock mode, plan size cap) |
| `FFMPEG_PATH` | ffmpeg binary used for stitching |

**VM-only** (set in `/home/.ltx-env` on the GPU instance, never locally): `HF_TOKEN`, `JL_API_KEY`, `MACHINE_ID`, `MAX_BATCH`, `IDLE_TIMEOUT_SEC`, `MAX_SESSION_MIN_SEC`, `MODELS_DIR`, `GPU_RATE_PER_HR`.

## Usage

1. Open http://localhost:3000, upload 2–3 product images.
2. Pick category/theme/vibe/duration (12 s is a good demo).
3. Review the generated plan — edit prompts, adjust camera motion/framing, approve/reject shots.
4. **Approve** → a "Waking GPU…" modal appears while the control-plane resumes the instance.
5. Watch per-shot progress; when all shots complete, the reel is stitched automatically.
6. Download/share the final MP4. The GPU drains and pauses on its own.

## Project structure

```
ai-video/
├── app/                     # Next.js App Router
│   ├── api/
│   │   ├── upload/          # multipart image upload (-> Supabase S3)
│   │   ├── plan/            # Gemini shot-plan generation
│   │   ├── generate/        # job creation, GPU ensure-running, shot submit
│   │   ├── status/[id]/     # poll shot status across providers
│   │   ├── export/          # ffmpeg stitch + S3 upload + pause
│   │   ├── reel/[id]/       # stream the final MP4
│   │   ├── usage/           # provider config flags
│   │   └── vm/[action]/     # proxy to the control-plane
│   ├── page.tsx             # main flow UI
│   └── layout.tsx
├── components/              # UploadZone, ParamPanel, ShotTimeline, ReelPreview, GpuWakeModal, ui/*
├── lib/
│   ├── gemma.ts             # Gemini "director" client
│   ├── storage.ts           # Supabase S3 client
│   ├── jobs.ts / store.ts   # job/state persistence (.data/)
│   ├── schemas.ts           # zod schemas + plan normalization
│   ├── stitch.ts            # ffmpeg clip download + reel stitching
│   ├── control-plane.ts     # server-side control-plane client
│   └── providers/           # novai | pixazo | ltxgpu provider adapters
├── control-plane/
│   ├── app.py               # FastAPI JarvisLabs proxy (:8001)
│   ├── pyproject.toml       # uv project
│   └── state.json           # runtime state (machine id, gateway URL)
├── gpu-service/
│   ├── main.py              # LTX-2.5 I2V gateway (:6006) — copy to /home/gpu-service/
│   ├── bootstrap.sh         # startup-script orchestrator
│   ├── bootstrap/           # 00-common / 10-python / 20-weights / 30-service
│   ├── bootstrap-legacy.sh  # legacy monolithic version
│   └── DASHBOARD_RUNBOOK.md # step-by-step JarvisLabs walkthrough
├── public/mocks/            # mock clips (MOCK_VIDEO=true)
└── .env.example             # all environment variables
```

## Costs (RTX Pro 6000 @ ~$1.89/hr, per-minute billing)

| Phase | Wall time | Cost |
|---|---|---|
| Boot + deps + ~73 GB weights download | ~10–15 min | ~$0.32–0.47 |
| Demo reel (3–4 shots, batched) | ~3–6 min | ~$0.09–0.19 |
| **Total (one demo session)** | **~40–60 min** | **~$1.05–1.45** |

Storage is billed only while paused (~$0.10/GB/mo).

## Troubleshooting

- `HF_TOKEN is not set` in `bootstrap.log` → add `export HF_TOKEN=...` to `/home/.ltx-env` and resume.
- `FATAL: /home/ltx-scripts/<stage>.sh not found` → run the one-time scp from "One-time: copy the files".
- `model_error` in `/health` → gated-repo 401; accept both LTX-2.5 repos and check the token scope.
- Gateway URL rotated after resume → the control-plane auto-discovers the instance and updates `state.json`; no `.env.local` edit needed.
- `CUDA out of memory` during a batch → reduce `MAX_BATCH` and resume.
- More in [`control-plane/README.md`](control-plane/README.md) and [`gpu-service/DASHBOARD_RUNBOOK.md`](gpu-service/DASHBOARD_RUNBOOK.md).
