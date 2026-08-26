#!/usr/bin/env bash
# ==============================================================================
# LTX-2.5 self-hosted bootstrap — runs as a JarvisLabs startup script.
# Binds FastAPI to 0.0.0.0:6006 (the proxied "API" port).
# Designed to be pasted into the dashboard Scripts UI as-is.
#
# Env vars: loaded from ~/.ltx-env (VM - persistent) or dashboard injection.
#   HF_TOKEN   — HuggingFace read token with LTX-2.5 access
#   JL_API_KEY — JarvisLabs API key (enables self-pause)
# Optional:
#   MAX_BATCH            default 4
#   IDLE_TIMEOUT_SEC     default 600  (10 min)
#   MAX_SESSION_MIN_SEC  default 90
# ==============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# 0. Load persistent env file (VM path - survives pause/resume)
# ---------------------------------------------------------------------------
for _env in "$HOME/.ltx-env" "/home/.ltx-env" "$HOME/.env" ; do
  if [ -f "$_env" ]; then
    echo "Sourcing env from $_env"
    set -a; . "$_env" 2>/dev/null || true; set +a
  fi
done

LOG="$HOME/bootstrap.log"
exec > >(tee -a "$LOG") 2>&1
echo "=== LTX bootstrap start $(date -u +%FT%TZ) ==="
echo "HOME=$HOME  USER=$(whoami)  MACHINE_ID=${MACHINE_ID:-unset}"
echo "HF_TOKEN=${HF_TOKEN:+set}  JL_API_KEY=${JL_API_KEY:+set}"

if [ -z "${HF_TOKEN:-}" ]; then
  echo "ERROR: HF_TOKEN is not set."
  echo "  VM fix: create ~/.ltx-env with:"
  echo "    export HF_TOKEN=\"hf_...\""
  echo "    export JL_API_KEY=\"...\""
  echo "  then re-run:  set -a; source ~/.ltx-env; set +a; bash $0"
  exit 1
fi

# 0b. Disk hygiene + pre-flight (lightweight — do not purge pip cache so resume stays fast)
echo "--- disk check ---"
df -h /home || true
# Keep only last 200 lines of old logs to reclaim space (no conda/pip purge on resume)
for _log in "$HOME/bootstrap.log" "$HOME/service.log"; do
  if [ -f "$_log" ] && [ "$(wc -l < "$_log" 2>/dev/null || echo 0)" -gt 500 ]; then
    tail -n 200 "$_log" > "${_log}.tmp" && mv "${_log}.tmp" "$_log" || true
  fi
done
df -h /home || true
FREE_KB=$(df --output=avail /home 2>/dev/null | tail -1 | tr -d ' ' || echo 0)
# Require ~80 GB free before downloading (weights ~71 GB + headroom)
if [ "$FREE_KB" -lt 83886080 ] 2>/dev/null; then
  FREE_GB=$((FREE_KB / 1024 / 1024))
  echo "WARNING: only ${FREE_GB} GB free on /home (need ~80 GB). Attempting targeted download anyway."
  echo "If this fails, expand storage: Dashboard > Pause > Resume > Storage 150-250, or run: rm -rf ~/models && retry."
fi

# ---------------------------------------------------------------------------
# 1. Python deps — uv venv under $HOME so it survives pause/resume
#    (/root/miniconda3 is ephemeral and loses pip installs on resume)
# ---------------------------------------------------------------------------
echo "--- ensuring uv + venv ---"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv &>/dev/null; then
  echo "Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh 2>&1 | tail -5
  export PATH="$HOME/.local/bin:$PATH"
fi
echo "uv: $(uv --version 2>&1)"

VENV="$HOME/.venv-ltx"
PROJECT="$HOME/ltx-proj"
mkdir -p "$PROJECT"
if [ ! -f "$PROJECT/pyproject.toml" ]; then
  echo "Init uv project at $PROJECT ..."
  (cd "$PROJECT" && uv init --bare --python 3.10 --no-readme --vcs none 2>&1 | tail -5)
fi
# Ensure venv exists and is linked to project
if [ ! -d "$VENV" ]; then
  echo "Creating venv at $VENV ..."
  uv venv "$VENV" --python 3.10 --seed 2>&1 | tail -5
fi
# Link project venv to our persistent venv
if [ ! -e "$PROJECT/.venv" ]; then
  ln -s "$VENV" "$PROJECT/.venv" 2>/dev/null || true
fi
VPY="$VENV/bin/python"
VPIP="$VENV/bin/pip"

echo "--- installing python deps (guarded — skips if already present) ---"
# Non-torch deps: only if FastAPI still missing (fast path on resume ~0s)
if ! "$VPY" -c "import fastapi" 2>/dev/null; then
  echo "Installing non-torch deps via uv add..."
  (cd "$PROJECT" && uv add --quiet \
    "fastapi>=0.110" \
    "uvicorn[standard]>=0.30" \
    "huggingface_hub>=0.27" \
    "accelerate>=1.2" \
    "sentencepiece" \
    "protobuf" \
    "safetensors" \
    "einops" \
    "av" \
    "imageio[ffmpeg]" \
    "pillow" \
    "requests" 2>&1 | tail -10)
else
  echo "Non-torch deps already installed (skip)"
fi

# torch + torchvision + NCCL — Blackwell (RTX Pro 6000 = sm_120) needs cu128 + torch >=2.8
# Guard: resume fast if Blackwell-capable torch already present, else install correct build.
if "$VPY" -c "import torch; assert torch.cuda.get_device_capability()[0] >= 12" 2>/dev/null; then
  echo "torch with Blackwell (sm_120) support already installed (skip)"
elif "$VPY" -c "import torch; print(torch.__version__)" 2>/dev/null | grep -qE "2\.(8|9)\."; then
  # Already on 2.8+ (likely cu128) — keep it, just verify cuda works
  if "$VPY" -c "import torch; assert torch.cuda.is_available()" 2>/dev/null; then
    echo "torch 2.8+ already installed (skip)"
  else
    echo "torch 2.8+ present but cuda unavailable — reinstalling cu128..."
    "$VPY" -m pip install --quiet --upgrade "torch==2.8.0" "torchvision==0.23.0" --index-url https://download.pytorch.org/whl/cu128 2>&1 | tail -10
  fi
else
  # Detect Blackwell: RTX PRO 6000 / 5090 etc need cu128
  IS_BLACKWELL=0
  if nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | grep -q "12\."; then IS_BLACKWELL=1; fi
  if [ "$IS_BLACKWELL" = "1" ] || lspci 2>/dev/null | grep -qi "Blackwell"; then
    echo "Blackwell GPU detected — installing torch 2.8.0 cu128 (sm_120)..."
    "$VPY" -m pip install --quiet --upgrade "torch==2.8.0" "torchvision==0.23.0" "nvidia-nccl-cu12" --index-url https://download.pytorch.org/whl/cu128 2>&1 | tail -20
    if ! "$VPY" -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.version.cuda)" 2>/dev/null; then
      echo "cu128 install failed — trying cu126 fallback..."
      "$VPY" -m pip install --quiet --upgrade "torch==2.8.0" "torchvision==0.23.0" --index-url https://download.pytorch.org/whl/cu126 2>&1 | tail -10
    fi
  else
    echo "Non-Blackwell GPU — installing torch 2.5.1 cu121..."
    "$VPY" -m pip install --quiet "torch==2.5.1" "torchvision==0.20.1" "nvidia-nccl-cu12" --index-url https://download.pytorch.org/whl/cu121 2>&1 | tail -10
  fi
  if ! "$VPY" -c "import torch; print(torch.__version__)" 2>/dev/null; then
    echo "torch install still failing — trying 2.5.1 cu121 force reinstall..."
    "$VPY" -m pip install --quiet --force-reinstall --no-cache-dir "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cu121 2>&1 | tail -10
  fi
fi
# Show final torch + cuda capability for debugging
"$VPY" -c "import torch; print(f'torch {torch.__version__} cuda={torch.cuda.is_available()} cuda_ver={getattr(torch.version, \"cuda\", \"?\")} cap={torch.cuda.get_device_capability() if torch.cuda.is_available() else \"n/a\"}')" 2>&1 | tail -5 || true

# transformers + diffusers from git main for Gemma4 — guard by import, pin via env or default to main
TRANSFORMERS_REF="${TRANSFORMERS_REF:-main}"
DIFFUSERS_REF="${DIFFUSERS_REF:-main}"
if ! "$VPY" -c "from transformers import Gemma4Processor; from diffusers import LTX2ImageToVideoPipeline" 2>/dev/null; then
  echo "Installing transformers@${TRANSFORMERS_REF} + diffusers@${DIFFUSERS_REF} (Gemma4)..."
  "$VPY" -m pip install --quiet --no-deps "git+https://github.com/huggingface/transformers.git@${TRANSFORMERS_REF}" 2>&1 | tail -10
  "$VPY" -m pip install --quiet --no-deps "git+https://github.com/huggingface/diffusers.git@${DIFFUSERS_REF}" 2>&1 | tail -10
  # Also sync uv project so pyproject reflects the git pins (no --refresh on resume)
  (cd "$PROJECT" && uv add --quiet "transformers @ git+https://github.com/huggingface/transformers.git@${TRANSFORMERS_REF}" 2>&1 | tail -3 || true)
  (cd "$PROJECT" && uv add --quiet "diffusers @ git+https://github.com/huggingface/diffusers.git@${DIFFUSERS_REF}" 2>&1 | tail -3 || true)
else
  echo "transformers + diffusers (Gemma4) already installed (skip)"
fi

echo "pip list (key pkgs) from venv:"
"$VPY" -m pip list 2>&1 | grep -iE "diffusers|transformers|torch|fastapi|uvicorn|accelerate" || true
"$VPY" -c "import torch; print(f'torch {torch.__version__} cuda={torch.cuda.is_available()} cuda_ver={torch.version.cuda}')"
# Verbose check — show underlying cause if Gemma4Processor is missing deps
"$VPY" -c "
try:
    from transformers import Gemma4UnifiedForConditionalGeneration, Gemma4Processor
    print('transformers gemma4 ok:', Gemma4UnifiedForConditionalGeneration.__name__, Gemma4Processor.__name__)
except ModuleNotFoundError as e:
    import traceback; traceback.print_exc()
    print('--- full Gemma4Processor import chain ---')
    try:
        import importlib; m = importlib.import_module('transformers.models.gemma4.processing_gemma4')
        print('direct import ok')
    except Exception as e2:
        traceback.print_exc()
        print(f'underlying: {e2}')
" 2>&1 | tail -50
# If Gemma4Processor still fails, install its missing deps and re-check (Blackwell-aware so we don't downgrade cu128)
if ! "$VPY" -c "from transformers import Gemma4Processor" 2>/dev/null; then
  echo "Gemma4Processor still failing — installing torchvision + extras..."
  _IS_BW=0
  if nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>/dev/null | grep -q "12\."; then _IS_BW=1; fi
  if [ "$_IS_BW" = "1" ] || "$VPY" -c "import torch; print(torch.__version__)" 2>/dev/null | grep -qE "2\.(8|9)\."; then
    "$VPY" -m pip install --quiet --upgrade "torchvision==0.23.0" --index-url https://download.pytorch.org/whl/cu128 2>&1 | tail -10
  else
    "$VPY" -m pip install --quiet --upgrade "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cu121 2>&1 | tail -10
  fi
  "$VPY" -m pip install --quiet --upgrade "tokenizers>=0.22" "tiktoken>=0.11" 2>&1 | tail -5
  "$VPY" -c "from transformers import Gemma4Processor; print('gemma4 processor ok after extra deps')" 2>&1 | tail -5
fi

# Convenience: make `python3` resolve to venv python for the rest of this script
# (weight download + health checks)
export PATH="$VENV/bin:$PATH"
# Keep a system python3 fallback via absolute path if needed
SYS_PY="/root/miniconda3/envs/py3.10/bin/python"
if [ ! -x "$SYS_PY" ]; then SYS_PY="$(which python3 2>/dev/null || echo python3)"; fi

# ---------------------------------------------------------------------------
# 2. Model weights — targeted hf download (not full snapshot)
#     Avoids double-staging in cache + pulls only what main.py loads.
# ---------------------------------------------------------------------------
echo "--- downloading weights (targeted) ---"
MODELS_DIR="$HOME/models"
mkdir -p "$MODELS_DIR"

"$VPY" << 'PYEOF'
import os, sys, subprocess
from pathlib import Path

token = os.environ["HF_TOKEN"]
models_dir = Path.home() / "models"
target = models_dir / "LTX-2.5-Diffusers"
target.mkdir(parents=True, exist_ok=True)

# Only the files main.py actually loads (bf16 diffusers pack)
# Full snapshot is ~100 GB; this is ~71 GB and avoids cache duplication.
REPO = "Lightricks/LTX-2.5-Diffusers"
FILES = [
    # Core pipeline
    "model_index.json",
    # Scheduler / VAE configs are small but required
    # Large weight files
    "transformer/diffusion_pytorch_model.safetensors",
    "text_encoder/model.safetensors",
    "vae/diffusion_pytorch_model.safetensors",
    # Upsample
    "latent_upsampler/diffusion_pytorch_model.safetensors",
]

# Use hf download for targeted files (huggingface_hub >=0.27 supports hf_download)
from huggingface_hub import hf_hub_download

failed = []
for fname in FILES:
    # Skip if already present and non-empty
    dest = target / fname
    if dest.exists() and dest.stat().st_size > 1024:
        print(f"  skip (exists): {fname} ({dest.stat().st_size/1e9:.1f} GB)", flush=True)
        continue
    print(f"  downloading: {fname} ...", flush=True)
    try:
        # hf_hub_download handles gated repos via token
        # We force local_dir layout by downloading then moving
        tmp = hf_hub_download(
            repo_id=REPO,
            filename=fname,
            token=token,
            local_dir=str(target),
            local_dir_use_symlinks=False,
        )
        print(f"    -> {tmp}", flush=True)
    except Exception as e:
        print(f"    FAILED {fname}: {e}", file=sys.stderr, flush=True)
        failed.append((fname, str(e)))

# Also ensure tokenizer / config files that snapshot would have pulled
# Fetch any small config files that may be missing
SMALL_FILES = [
    "tokenizer/tokenizer.json",
    "tokenizer/tokenizer_config.json",
    "tokenizer/special_tokens_map.json",
    "scheduler/scheduler_config.json",
    "vae/config.json",
    "text_encoder/config.json",
    "transformer/config.json",
]
for fname in SMALL_FILES:
    dest = target / fname
    if dest.exists():
        continue
    try:
        hf_hub_download(repo_id=REPO, filename=fname, token=token, local_dir=str(target), local_dir_use_symlinks=False)
        print(f"  fetched config: {fname}", flush=True)
    except Exception:
        pass  # non-fatal for small configs

if failed:
    print(f"\n{len(failed)} file(s) failed:", file=sys.stderr, flush=True)
    for f, e in failed:
        print(f"  {f}: {e}", file=sys.stderr, flush=True)
    # Fall back to snapshot_download if targeted failed (handles layout differences)
    print("\nFalling back to snapshot_download for missing files...", flush=True)
    try:
        from huggingface_hub import snapshot_download
        path = snapshot_download(
            repo_id=REPO,
            local_dir=str(target),
            token=token,
            local_dir_use_symlinks=False,
            max_workers=2,
            # Only fetch what we haven't got — snapshot will skip existing
        )
        print(f"Fallback done: {path}", flush=True)
        failed = []
    except Exception as e2:
        print(f"Fallback also failed: {e2}", file=sys.stderr, flush=True)

# Quick size check
try:
    r = subprocess.run(["du", "-sh", str(target)], capture_output=True, text=True, timeout=10)
    print(r.stdout.strip(), flush=True)
except Exception:
    pass
r2 = subprocess.run(["du", "-sh", str(models_dir)], capture_output=True, text=True, timeout=10)
print(f"Total models: {r2.stdout.strip()}", flush=True)

if failed:
    print("ERROR: some files still missing — service may fail to load.", file=sys.stderr, flush=True)
    sys.exit(1)
PYEOF

echo "Weights ready: $(du -sh "$MODELS_DIR" 2>/dev/null | head -1)"
df -h /home | tail -1

# ---------------------------------------------------------------------------
# 3. Launch the FastAPI service (background, survives this script)
# ---------------------------------------------------------------------------
echo "--- launching gpu-service on :6006 ---"
SERVICE_DIR="$HOME/gpu-service"
if [ ! -f "$SERVICE_DIR/main.py" ]; then
  echo "WARNING: $SERVICE_DIR/main.py not found. Searching..."
  for cand in "$HOME/gpu-service/main.py" "$HOME/ai-video/gpu-service/main.py" "./gpu-service/main.py"; do
    if [ -f "$cand" ]; then
      mkdir -p "$SERVICE_DIR"
      cp -r "$(dirname "$cand")"/* "$SERVICE_DIR"/ 2>/dev/null || true
      echo "Copied service from $cand"
      break
    fi
  done
fi

if [ ! -f "$SERVICE_DIR/main.py" ]; then
  echo "ERROR: gpu-service/main.py still missing. Upload the gpu-service/ folder to \$HOME/gpu-service/ and re-run."
  echo "  e.g. from local:  wsl bash -c 'scp -r /mnt/d/ai-video/gpu-service root@<vm-ip>:/home/'"
  exit 1
fi

# Kill any previous uvicorn on 6006 (resume case)
pkill -f "uvicorn.*6006" 2>/dev/null || true
sleep 1

export HF_TOKEN JL_API_KEY MACHINE_ID
export MAX_BATCH="${MAX_BATCH:-4}"
export IDLE_TIMEOUT_SEC="${IDLE_TIMEOUT_SEC:-600}"
export MAX_SESSION_MIN_SEC="${MAX_SESSION_MIN_SEC:-90}"
export MODELS_DIR
export PYTHONUNBUFFERED=1

nohup "$VPY" -m uvicorn main:app --host 0.0.0.0 --port 6006 --app-dir "$SERVICE_DIR" \
  > "$HOME/service.log" 2>&1 &
UVICORN_PID=$!
echo "uvicorn pid=$UVICORN_PID  venv=$VENV  log=$HOME/service.log"

echo "Waiting for /health ..."
for i in $(seq 1 120); do
  if curl -sf http://127.0.0.1:6006/health >/dev/null 2>&1; then
    echo "Service healthy after ${i}s"
    curl -s http://127.0.0.1:6006/health | head -c 800; echo
    break
  fi
  if ! kill -0 "$UVICORN_PID" 2>/dev/null; then
    echo "uvicorn died! tail service.log:"
    tail -n 150 "$HOME/service.log" || true
    exit 1
  fi
  if [ $((i % 10)) -eq 0 ]; then echo "  ... still waiting (${i}s)"; fi
  sleep 1
done

if ! curl -sf http://127.0.0.1:6006/health >/dev/null 2>&1; then
  echo "ERROR: service did not become healthy within 120s. tail service.log:"
  tail -n 300 "$HOME/service.log" || true
  exit 1
fi

echo "=== bootstrap done $(date -u +%FT%TZ) — service on :6006 ==="
echo "API URL: check dashboard > instance > API button (or http://<vm-ip>:6006)"
echo "Logs: tail -f $HOME/service.log  and  tail -f $LOG"
