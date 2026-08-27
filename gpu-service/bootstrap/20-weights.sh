#!/usr/bin/env bash
# ==============================================================================
# 20-weights.sh — targeted HuggingFace download of the LTX-2.5 diffusers pack.
# Pulls only what gpu-service/main.py loads (~71 GB vs ~100 GB snapshot).
# Guarded: skips files already on disk (fast warm resume).
# ==============================================================================
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/00-common.sh"

echo "--- downloading weights (targeted) ---"
mkdir -p "$MODELS_DIR"

"$VPY" << 'PYEOF'
import os, sys, subprocess
from pathlib import Path

token = os.environ["HF_TOKEN"]
models_dir = Path(os.environ.get("MODELS_DIR", str(Path.home() / "models")))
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
echo "--- stage 20-weights done ---"
