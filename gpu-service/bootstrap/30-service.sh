#!/usr/bin/env bash
# ==============================================================================
# 30-service.sh — launch the FastAPI gateway on :6006 and wait for /health.
# Expects gpu-service/main.py at $HOME/gpu-service/ (uploaded separately).
# Kills any previous uvicorn first (resume case).
# ==============================================================================
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/00-common.sh"

echo "--- launching gpu-service on :6006 ---"
SERVICE_DIR="$_PERSIST_HOME/gpu-service"
if [ ! -f "$SERVICE_DIR/main.py" ]; then
  echo "WARNING: $SERVICE_DIR/main.py not found. Searching..."
  for cand in "$_PERSIST_HOME/gpu-service/main.py" "/home/gpu-service/main.py" "$HOME/gpu-service/main.py" "$HOME/ai-video/gpu-service/main.py" "./gpu-service/main.py"; do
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
