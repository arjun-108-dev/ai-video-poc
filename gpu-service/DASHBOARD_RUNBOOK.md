# JarvisLabs Dashboard Runbook — LTX-2.5 on RTX Pro 6000 (port 6006)

> One-time paid session. Keep this tab open during creation.

## 0) Pre-flight (do this now, free)

- [ ] HuggingFace: accept license on **both** `Lightricks/LTX-2.5` and `Lightricks/LTX-2.5-Diffusers` (click "Agree and access repository" on each page)
- [ ] Have these two values ready to paste (you said you have them):
  - `HF_TOKEN` — HuggingFace read token
  - `JL_API_KEY` — JarvisLabs API key (jarvislabs.ai/settings/api-keys)
- [ ] Confirm `.env.local` on this machine will later get `JARVISLABS_VIDEO_URL=<the API URL below>`

## 1) Upload the gpu-service folder to your home (one local command — optional)

If you prefer the dashboard-only path, skip this. The startup script will also try to locate
`gpu-service/main.py` if it was uploaded via the dashboard's file manager.

If you have `jl` CLI access (WSL/Linux):
```
jl upload <machine_id> ./gpu-service /home/gpu-service
```
Otherwise: after the instance is Running, open JupyterLab > File Browser > Upload `gpu-service/main.py` into `/home/gpu-service/`.

You can also just rely on the startup script below — it handles the copy.

## 2) Create a startup script

The full bootstrap is split into modules (the monolithic script exceeds the
startup-script size limit):

- `gpu-service/bootstrap.sh` — tiny **orchestrator**, this is what you paste into the dashboard.
- `gpu-service/bootstrap/00-common.sh`, `10-python.sh`, `20-weights.sh`, `30-service.sh` — stages that live **on the instance** at `~/ltx-scripts`.

Dashboard > **Scripts** (or **Startup Scripts**) > **Add / Create**:

- **Name:** `ltx-2.5-bootstrap`
- **Content:** paste the entire contents of `gpu-service/bootstrap.sh` from this repo verbatim.
  - Do NOT wrap it in extra quotes. The file already starts with `#!/usr/bin/env bash`.
- Save. Note the script ID/name.

### One-time: copy the stage modules to the instance

After the instance is Running (any first boot works), push the modules once —
`$HOME` persists across pause/resume, so this never needs repeating:

```
scp -r gpu-service/bootstrap/* root@<vm-ip>:/home/ltx-scripts/
# or via jl:
jl upload <machine_id> ./gpu-service/bootstrap /home/ltx-scripts
```

If `~/ltx-scripts` is missing at launch, the orchestrator fails fast with a
message telling you to run the scp above. Legacy monolithic version kept for
reference: `gpu-service/bootstrap-legacy.sh`.

## 3) Create the instance

Dashboard > **Instances / Create**:

| Field | Value |
|---|---|
| **Template** | `pytorch` |
| **GPU** | `RTX-PRO6000` (will auto-route to **IN1**) |
| **GPUs** | `1` |
| **Storage** | `120` GB |
| **Name** | `ltx-poc` (or any short name, max 40 chars) |
| **Startup script** | select `ltx-2.5-bootstrap` |
| **Environment variables** (if the form has it; otherwise set via JupyterLab terminal `export` before launch) | `HF_TOKEN=<paste>`  `JL_API_KEY=<paste>`  `MAX_BATCH=4`  `IDLE_TIMEOUT_SEC=600`  `MAX_SESSION_MIN_SEC=90` |

> No `http_ports` needed — port **6006** is the default proxied API port. The dashboard's **API** button appears automatically once `uvicorn` is listening on 6006.

If the form does not expose env vars directly, add them to `~/.ltx-env` on the VM (persists across resume) instead of the startup script:
```
export HF_TOKEN="hf_..."
export JL_API_KEY="..."
```

Create and wait for status **Running** (1–2 min).

## 4) Verify the service

Once Running, click the instance's **API** button — copy the URL. It looks like:
```
https://something.notebooksll.jarvislabs.net
```
That is your `JARVISLABS_VIDEO_URL`.

Test in a new browser tab or curl:
```
curl https://<your-api-url>/health
```
Expected: `{"ok":true,"model_loaded":true,...}` (model load takes 1–2 min after boot; `model_loaded:false` with no `model_error` means still loading — wait and retry).

Logs if needed (JupyterLab > Terminal):
```
tail -n 200 ~/bootstrap.log
tail -n 200 ~/service.log
nvidia-smi
```

## 5) Wire the Next.js app

In `D:\ai-video\.env.local`, set (or create):
```
JARVISLABS_VIDEO_URL=https://<your-api-url>
# Optional if you put auth in front:
# JARVISLABS_API_KEY=...
VIDEO_PROVIDER=ltxgpu
MOCK_VIDEO=false
```
Restart `pnpm dev`. In the UI, the third provider card **Self-hosted LTX 2.5** should be selectable. `GET /api/usage` will report `ltxgpuConfigured:true`.

## 6) Run the demo reel (billable)

1. Upload 2–3 product images
2. Configure reel (12s is a good first demo — yields 3–4 shots)
3. Review plan > **Approve** with provider **Self-hosted LTX 2.5**
4. Watch `generating` progress (polls `/api/status/[id]` every 4s, which fans out to `/status/{shotId}` on the GPU)
5. When all shots show **completed**, the app auto-calls `POST /api/export` which stitches with ffmpeg and — if provider was `ltxgpu` — fires `POST /admin/pause` on the GPU (drain then auto-pause)
6. Result video appears; download/share from the UI

**Billable time so far:** ~15–25 min for single-reel demo.

## 7) Parallelism ladder (still billable — same session)

Still in the same session (after the demo reel finishes, before the instance pauses — if it did pause, click **Resume** in the dashboard and wait for `/health` again):

Fire concurrent shot requests to measure capacity. Minimal manual method:

```bash
# From your local machine, with JARVISLABS_VIDEO_URL set:
# You need one public image URL per shot. Use any https image, or reuse a Supabase signed URL from .data/uploads/*.json

# B=2 (two simultaneous):
curl -X POST $JARVISLABS_VIDEO_URL/generate -H "Content-Type: application/json" -d '{"prompt":"...","image_url":"https://...","duration":4,"cameraMotion":"slow dolly in"}' &
curl -X POST $JARVISLABS_VIDEO_URL/generate -H "Content-Type: application/json" -d '{"prompt":"...","image_url":"https://...","duration":4,"cameraMotion":"pan left"}' &
wait
# Poll each returned request_id:
curl $JARVISLABS_VIDEO_URL/status/<id>

# Repeat for B=3, B=4 until you see OOM in the response or service.log
```

Or wait for the app-level ladder harness (if we add a `POST /api/benchmark` route later) — same principle.

After each rung, capture:
```
curl https://<your-api-url>/report
```
That JSON has `by_batch_size`, `overall`, `vids_per_hr`, `cost_per_video_usd` (at $1.89/hr).

## 8) Pause / Resume lifecycle

- **Auto-pause:** export-done hook + 10-min idle watchdog + 90-min session cap — all call self-pause via `MACHINE_ID`+`JL_API_KEY` inside the instance. You don't need to click anything.
- **Manual pause:** dashboard > instance > **Pause** (anytime; stops compute billing, storage only at $0.10/GB/mo)
- **Resume for tomorrow's demo:** dashboard > instance > **Resume** > wait for **Running** > `curl /health` > if `JARVISLABS_VIDEO_URL` changed (resume can rotate it), update `.env.local` and restart `pnpm dev`
- **Destroy after demo day:** dashboard > instance > **Destroy** (irreversible; outputs already in Supabase survive)

## 9) Cost expectations (RTX Pro 6000 @ $1.89/hr, per-minute billing)

| Phase | Wall time | Cost |
|---|---|---|
| Boot + deps + ~73GB weights download | ~10–15 min | $0.32–0.47 |
| Demo reel (3–4 shots, batched) | ~3–6 min | $0.09–0.19 |
| Ladder B=2,3,4 (one batch each) | ~10–15 min | $0.32–0.47 |
| Buffer / retries | ~10 min | $0.32 |
| **Total** | **~40–60 min** | **~$1.05–1.45** |

Well within a 2–2.5 hr credit budget; remaining credits cover tomorrow's demo + retries.

## Troubleshooting

- `HF_TOKEN is not set` in bootstrap.log → env var not injected; add `export HF_TOKEN=...` to `~/.ltx-env` on the VM (or dashboard env vars) and resume.
- `FATAL: ~/ltx-scripts/<stage>.sh not found` → stage modules weren't copied to the VM; run the one-time scp/jl upload from section 2.
- `model_error` in `/health` → usually a gated-repo 401; verify both LTX repos are accepted and token is read-scoped.
- `CUDA out of memory` during a batch → expected at the OOM rung; back off: reduce `MAX_BATCH` env and resume; the report marks the max viable batch.
- API button not appearing → check `ps aux | grep uvicorn` in JupyterLab terminal; if not running, `cat ~/service.log`; ensure bootstrap completed.
