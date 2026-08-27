#!/usr/bin/env bash
# ==============================================================================
# 00-common.sh — sourced by every bootstrap stage (and usable standalone).
# Loads persistent env, sets up logging, hard guards, disk pre-flight,
# and defines the shared filesystem layout used by all stages.
#
# Env vars: loaded from ~/.ltx-env (VM path — survives pause/resume).
#   HF_TOKEN   — HuggingFace read token with LTX-2.5 access (REQUIRED)
#   JL_API_KEY — JarvisLabs API key (enables self-pause)
# Optional:
#   MAX_BATCH            default 4
#   IDLE_TIMEOUT_SEC     default 600  (10 min)
#   MAX_SESSION_MIN_SEC  default 90
# ==============================================================================

set -euo pipefail

# ---------------------------------------------------------------------------
# Persistent env file (survives pause/resume)
# ---------------------------------------------------------------------------
for _env in "$HOME/.ltx-env" "/home/.ltx-env" "$HOME/.env" ; do
  if [ -f "$_env" ]; then
    echo "Sourcing env from $_env"
    set -a; . "$_env" 2>/dev/null || true; set +a
  fi
done

# Resolve persistent home — on JarvisLabs $HOME may be /root while
# persistent storage + ltx-scripts live at /home.
_PERSIST_HOME="$HOME"
for _cand in "/home" "$HOME"; do
  if [ -d "$_cand/ltx-scripts" ] || [ -d "$_cand/.venv-ltx" ]; then
    _PERSIST_HOME="$_cand"
    break
  fi
done
# Fresh instance with no markers yet: prefer /home when it exists
if [ ! -d "$_PERSIST_HOME/ltx-scripts" ] && [ ! -d "$_PERSIST_HOME/.venv-ltx" ] && [ -d "/home" ]; then
  _PERSIST_HOME="/home"
fi
# Use persistent home for artefacts that must survive pause/resume
if [ "$_PERSIST_HOME" != "$HOME" ]; then
  echo "Note: persistent home is $_PERSIST_HOME (HOME=$HOME) — using $_PERSIST_HOME for venv/models/logs"
fi

LOG="$_PERSIST_HOME/bootstrap.log"
exec > >(tee -a "$LOG") 2>&1
echo "=== [$(basename "${BASH_SOURCE[1]:-$0}")] start $(date -u +%FT%TZ) ==="
echo "HOME=$HOME  PERSIST_HOME=$_PERSIST_HOME  USER=$(whoami)  MACHINE_ID=${MACHINE_ID:-unset}"
echo "HF_TOKEN=${HF_TOKEN:+set}  JL_API_KEY=${JL_API_KEY:+set}"

if [ -z "${HF_TOKEN:-}" ]; then
  echo "ERROR: HF_TOKEN is not set."
  echo "  VM fix: create ~/.ltx-env with:"
  echo "    export HF_TOKEN=\"hf_...\""
  echo "    export JL_API_KEY=\"...\""
  echo "  then resume the instance (startup script re-runs automatically)."
  exit 1
fi

# ---------------------------------------------------------------------------
# Disk hygiene + pre-flight (lightweight — do not purge pip cache so resume stays fast)
# ---------------------------------------------------------------------------
echo "--- disk check ---"
df -h /home || true
# Keep only last 200 lines of old logs to reclaim space (no conda/pip purge on resume)
for _log in "$_PERSIST_HOME/bootstrap.log" "$_PERSIST_HOME/service.log"; do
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
# Shared filesystem layout (identical on every stage — survives subshells)
# Uses persistent home so venv/models survive pause/resume even when $HOME=/root.
# ---------------------------------------------------------------------------
VENV="$_PERSIST_HOME/.venv-ltx"
PROJECT="$_PERSIST_HOME/ltx-proj"
export MODELS_DIR="${MODELS_DIR:-$_PERSIST_HOME/models}"
VPY="$VENV/bin/python"
VPIP="$VENV/bin/pip"
# Export so child stages + python's Path.home() fallback resolve consistently
export _PERSIST_HOME
# Keep $HOME in sync for tools that respect it (optional, non-destructive)
if [ "$_PERSIST_HOME" != "$HOME" ] && [ -z "${LTX_KEEP_HOME:-}" ]; then
  export HOME="$_PERSIST_HOME"
fi
