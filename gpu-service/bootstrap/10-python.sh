#!/usr/bin/env bash
# ==============================================================================
# 10-python.sh — uv + persistent venv + all Python deps.
# Guarded: every install step skips when already satisfied (fast warm resume).
# ==============================================================================
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/00-common.sh"

# ---------------------------------------------------------------------------
# uv + venv under $HOME so it survives pause/resume
# (/root/miniconda3 is ephemeral and loses pip installs on resume)
# ---------------------------------------------------------------------------
echo "--- ensuring uv + venv ---"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v uv &>/dev/null; then
  echo "Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh 2>&1 | tail -5
  export PATH="$HOME/.local/bin:$PATH"
fi
echo "uv: $(uv --version 2>&1)"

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

echo "--- stage 10-python done ---"
