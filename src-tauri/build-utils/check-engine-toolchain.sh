#!/usr/bin/env bash
# Verifies Linux x86_64 + NVIDIA CUDA toolchain for building the HP Victus
# (Raptor Lake + Ada Lovelace sm_89) jan-llama-worker.
set -uo pipefail

VARIANT="${1:-cuda}"
FEATURES="${2-engine-cuda}"

command -v cmake >/dev/null 2>&1 || {
  echo "error: building the engine needs cmake on PATH" >&2
  exit 1
}

if [[ "$FEATURES" == *"engine-cuda"* ]]; then
  if ! command -v nvcc >/dev/null 2>&1; then
    for cand in /opt/cuda/bin/nvcc /usr/local/cuda/bin/nvcc; do
      if [ -x "$cand" ]; then
        export PATH="$(dirname "$cand"):$PATH"
        break
      fi
    done
  fi
  command -v nvcc >/dev/null 2>&1 || {
    echo "error: JAN_ENGINE_VARIANT=$VARIANT needs nvcc (CUDA toolkit) on PATH" >&2
    exit 1
  }
  got=$(nvcc --version | sed -n 's/.*release \([0-9]*\)\..*/\1/p' | head -1)
  echo "engine toolchain: found CUDA $got ($(command -v nvcc))"
fi

if command -v ccache >/dev/null 2>&1; then
  max=$(ccache -s 2>/dev/null | awk -F': *' '/[Mm]ax cache size/ {print $2; exit}')
  echo "engine toolchain: ccache found${max:+ (max $max)}"
elif command -v sccache >/dev/null 2>&1; then
  echo "engine toolchain: sccache found"
else
  echo "warning: no ccache/sccache found; CUDA rebuilds will take longer." >&2
fi
