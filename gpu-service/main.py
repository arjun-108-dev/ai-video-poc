"""
LTX-2.5 I2V FastAPI gateway — single shared model + micro-batching.

Contract (matches the Next.js provider interface):
  POST /generate { prompt, image_url, duration?, cameraMotion? } -> { request_id }
  GET  /status/{id} -> { status, media_url?, error?, metrics? }
  GET  /media/{file}
  GET  /health
  POST /admin/pause   (export-done trigger)
  GET  /report        (metrics table for the POC)

Run:  uvicorn main:app --host 0.0.0.0 --port 6006
Env:  HF_TOKEN, JL_API_KEY, MACHINE_ID, MAX_BATCH, IDLE_TIMEOUT_SEC, MAX_SESSION_MIN_SEC
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
import threading
import subprocess
from pathlib import Path
from typing import Literal
from collections import deque

import requests
from fastapi import FastAPI, HTTPException, BackgroundTasks
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
HOME = Path.home()
MODELS_DIR = Path(os.environ.get("MODELS_DIR", str(HOME / "models")))
OUTPUT_DIR = HOME / "outputs"
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
JOBS_FILE = HOME / "jobs.jsonl"

MAX_BATCH = int(os.environ.get("MAX_BATCH", "4"))
IDLE_TIMEOUT_SEC = int(os.environ.get("IDLE_TIMEOUT_SEC", "600"))
MAX_SESSION_MIN_SEC = int(os.environ.get("MAX_SESSION_MIN_SEC", "90"))
# Fixed workload for POC
NUM_FRAMES = 97            # 4s @ 24fps, must satisfy %8==1
FPS = 24
WIDTH, HEIGHT = 512, 768   # 9:16 base -> 2x upscale = 1024x1536
STAGE1_W, STAGE1_H = WIDTH, HEIGHT

BOOT_TS = time.time()

app = FastAPI(title="LTX-2.5 I2V gateway", version="0.1.0")

# ---------------------------------------------------------------------------
# Job store (in-memory + append-only ledger)
# ---------------------------------------------------------------------------
Status = Literal["queued", "processing", "completed", "error"]

class JobRecord(BaseModel):
    request_id: str
    status: Status
    prompt: str
    image_url: str
    duration: float = 4.0
    camera_motion: str = "static tripod"
    created_at: float
    started_at: float | None = None
    finished_at: float | None = None
    media_file: str | None = None
    media_url: str | None = None
    upload_url: str | None = None
    error: str | None = None
    batch_size: int | None = None
    elapsed_s: float | None = None
    peak_vram_mb: float | None = None
    worker_batch_id: str | None = None

jobs: dict[str, JobRecord] = {}
jobs_lock = threading.Lock()
queue: deque[str] = deque()
queue_lock = threading.Lock()
# For cost/throughput report
completed_order: list[str] = []

# Media download / last activity (for idle detection)
last_activity_ts = time.time()
last_media_ts = 0.0

def log_job(rec: JobRecord):
    try:
        with open(JOBS_FILE, "a", encoding="utf-8") as f:
            f.write(rec.model_dump_json() + "\n")
    except Exception:
        pass

def touch_activity():
    global last_activity_ts
    last_activity_ts = time.time()

# ---------------------------------------------------------------------------
# Model — lazy singleton, loaded once
# ---------------------------------------------------------------------------
_pipe = None          # LTX2ImageToVideoPipeline
_upsampler_pipe = None
_pipe_lock = threading.Lock()
_model_loaded = False
_model_error: str | None = None

def _vram_mb() -> float | None:
    try:
        import torch
        if torch.cuda.is_available():
            return torch.cuda.memory_allocated() / (1024 * 1024)
    except Exception:
        pass
    # fallback: nvidia-smi
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            text=True, timeout=2,
        )
        return float(out.strip().splitlines()[0])
    except Exception:
        return None

def _load_model():
    global _pipe, _upsampler_pipe, _model_loaded, _model_error
    with _pipe_lock:
        if _pipe is not None or _model_error is not None:
            return
        try:
            import torch
            from diffusers import LTX2ImageToVideoPipeline, LTX2LatentUpsamplePipeline
            from diffusers.pipelines.ltx2.latent_upsampler import LTX2LatentUpsamplerModel

            # Prefer Diffusers pack (has tokenizer/config layout diffusers expects)
            candidates = [
                MODELS_DIR / "LTX-2.5-Diffusers",
                MODELS_DIR / "LTX-2.5",
                HOME / "models" / "LTX-2.5-Diffusers",
            ]
            model_id = None
            for c in candidates:
                if c.exists() and any(c.iterdir()):
                    model_id = str(c)
                    break
            if model_id is None:
                # Fallback to HF hub id (requires HF_TOKEN in env for gated repo)
                model_id = "Lightricks/LTX-2.5-Diffusers"

            print(f"[model] loading from {model_id} ...", flush=True)
            # Use bf16; enable tiling for stage-2 decode (2x res)
            _pipe = LTX2ImageToVideoPipeline.from_pretrained(
                model_id, dtype=torch.bfloat16
            )
            # Keep VAE on GPU but enable tiling to bound decode memory
            try:
                _pipe.vae.enable_tiling()
            except Exception:
                pass
            # Keep model resident on GPU for low-latency batching.
            # enable_model_cpu_offload saves VRAM but adds per-batch transfer overhead
            # and breaks the fast path — not worth it for 96 GB single-GPU POC.
            try:
                _pipe.to("cuda")
                print("[model] moved to cuda (resident)", flush=True)
            except Exception as e:
                print(f"[model] cuda move failed: {e}", flush=True)
                try:
                    _pipe.enable_model_cpu_offload()
                    print("[model] fallback: enabled model_cpu_offload", flush=True)
                except Exception as e2:
                    print(f"[model] cpu_offload also failed: {e2}", flush=True)

            # Latent upsampler for two-stage pipeline
            try:
                latent_upsampler = LTX2LatentUpsamplerModel.from_pretrained(
                    model_id, subfolder="latent_upsampler", dtype=torch.bfloat16
                ).to("cuda")
                from diffusers.pipelines.ltx2.latent_upsampler import LTX2LatentUpsamplePipeline  # type: ignore
                _upsampler_pipe = LTX2LatentUpsamplePipeline(
                    vae=_pipe.vae, latent_upsampler=latent_upsampler
                )
                print("[model] latent upsampler ready", flush=True)
            except Exception as e:
                print(f"[model] upsampler not loaded (single-stage fallback): {e}", flush=True)
                _upsampler_pipe = None

            _model_loaded = True
            print(f"[model] ready. vram={_vram_mb():.0f} MB", flush=True)
        except Exception as e:
            import traceback
            traceback.print_exc()
            _model_error = f"{e}"
            print(f"[model] FAILED: {e}", flush=True)

# Eager load in background so /health can report progress quickly
threading.Thread(target=_load_model, daemon=True).start()

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
NEGATIVE_PROMPT = "pc game, console game, video game, cartoon, childish, ugly"

def _fetch_image(url: str):
    """Download image_url to a temp file and return a PIL Image."""
    from PIL import Image
    import io
    # Support both http(s) and data: URLs
    if url.startswith("data:"):
        import base64
        header, b64 = url.split(",", 1)
        data = base64.b64decode(b64)
        return Image.open(io.BytesIO(data)).convert("RGB")
    # Remote URL (Supabase presigned)
    resp = requests.get(url, timeout=30)
    resp.raise_for_status()
    return Image.open(io.BytesIO(resp.content)).convert("RGB")

def _safe_filename(rid: str) -> str:
    return f"{rid}.mp4"

# ---------------------------------------------------------------------------
# Batcher — drains the queue in batches of up to MAX_BATCH
# ---------------------------------------------------------------------------
def _run_batch(batch_ids: list[str]):
    """Run one batch through the diffusers pipeline. Updates job records."""
    global _model_loaded, _model_error
    if _pipe is None:
        # Model still loading — mark jobs as error if timeout, else re-queue
        if _model_error:
            for rid in batch_ids:
                with jobs_lock:
                    rec = jobs.get(rid)
                    if rec:
                        rec.status = "error"
                        rec.error = f"Model failed to load: {_model_error}"
                        rec.finished_at = time.time()
                        log_job(rec)
            return
        # Still loading — re-queue with a short delay
        print(f"[batch] model not ready yet, re-queuing {len(batch_ids)}", flush=True)
        with queue_lock:
            for rid in batch_ids:
                queue.appendleft(rid)
        time.sleep(5)
        return

    import torch
    from diffusers.utils import load_image  # noqa: F401 (kept for reference)
    from diffusers.pipelines.ltx2.utils import (
        DEFAULT_NEGATIVE_PROMPT,
        DISTILLED_SIGMA_VALUES,
        STAGE_2_DISTILLED_SIGMA_VALUES,
    )
    from diffusers.utils import encode_video

    batch_size = len(batch_ids)
    batch_tag = uuid.uuid4().hex[:6]
    print(f"[batch {batch_tag}] start size={batch_size} ids={batch_ids}", flush=True)

    # Mark as processing
    with jobs_lock:
        for rid in batch_ids:
            rec = jobs.get(rid)
            if rec:
                rec.status = "processing"
                rec.started_at = time.time()
                rec.worker_batch_id = batch_tag
                rec.batch_size = batch_size
                log_job(rec)

    touch_activity()
    vram_before = _vram_mb()
    t0 = time.time()

    try:
        # Fetch images for the batch (parallel fetch is fine)
        pil_images = []
        prompts = []
        neg_prompts = []
        for rid in batch_ids:
            with jobs_lock:
                rec = jobs[rid]
            try:
                img = _fetch_image(rec.image_url)
                # Resize to stage-1 resolution if needed (PIL handles it; VAE expects div-by-32)
                pil_images.append(img)
            except Exception as e:
                raise RuntimeError(f"image fetch failed for {rid}: {e}")
            # Append camera motion to prompt (mirrors pixazo pattern)
            p = rec.prompt
            if rec.camera_motion and rec.camera_motion != "static tripod":
                p = f"{p} Camera motion: {rec.camera_motion}."
            prompts.append(p)
            neg_prompts.append(NEGATIVE_PROMPT)

        # For single-image-per-job I2V: pass list of images/prompts to the pipeline.
        # Diffusers batches along dim 0 when prompt is a list.
        # We keep a fixed shape per batch (WIDTH/HEIGHT/NUM_FRAMES).
        generator = torch.Generator("cuda")
        # Use a per-job seed for determinism (hash of request_id)
        # For the batch, seed from the first job id
        seed = int(uuid.UUID(batch_ids[0]).int % (2**31))
        generator.manual_seed(seed)

        # Stage 1 — latents (batched)
        # Guidance scale 1.0 for distilled
        # image_crf=0 disables re-compression that only handles a single PIL image
        common = dict(
            prompt=prompts if batch_size > 1 else prompts[0],
            negative_prompt=neg_prompts if batch_size > 1 else neg_prompts[0],
            image=pil_images if batch_size > 1 else pil_images[0],
            height=STAGE1_H,
            width=STAGE1_W,
            num_frames=NUM_FRAMES,
            frame_rate=float(FPS),
            guidance_scale=1.0,
            audio_guidance_scale=1.0,
            stg_scale=0.0,
            audio_stg_scale=0.0,
            modality_scale=1.0,
            audio_modality_scale=1.0,
            generator=generator,
            image_crf=0,
        )

        # ---- helpers to normalise pipeline output ---------------------------
        def _extract_frames(out):
            """Return (frames_np, audio) from a pipeline call - handles tuple/dataclass/dict."""
            if isinstance(out, tuple):
                # Some pipelines return (frames, audio) as tuple
                return out[0], (out[1] if len(out) > 1 else None)
            if hasattr(out, "frames"):
                return out.frames, getattr(out, "audio", None)  # type: ignore[attr-defined]
            if isinstance(out, dict) and "frames" in out:
                return out["frames"], out.get("audio")
            # Fallback: treat whole output as frames
            return out, None

        def _normalise_video_frames(v, expect_batch: int):
            """Ensure v is a list of per-item frame arrays (one entry per batch item)."""
            import numpy as np  # noqa: F401
            # Dataclass wrapping
            if hasattr(v, "frames"):
                v = v.frames  # type: ignore[attr-defined]
            if isinstance(v, dict) and "frames" in v:
                v = v["frames"]
            # Already a list of frame arrays (one per batch item)
            if isinstance(v, list):
                # Each entry should be (T, H, W, C) or (T, H, W) - return as-is
                if len(v) == expect_batch:
                    return v
                # Single list of frames for batch=1 case where pipeline returned list
                if expect_batch == 1:
                    return [v]
                return v
            # Numpy array: could be (B, T, H, W, C) or (T, H, W, C)
            try:
                import numpy as np
                if isinstance(v, np.ndarray):
                    if v.ndim == 5 and v.shape[0] == expect_batch:
                        return [v[i] for i in range(expect_batch)]
                    if v.ndim == 5 and v.shape[0] == 1 and expect_batch == 1:
                        return [v[0]]
                    # (T, H, W, C) single video
                    return [v]
            except Exception:
                pass
            # PIL fallback - shouldn't happen with output_type="np" but handle
            return [v]

        # Stage 1 latents
        if _upsampler_pipe is not None:
            # Two-stage: stage1 -> upscale latents -> stage2
            stage1_out = _pipe(
                sigmas=DISTILLED_SIGMA_VALUES,
                output_type="latent",
                **common,
            )
            # stage1_out is (latents, audio_latents) when return_dict=False
            if isinstance(stage1_out, tuple):
                stage1_latents, audio_latents = stage1_out[0], stage1_out[1]
            else:
                stage1_latents = getattr(stage1_out, "latents", stage1_out)  # type: ignore[attr-defined]
                audio_latents = getattr(stage1_out, "audio_latents", None)

            upsampled = _upsampler_pipe(
                latents=stage1_latents, output_type="latent", return_dict=False
            )[0]

            # Stage 2 — no height/width (inferred from upsampled latents)
            stage2_kwargs = {k: v for k, v in common.items() if k not in ("height", "width")}
            stage2_kwargs.update(dict(
                num_frames=NUM_FRAMES,
                sigmas=STAGE_2_DISTILLED_SIGMA_VALUES,
                latents=upsampled,
                audio_latents=audio_latents,
                noise_scale=STAGE_2_DISTILLED_SIGMA_VALUES[0],
            ))
            stage2_out = _pipe(**stage2_kwargs)  # type: ignore[call-arg]
            frames_raw, audio = _extract_frames(stage2_out)
        else:
            # Single-stage fallback (no upsampler)
            stage2_out = _pipe(
                sigmas=DISTILLED_SIGMA_VALUES,
                **common,
            )
            frames_raw, audio = _extract_frames(stage2_out)

        # Normalise to list[frames] per batch item
        per_item_frames = _normalise_video_frames(frames_raw, batch_size)

        # Log what we got
        try:
            import numpy as np
            for i, fr in enumerate(per_item_frames):
                if isinstance(fr, np.ndarray):
                    print(f"[batch {batch_tag}] item {i} frames shape={fr.shape} dtype={fr.dtype}", flush=True)
                elif isinstance(fr, list):
                    print(f"[batch {batch_tag}] item {i} frames list len={len(fr)} first={type(fr[0]).__name__ if fr else 'empty'}", flush=True)
                else:
                    print(f"[batch {batch_tag}] item {i} frames type={type(fr).__name__}", flush=True)
        except Exception:
            pass

        elapsed = time.time() - t0
        vram_after = _vram_mb()
        print(f"[batch {batch_tag}] inference done in {elapsed:.1f}s vram {vram_before:.0f}->{vram_after:.0f} MB", flush=True)

        # Save each video in the batch
        for idx, rid in enumerate(batch_ids):
            try:
                v = per_item_frames[idx] if idx < len(per_item_frames) else per_item_frames[0]
                a = None
                if audio is not None:
                    try:
                        import torch as _torch
                        if isinstance(audio, list) and idx < len(audio):
                            a = audio[idx]
                            if hasattr(a, "float"):
                                a = a.float().cpu()
                        elif hasattr(audio, "float"):
                            # Single audio tensor for the batch — use for first item only
                            if batch_size == 1:
                                a = audio.float().cpu()
                            else:
                                a = None
                    except Exception:
                        a = None

                out_path = OUTPUT_DIR / _safe_filename(rid)
                sr = None
                try:
                    sr = _pipe.vocoder.config.output_sampling_rate  # type: ignore[union-attr]
                except Exception:
                    sr = 24000

                # encode_video handles (T,H,W,C) numpy or list[PIL]; try it first
                try:
                    encode_video(
                        v,
                        fps=int(FPS),
                        output_path=str(out_path),
                        audio=a,
                        audio_sample_rate=int(sr) if sr and a is not None else None,
                    )
                except Exception as enc_err:
                    # Fallback: if v is list of PIL, encode via imageio directly
                    print(f"[batch {batch_tag}] encode_video failed for {rid}: {enc_err} — trying imageio fallback", flush=True)
                    import imageio as _iio  # type: ignore
                    import numpy as _np
                    # Convert PIL list or float array to uint8
                    if isinstance(v, list) and len(v) > 0 and hasattr(v[0], "save"):
                        frames_u8 = [_np.array(f.convert("RGB")) for f in v]  # type: ignore[union-attr]
                        frames_u8 = _np.stack(frames_u8)
                    elif isinstance(v, _np.ndarray):
                        frames_u8 = v
                        if frames_u8.dtype != _np.uint8:
                            # Assume float in [0,1] or [-1,1]
                            if frames_u8.min() < 0:
                                frames_u8 = ((frames_u8 + 1) / 2 * 255).clip(0, 255).astype(_np.uint8)
                            elif frames_u8.max() <= 1.0:
                                frames_u8 = (frames_u8 * 255).clip(0, 255).astype(_np.uint8)
                            else:
                                frames_u8 = frames_u8.clip(0, 255).astype(_np.uint8)
                    else:
                        raise RuntimeError(f"unknown frame type for fallback: {type(v)}")
                    # imageio expects (T, H, W, C)
                    if frames_u8.ndim == 5:
                        frames_u8 = frames_u8[0]
                    _iio.mimsave(str(out_path), list(frames_u8), fps=int(FPS), macro_block_size=1)
                    # Audio mux fallback: skip audio if encode_video failed (video-only is fine for POC)
                    print(f"[batch {batch_tag}] imageio fallback wrote {out_path}", flush=True)

                media_url = f"/media/{_safe_filename(rid)}"
                s3_media_url = None
                # Push to S3 if caller supplied a presigned PUT (bypasses Next.js pull + Cloudflare)
                with jobs_lock:
                    _rec = jobs.get(rid)
                    put_url = _rec.upload_url if _rec else None
                if put_url:
                    try:
                        from urllib.parse import urlparse, unquote

                        # Supabase endpoint is https://xxx.supabase.co/storage/v1/s3  -> path is /storage/v1/s3/bucket/key
                        # Regular S3 is /bucket/key. Handle both.
                        parsed = urlparse(put_url)
                        p = unquote(parsed.path)
                        # Strip Supabase prefix if present
                        if "/storage/v1/s3/" in p:
                            p = p.split("/storage/v1/s3/", 1)[-1]
                        p = p.lstrip("/")
                        if "/" in p:
                            bucket, key = p.split("/", 1)
                            s3_media_url = f"s3://{bucket}/{key}"
                        elif p:
                            s3_media_url = f"s3://{p}"
                        print(f"[batch {batch_tag}] {rid} pushing to {s3_media_url} ...", flush=True)
                        with open(out_path, "rb") as fh:
                            # Stream PUT — retry 3x
                            last_err = None
                            for attempt in range(3):
                                try:
                                    fh.seek(0)
                                    r = requests.put(
                                        put_url,
                                        data=fh,
                                        headers={"Content-Type": "video/mp4"},
                                        timeout=120,
                                    )
                                    if r.status_code in (200, 201, 204):
                                        print(f"[batch {batch_tag}] {rid} pushed to S3 ({r.status_code})", flush=True)
                                        media_url = s3_media_url  # type: ignore
                                        break
                                    else:
                                        last_err = f"{r.status_code}: {r.text[:300]}"
                                        print(f"[batch {batch_tag}] push attempt {attempt+1} failed: {last_err}", flush=True)
                                except Exception as e:
                                    last_err = str(e)
                                    print(f"[batch {batch_tag}] push attempt {attempt+1} err: {last_err}", flush=True)
                                if attempt < 2:
                                    time.sleep(1 * (2**attempt))
                            else:
                                print(f"[batch {batch_tag}] {rid} S3 push failed after 3 tries: {last_err} — falling back to /media pull", flush=True)
                    except Exception as e:
                        print(f"[batch {batch_tag}] {rid} S3 push setup failed: {e} — falling back to /media", flush=True)

                with jobs_lock:
                    rec = jobs[rid]
                    rec.status = "completed"
                    rec.media_file = str(out_path)
                    rec.media_url = media_url
                    rec.finished_at = time.time()
                    rec.elapsed_s = rec.finished_at - (rec.started_at or rec.finished_at)
                    rec.peak_vram_mb = vram_after
                    log_job(rec)
                completed_order.append(rid)
                print(f"[batch {batch_tag}] {rid} -> {out_path} ({out_path.stat().st_size/1e6:.1f} MB) media_url={media_url}", flush=True)

            except Exception as e:
                import traceback; traceback.print_exc()
                with jobs_lock:
                    rec = jobs[rid]
                    rec.status = "error"
                    rec.error = f"encode failed: {e}"
                    rec.finished_at = time.time()
                    log_job(rec)

    except Exception as e:
        import traceback; traceback.print_exc()
        err = f"{e}"
        print(f"[batch {batch_tag}] FAILED: {err}", flush=True)

        # Batching fallback: if the pipeline rejected the batched image list
        # (e.g. image_crf path), retry each job sequentially.
        if batch_size > 1 and "image_crf" in err:
            print(f"[batch {batch_tag}] retrying {batch_size} jobs sequentially (image_crf fallback)", flush=True)
            for rid in batch_ids:
                # Reset to queued so the next batcher iteration picks them up one-by-one
                with jobs_lock:
                    rec = jobs.get(rid)
                    if rec and rec.status == "processing":
                        rec.status = "queued"
                        rec.started_at = None
                        log_job(rec)
                with queue_lock:
                    # push to front so they run next, in original order
                    queue.appendleft(rid)
            # Temporarily cap batch window so they run one at a time
            # (rely on MAX_BATCH=1 on next iteration if caller wants; here just re-queue)
            touch_activity()
            return

        for rid in batch_ids:
            with jobs_lock:
                rec = jobs.get(rid)
                if rec and rec.status == "processing":
                    rec.status = "error"
                    rec.error = err[:500]
                    rec.finished_at = time.time()
                    if rec.started_at:
                        rec.elapsed_s = rec.finished_at - rec.started_at
                    log_job(rec)

    touch_activity()

def _batcher_loop():
    """Background thread: collects up to MAX_BATCH queued jobs and runs them."""
    # Wait for model to at least start loading; poll queue continuously
    BATCH_WINDOW_SEC = 0.8  # window to gather concurrent arrivals into one batch
    while True:
        # Small sleep to batch near-simultaneous arrivals
        time.sleep(BATCH_WINDOW_SEC)

        batch: list[str] = []
        with queue_lock:
            while queue and len(batch) < MAX_BATCH:
                batch.append(queue.popleft())

        if not batch:
            continue

        # If model not yet loaded, _run_batch will re-queue; otherwise run
        _run_batch(batch)

threading.Thread(target=_batcher_loop, daemon=True, name="ltx-batcher").start()

# ---------------------------------------------------------------------------
# Idle + session watchdogs (self-pause)
# ---------------------------------------------------------------------------
def _self_pause(reason: str) -> bool:
    token = os.environ.get("JL_API_KEY")
    mid = os.environ.get("MACHINE_ID")
    if not token or not mid:
        print(f"[pause] skip ({reason}): JL_API_KEY or MACHINE_ID missing", flush=True)
        return False
    try:
        print(f"[pause] triggering: {reason} (machine {mid})", flush=True)
        try:
            from jarvislabs import Client  # type: ignore
            with Client(api_key=token) as client:
                client.instances.pause(int(mid))
            print("[pause] done via SDK", flush=True)
            return True
        except ImportError:
            # SDK not installed — try raw HTTP to backend* + jl CLI fallback
            region = os.environ.get("JARVISLABS_REGION") or os.environ.get("JL_REGION") or "india-chennai-01"
            region_urls = {
                "india-chennai-01": "https://backendc.jarvislabs.net/",
                "india-noida-01": "https://backendn.jarvislabs.net/",
                "europe-01": "https://backendeu.jarvislabs.net/",
            }
            alias = {"IN1": "india-chennai-01", "IN2": "india-noida-01", "EU1": "europe-01"}
            region = alias.get(region, region)
            base = region_urls.get(region, region_urls["india-chennai-01"])
            try:
                r = requests.post(f"{base.rstrip('/')}/misc/pause", params={"machine_id": mid}, headers={"Authorization": f"Bearer {token}"}, timeout=15)
                if r.status_code in (200, 201, 202):
                    print(f"[pause] done via raw {base}misc/pause {r.status_code}", flush=True)
                    return True
                print(f"[pause] raw pause {r.status_code}: {r.text[:200]}", flush=True)
            except Exception as e2:
                print(f"[pause] raw pause failed: {e2}", flush=True)
            try:
                subprocess.run(["jl", "pause", str(mid), "--yes"], env={**os.environ, "JL_API_KEY": token}, timeout=30)
                print("[pause] done via jl CLI", flush=True)
                return True
            except Exception as e3:
                print(f"[pause] jl CLI also failed: {e3}", flush=True)
                return False
    except Exception as e:
        print(f"[pause] failed: {e}", flush=True)
        return False
    return False

def _watchdog_loop():
    consecutive_failures = 0
    while True:
        time.sleep(30)
        now = time.time()
        # Session cap — retry up to 3 times before giving up
        if now - BOOT_TS > MAX_SESSION_MIN_SEC * 60:
            ok = _self_pause(f"session cap {MAX_SESSION_MIN_SEC} min reached")
            if ok:
                break
            consecutive_failures += 1
            if consecutive_failures >= 3:
                print("[watchdog] session pause failed 3x, breaking anyway", flush=True)
                break
            continue
        # Idle check: no queued/processing jobs and no recent activity
        with jobs_lock:
            active = any(r.status in ("queued", "processing") for r in jobs.values())
        idle_for = now - last_activity_ts
        if not active and idle_for >= IDLE_TIMEOUT_SEC:
            if now - last_media_ts >= 30:
                ok = _self_pause(f"idle {idle_for:.0f}s (threshold {IDLE_TIMEOUT_SEC}s)")
                if ok:
                    break
                consecutive_failures += 1
                if consecutive_failures >= 3:
                    print("[watchdog] idle pause failed 3x, will retry after 2min", flush=True)
                    time.sleep(120)
                    consecutive_failures = 0
        else:
            consecutive_failures = 0

threading.Thread(target=_watchdog_loop, daemon=True, name="watchdog").start()

# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
class GenerateRequest(BaseModel):
    prompt: str = Field(..., min_length=3, max_length=1200)
    image_url: str = Field(..., min_length=8)
    duration: float = Field(default=4.0, ge=1.0, le=10.0)
    cameraMotion: str = Field(default="static tripod")
    upload_url: str | None = Field(default=None, alias="upload_url")

class GenerateResponse(BaseModel):
    request_id: str
    status: str = "queued"

@app.get("/health")
def health():
    vram = _vram_mb()
    uptime = time.time() - BOOT_TS
    with jobs_lock:
        q = sum(1 for r in jobs.values() if r.status == "queued")
        p = sum(1 for r in jobs.values() if r.status == "processing")
        c = sum(1 for r in jobs.values() if r.status == "completed")
        e = sum(1 for r in jobs.values() if r.status == "error")
    return {
        "ok": True,
        "model_loaded": _model_loaded,
        "model_error": _model_error,
        "uptime_s": round(uptime, 1),
        "vram_mb": vram,
        "queue_depth": q,
        "processing": p,
        "completed": c,
        "errors": e,
        "max_batch": MAX_BATCH,
        "idle_timeout_s": IDLE_TIMEOUT_SEC,
        "max_session_min": MAX_SESSION_MIN_SEC,
        "num_frames": NUM_FRAMES,
        "resolution": f"{STAGE1_W}x{STAGE1_H} base -> {STAGE1_W*2}x{STAGE1_H*2} (2x upscale)" if _upsampler_pipe else f"{STAGE1_W}x{STAGE1_H}",
    }

@app.post("/generate", response_model=GenerateResponse)
def generate(req: GenerateRequest):
    rid = str(uuid.uuid4())
    rec = JobRecord(
        request_id=rid,
        status="queued",
        prompt=req.prompt,
        image_url=req.image_url,
        duration=req.duration,
        camera_motion=req.cameraMotion,
        upload_url=req.upload_url,
        created_at=time.time(),
    )
    with jobs_lock:
        jobs[rid] = rec
        log_job(rec)
    with queue_lock:
        queue.append(rid)
    touch_activity()
    # Ensure model loading has started
    if _pipe is None and _model_error is None:
        threading.Thread(target=_load_model, daemon=True).start()
    return GenerateResponse(request_id=rid, status="queued")

@app.get("/status/{request_id}")
def get_status(request_id: str):
    with jobs_lock:
        rec = jobs.get(request_id)
    if not rec:
        raise HTTPException(status_code=404, detail="request_id not found")
    # Build absolute media URL if completed (client will fetch /media/{file})
    # The Next.js app downloads via the instance's public API URL + rec.media_url
    return {
        "request_id": rec.request_id,
        "status": rec.status,  # queued | processing | completed | error
        "media_url": rec.media_url,
        "error": rec.error,
        "metrics": {
            "elapsed_s": rec.elapsed_s,
            "batch_size": rec.batch_size,
            "peak_vram_mb": rec.peak_vram_mb,
            "created_at": rec.created_at,
            "started_at": rec.started_at,
            "finished_at": rec.finished_at,
        },
    }

@app.get("/media/{filename}")
def serve_media(filename: str):
    # Track media fetch for idle grace period
    global last_media_ts
    last_media_ts = time.time()
    touch_activity()
    # Prevent path traversal
    if "/" in filename or "\\" in filename or ".." in filename:
        raise HTTPException(status_code=400, detail="bad filename")
    path = OUTPUT_DIR / filename
    if not path.exists():
        raise HTTPException(status_code=404, detail="file not found")
    # Touch activity so idle watchdog knows media is still being pulled
    return FileResponse(str(path), media_type="video/mp4", filename=filename)

@app.post("/admin/pause")
def admin_pause(background_tasks: BackgroundTasks):
    """Called by the Next.js app after export completes. Drains then self-pauses."""
    # Don't pause immediately if jobs are still in flight — wait a moment
    def _drain_and_pause():
        for _ in range(30):
            with jobs_lock:
                active = any(r.status in ("queued", "processing") for r in jobs.values())
            if not active:
                break
            time.sleep(2)
        # Extra grace for media downloads
        time.sleep(15)
        _self_pause("admin/pause requested (post-export)")

    background_tasks.add_task(_drain_and_pause)
    return {"ok": True, "message": "drain then pause scheduled"}

@app.get("/report")
def report():
    """POC metrics table — call before pausing to capture results."""
    with jobs_lock:
        all_recs = list(jobs.values())
    done = [r for r in all_recs if r.status == "completed" and r.elapsed_s]
    errs = [r for r in all_recs if r.status == "error"]

    # Group by batch_size to show scaling
    by_batch: dict[int, list[JobRecord]] = {}
    for r in done:
        by_batch.setdefault(r.batch_size or 1, []).append(r)

    # Throughput at max batch (videos/hr)
    rate_per_hr = 1.89  # RTX Pro 6000 on-demand; updated if env overrides
    try:
        rate_per_hr = float(os.environ.get("GPU_RATE_PER_HR", "1.89"))
    except Exception:
        pass

    def stats(rs: list[JobRecord]):
        if not rs:
            return None
        els = sorted(r.elapsed_s for r in rs if r.elapsed_s)  # type: ignore[union-attr]
        n = len(els)
        avg = sum(els) / n
        p50 = els[n // 2]
        p95 = els[int(n * 0.95)] if n >= 2 else els[-1]
        # Throughput: batch_size videos per avg elapsed
        bs = rs[0].batch_size or 1
        vids_per_hr = (3600 / avg) * bs if avg else 0
        cost_per_vid = (rate_per_hr / vids_per_hr) if vids_per_hr else None
        vrams = [r.peak_vram_mb for r in rs if r.peak_vram_mb]
        return {
            "count": n,
            "batch_size": bs,
            "avg_s": round(avg, 1),
            "p50_s": round(p50, 1),
            "p95_s": round(p95, 1),
            "vids_per_hr": round(vids_per_hr, 1),
            "cost_per_video_usd": round(cost_per_vid, 4) if cost_per_vid else None,
            "peak_vram_mb_avg": round(sum(vrams) / len(vrams)) if vrams else None,
        }

    summary = {str(k): stats(v) for k, v in sorted(by_batch.items())}
    overall = stats(done) if done else None

    return {
        "uptime_s": round(time.time() - BOOT_TS, 1),
        "total": len(all_recs),
        "completed": len(done),
        "errors": len(errs),
        "by_batch_size": summary,
        "overall": overall,
        "gpu_rate_per_hr": rate_per_hr,
        "max_batch_config": MAX_BATCH,
        "errors_detail": [{"id": r.request_id[:8], "error": r.error} for r in errs[:10]],
    }

# Serve /media also as static for convenience (in addition to the explicit route above)
# Note: explicit /media/{filename} route takes precedence; this is fallback
try:
    app.mount("/outputs", StaticFiles(directory=str(OUTPUT_DIR)), name="outputs")
except Exception:
    pass
