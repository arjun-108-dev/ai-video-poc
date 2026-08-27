# Control-plane (local Python backend on :8001)

Proxies the JarvisLabs control plane so the Next.js app never holds `JL_API_KEY`.

- **VM lifecycle is single-VM for all users** (as requested).
- **Resume on Generate** (blocking) — frontend does `POST /api/vm/ensure-running` before `/api/generate`.
- **Pause after Export** + idle 10m + session 90m watchdogs on the GPU.
- **Fast resume** — `gpu-service/bootstrap.sh` is now guarded (skips torch/transformers reinstall on warm resume → ~90-150s to healthy vs ~6m before).

## Run with uv

```bash
# from repo root (app lives in control-plane/app.py, so use --app-dir)
uv --project control-plane sync
uv --project control-plane run uvicorn app:app --app-dir control-plane --host 127.0.0.1 --port 8001 --reload --reload-dir control-plane
# or via pnpm
pnpm dev:cp
# health
curl http://127.0.0.1:8001/health
# alt: cd control-plane && uv run uvicorn app:app --host 127.0.0.1 --port 8001 --reload
```

Keep it running in a separate terminal while you run `pnpm dev` (Next.js on :3000).
`CONTROL_PLANE_URL` defaults to `http://127.0.0.1:8001`; override in `.env.local` if needed.

## Env (server-only, never to client)

In `D:\ai-video\.env.local` (gitignored):

```
CONTROL_PLANE_URL=http://127.0.0.1:8001
JL_API_KEY=your_jarvislabs_api_key        # from https://jarvislabs.ai/settings/api-keys
MACHINE_ID=482973                         # seed — control-plane adopts the live id on rotation
JARVISLABS_REGION=india-chennai-01        # IN1 for RTX PRO 6000
JARVISLABS_INSTANCE_NAME=Name me          # discovery filter (must be unique)
JARVISLABS_GPU_TYPE=RTX-PRO6000           # discovery filter
JARVISLABS_VIDEO_URL=https://<id>.notebooksll.jarvislabs.net  # fallback, auto-updated after resume
JARVISLABS_DIRECT_URL=http://<vm-ip>:6006                # fallback; live IP returned by /vm/*
HF_TOKEN=hf_...
```

On the VM `~/.ltx-env` also needs `HF_TOKEN`, `JL_API_KEY`, `MACHINE_ID`.

## API (Python backend)

- `GET /health` — configured? + cached gateway
- `GET /vm/status?machine_id=` — control-plane status + gateway_url
- `POST /vm/ensure-running` — idempotent resume+wait (600s timeout) — **Next.js generate path blocks here**
- `POST /vm/resume` / `POST /vm/pause`
- `GET /vm/gateway`

Next.js proxies these at `/api/vm/*` so the browser never talks to `:8001` directly.

## Flow

1. User clicks **Approve** (ShotTimeline) → frontend `POST /api/vm/ensure-running` (shows “Waking GPU…” banner, button disabled).
2. Backend resumes via `jarvislabs` SDK (or raw `backend*.jarvislabs.net`) → polls `misc/status` every 3s → on `Running` updates `control-plane/state.json` with new `gateway_url` (handles machine_id rotation).
3. Frontend then `POST /api/generate` → Next.js also re-calls `ensureRunning()` server-side, stores `gatewayUrl` on the Job, forwards to GPU `:6006/generate` (batched).
4. Poll `/api/status/[id]` → GPU `checkStatus` uses `job.gatewayUrl` + `JARVISLABS_DIRECT_URL` fallback.
5. `POST /api/export` → stitches, uploads, then fire-and-forget `POST /api/vm/pause` (control-plane) + `POST /admin/pause` drain on gateway. Watchdogs also pause after idle 600s / session 90m.

## Why guarded bootstrap matters

Before: `pip cache purge` + unconditional `torch==2.5.1` (2.5 GB) + `transformers@git+main --force-reinstall` on *every* resume → ~5-7m billable boot.
Now: `if import fails else skip` → resume skips all three, only `pipe.from_pretrained` (60-120s) remains. Image baking (later, Phase 5) would remove even that pip step.

## Troubleshooting

- `vm/status` 503 “JL_API_KEY not configured” → set `JL_API_KEY`/`MACHINE_ID` in `.env.local`, restart control-plane.
- `ensure-running` 504 timeout → VM may be `Failed` or region mismatch; check `GET /vm/status` `instance` error.
- Gateway URL rotated after resume → `control-plane/state.json` updated; old `JARVISLABS_VIDEO_URL` in `.env.local` is ignored when `job.gatewayUrl` exists.
- Control-plane not running → generate falls back to static `JARVISLABS_VIDEO_URL` (if Running) with a warning banner.
- **Machine ID rotated** (JarvisLabs reassigns `machine_id` + public IP on pause/resume) → control-plane auto-discovers the live instance (`users/fetch` matched on `JARVISLABS_INSTANCE_NAME` + `JARVISLABS_GPU_TYPE`), adopts it, and retries — no `.env.local` edit needed. `MACHINE_ID` is just a seed; the current id is tracked in `state.json` (`machine_id_history`). `vm/status` and `vm/resume` responses expose the live `direct_url` (`http://<public_ip>:6006`).

## Later: baked image

Pin `TRANSFORMERS_REF`/`DIFFUSERS_REF` SHAs in VM env, then build a JarvisLabs “My Images” image with those pip deps baked. Keep `~/models` on `/home` (71 GB).
