#!/usr/bin/env bash
# ==============================================================================
# LTX-2.5 bootstrap ORCHESTRATOR — paste this into the JarvisLabs startup
# script field. It is intentionally tiny (the full script exceeds the
# startup-script size limit).
#
# The real stages live ON THE INSTANCE at ~/ltx-scripts and are copied there
# once manually (~/ survives pause/resume, so this is a one-time step):
#
#   scp -r gpu-service/bootstrap/* root@<vm-ip>:/home/ltx-scripts/
#
# Override the location with LTX_SCRIPTS_DIR if needed.
# Legacy monolithic version kept for reference: gpu-service/bootstrap-legacy.sh
# ==============================================================================
set -uo pipefail

DIR="${LTX_SCRIPTS_DIR:-}"
if [ -z "$DIR" ]; then
  for cand in "$HOME/ltx-scripts" "/home/ltx-scripts"; do
    if [ -d "$cand" ]; then DIR="$cand"; break; fi
  done
  DIR="${DIR:-/home/ltx-scripts}"
fi

echo "=== LTX bootstrap orchestrator start $(date -u +%FT%TZ) ==="
echo "scripts dir: $DIR (HOME=$HOME USER=$(whoami))"

for s in 00-common 10-python 20-weights 30-service; do
  if [ ! -f "$DIR/$s.sh" ]; then
    echo "FATAL: $DIR/$s.sh not found."
    echo "  Fix: scp -r gpu-service/bootstrap/* root@<vm-ip>:$DIR/"
    exit 1
  fi
done

for s in 00-common 10-python 20-weights 30-service; do
  echo ""
  echo "########## stage: $s ##########"
  if ! bash "$DIR/$s.sh"; then
    echo "FATAL: stage $s failed — see $HOME/bootstrap.log"
    exit 1
  fi
done

echo "=== orchestration complete $(date -u +%FT%TZ) ==="
