# Plan: Wire the control-plane into the AI video pipeline

> Authoritative machine ID: **482945** (JarvisLabs instance, IN1 / india-chennai-01).
> The user will update `MACHINE_ID` in `.env.local` (and, for the GPU's own
> self-pause watchdog, `~/.ltx-env` on the VM) to `482945` before executing.

## Context / current state (verified)

| Layer | Status |
|---|---|
| **GPU instance** | Bootstrap works; uvicorn up in ~5s; model load ~150s cold (`model_loaded` on `/health`). Self-pauses via 600s idle + 90min session watchdogs (`gpu-service/main.py:680-712`). |
| **Next.js app** | Upload → Gemini plan → `submitImageToVideo` (ltxgpu) → poll `/api/status/[id]` → `/api/export` (ffmpeg stitch + S3 upload). **Makes zero calls to the control-plane.** |
| **Control-plane** (`:8001`) | Fully built (`control-plane/app.py`) but **not running**, and **never called** by Next.js. `jarvislabs` SDK not installed → all SDK branches are dead code; the raw-HTTP multi-region path is what runs. |

### Bugs / gaps found
1. **No `/api/vm/*` proxy in Next.js** — `control-plane/README.md` describes it; no such routes exist. `CONTROL_PLANE_URL` is read nowhere.
2. **`job.gatewayUrl` never set** (`lib/jobs.ts:26`) — `status/[id]/route.ts:31` reads it (always `undefined`); `generate/route.ts:110` submits without a `gatewayUrl`, so the static `JARVISLABS_VIDEO_URL` env is always used, ignoring gateway rotation after resume.
3. **No pause on export** — `export/route.ts` never triggers pause; only the GPU's 10-min idle / 90-min session watchdogs stop the instance.
4. **`cfg()` prefers `state.json` over env** (`control-plane/app.py:76-86`) — a stale `state.json` can control the wrong instance. Machine IDs seen: `481997` (state.json), `482186` (.env.local) — authoritative is now **482945**.
5. **Gateway URL in `.env.local` 404s** (`https://682e304821861.notebooksc.jarvislabs.net/health` → nginx 404): VM offline or URL rotated. Must be re-resolved from the live instance after resume.

## Communication contract (target)

```
Frontend ── POST /api/vm/ensure-running ──► control-plane :8001 ──► JarvisLabs API
                                              (resume if Paused, poll until Running,
                                               wait until model_loaded==true)
        ── POST /api/generate ──► Next.js re-confirms ensure-running,
                                  stores gateway_url on Job ──► GPU :6006/generate
        ── GET  /api/status/[id] ──► uses job.gatewayUrl ──► GPU :6006/status/{id}
        ── POST /api/export ──► stitch + S3 upload ──► fire-and-forget pause
                                  (control-plane /vm/pause + GPU /admin/pause)
```

- Control-plane holds `JL_API_KEY`; Next.js never talks to `backend*.jarvislabs.net` directly.
- Control-plane caches the **rotating** gateway URL in `control-plane/state.json`; Next.js reads it back via the `/api/vm/*` proxy and stores it per-Job.

## Phase 1 — Fix & verify the control-plane (`control-plane/app.py`)

1. **Fix `cfg()` precedence** (`app.py:75-86`):
   - `machine_id` = env only (`MACHINE_ID` → `482945`).
   - `gateway`: use `state.json.gateway_url` **only if** `state.json.machine_id == env machine_id`; otherwise fall back to `JARVISLABS_VIDEO_URL`.
   - Reset `control-plane/state.json` to the `482945` instance (or delete it so it regenerates on first status call).
2. **Raw HTTP only** — keep the existing multi-region raw path (it works). Leave SDK branches as-is (guarded dead code); do **not** add `jarvislabs` to `pyproject.toml`.
3. **Add logging** — `print()` on resume/pause/ensure-running/status with region + machine_id + status transitions for diagnosability.
4. **Verify live** (user starts it):
   ```bash
   cd control-plane && uv sync
   uv run uvicorn app:app --host 127.0.0.1 --port 8001 --reload
   ```
   - `GET /health` → `configured:true, machine_id:482945`
   - `GET /vm/status` → instance found in IN1, gateway URL returned
   - `POST /vm/pause` → `Pausing` → poll → `Paused`
   - `POST /vm/resume` `{"wait":true}` → `Running` + `gateway_url`
   - `curl <gateway>/health` → `model_loaded` false→true (~150s cold)
   - `POST /vm/ensure-running` → idempotent fast path
   - Confirm VM `~/.ltx-env` `MACHINE_ID=482945` (its self-pause watchdog depends on it).

## Phase 2 — Wire Next.js → control-plane

5. **`lib/control-plane.ts`** — server-side client:
   - `base = process.env.CONTROL_PLANE_URL ?? "http://127.0.0.1:8001"`
   - `ensureRunning(): Promise<{ok, machine_id, status, gateway_url, action?}>`
   - `pause(): Promise<...>`
   - `vmStatus(): Promise<...>`
   - All throw on non-2xx / unreachable (caller decides whether to hard-fail or warn).
6. **`app/api/vm/[action]/route.ts`** — proxy `ensure-running | pause | status | resume` to the control-plane; JSON passthrough. Browser never reaches `:8001`.
7. **`app/api/generate/route.ts`**:
   - When provider resolves to `ltxgpu` (non-mock): call `ensureRunning()` **before** submitting shots.
   - Pass returned `gateway_url` into `submitImageToVideo({...params, gatewayUrl})` (`lib/providers/ltxgpu.ts:42-49` already supports it).
   - Persist `job.gatewayUrl = gateway_url` (`lib/jobs.ts:26`).
   - Keep `maxDuration = 600` (already set) to cover the ~180s wake+model window.
   - On control-plane failure: warn and fall back to static `JARVISLABS_VIDEO_URL` (existing behavior), matching the README's "warning banner" intent.
8. **`app/api/status/[id]/route.ts`** — no change; it already passes `job.gatewayUrl` to `checkStatus` (will now be populated).
9. **`app/api/export/route.ts`** — after successful stitch + upload, **fire-and-forget** (non-blocking):
   - `POST {control-plane}/vm/pause`
   - `POST {gateway or JARVISLABS_VIDEO_URL}/admin/pause` (GPU drains then self-pauses — safety net)
10. **`app/page.tsx`** — minimal "Waking GPU…" banner: when provider is self-hosted, call `/api/vm/ensure-running` before `/api/generate`, show banner, then proceed. Idempotent; server re-confirms in step 7.

## Phase 3 — End-to-end verification

11. Run control-plane + `pnpm dev`; create a real job with provider `ltxgpu`:
    - wakeup → model load (~150s) → submit → poll via `job.gatewayUrl` → completed → export → **immediate pause**
    - `GET /vm/status` shows `Paused` shortly after export
    - GPU billable only for generation window (~5s boot + ~150s model + inference).
12. Manual control-plane ops (ad-hoc resume/pause as wanted):
    - `curl -X POST http://127.0.0.1:8001/vm/pause`
    - `curl -X POST http://127.0.0.1:8001/vm/resume -H "Content-Type: application/json" -d '{"wait":true}'`
    - `curl http://127.0.0.1:8001/vm/status`

## Env vars (server-only, `.env.local`)

```
MACHINE_ID=482945                 # user updates this (authoritative)
JARVISLABS_REGION=IN1             # -> india-chennai-01 (IN1)
CONTROL_PLANE_URL=http://127.0.0.1:8001   # default if unset
JARVISLABS_VIDEO_URL=             # re-resolved + cached in state.json after first resume
JL_API_KEY=...                    # already present
```

On the VM `~/.ltx-env`: set `MACHINE_ID=482945` so the GPU's self-pause watchdog targets the right instance.

## Risks / notes
- `ensure-running` can block ~180s; covered by `maxDuration=600` on generate.
- Gateway URL rotates on resume → always use the value returned by the control-plane, never a hardcoded env URL.
- If control-plane is down, generate falls back to the static env URL with a warning (no hard failure).
