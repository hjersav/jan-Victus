#!/usr/bin/env bash
# Stages jan-llama-worker and the ggml/CUDA runtime libraries into
# src-tauri/resources/bin (Linux x86_64, HP Victus 15-fa1xxx, sm_89 CUDA).
set -euo pipefail

PROFILE="${1:-${JAN_ENGINE_PROFILE:-release}}"
PLUGIN_DIR="src-tauri/plugins/tauri-plugin-llamacpp"
TARGET_DIR="${CARGO_TARGET_DIR:-$PLUGIN_DIR/target}/$PROFILE"
DEST="${JAN_ENGINE_STAGE_DIR:-src-tauri/resources/bin}"

WORKER="$TARGET_DIR/jan-llama-worker"
if [ ! -f "$WORKER" ]; then
  echo "stage-engine: $WORKER not found; run the cargo build first" >&2
  exit 1
fi

mkdir -p "$DEST"

find "$DEST" -maxdepth 1 \( -name 'libggml*' \
  -o -name 'libcudart.so*' -o -name 'libcublas*.so*' \) -exec rm -f {} +

install -m755 "$WORKER" "$DEST/jan-llama-worker"
echo "stage-engine: staged jan-llama-worker"

newest() {
  find "$TARGET_DIR/build" -maxdepth 4 "$@" -print0 2>/dev/null \
    | xargs -0 -r ls -dt 2>/dev/null | head -1 || true
}

PREFIX="${JAN_LLAMA_PREBUILT_DIR:-$(newest -type d -name ggml-prefix)}"
if [ -z "$PREFIX" ]; then
  MARKER="$(newest -type f -name engine-build-root.txt)"
  if [ -n "$MARKER" ]; then
    ROOT="$(tr -d '\r\n' < "$MARKER")"
    if [ -d "$ROOT/ggml-prefix" ]; then
      PREFIX="$ROOT/ggml-prefix"
    fi
  fi
fi
if [ -z "$PREFIX" ]; then
  echo "stage-engine: no ggml-prefix found under $TARGET_DIR/build" >&2
  echo "stage-engine: was the worker built with --features engine-cuda?" >&2
  exit 1
fi

stage_lib() {
  local name
  name="$(basename "$1")"
  cp -Pf "$1" "$DEST/$name"
  [ -L "$1" ] || chmod 644 "$DEST/$name"
}

staged=0
modules=0
cuda_module=""
for src in "$PREFIX"/bin/*.so* "$PREFIX"/lib/libggml*.so*; do
  [ -e "$src" ] || [ -L "$src" ] || continue
  stage_lib "$src"
  staged=$((staged + 1))
  case "$(basename "$src")" in
    libggml.*|libggml-base.*) ;;
    libggml-cuda.*) modules=$((modules + 1)); cuda_module="$DEST/$(basename "$src")" ;;
    *) modules=$((modules + 1)) ;;
  esac
done

if [ "$staged" -eq 0 ] || [ "$modules" -eq 0 ]; then
  echo "stage-engine: expected ggml libraries and backend modules in $PREFIX (staged=$staged, modules=$modules)" >&2
  exit 1
fi

echo "stage-engine: staged $staged ggml libraries ($modules backend modules) into $DEST"

[ -n "$cuda_module" ] || exit 0

# Verify Ada Lovelace (sm_89) SASS is present when building the default Victus arch.
cuda_archs="${JAN_ENGINE_CUDA_ARCHS:-89-real}"
if [[ "$cuda_archs" == *"89"* ]]; then
  objdump_cuda="$(command -v cuobjdump 2>/dev/null || true)"
  if [ -z "$objdump_cuda" ]; then
    nvcc_dir="$(dirname "$(command -v nvcc 2>/dev/null || echo /nonexistent/nvcc)")"
    for d in "$nvcc_dir" "/opt/cuda/bin" "/usr/local/cuda/bin"; do
      [ -x "$d/cuobjdump" ] && { objdump_cuda="$d/cuobjdump"; break; }
    done
  fi
  if [ -n "$objdump_cuda" ]; then
    elfs="$("$objdump_cuda" --list-elf "$cuda_module" 2>&1)" || {
      echo "stage-engine: cuobjdump could not list $(basename "$cuda_module"):" >&2
      echo "$elfs" >&2
      exit 1
    }
    grep -q 'sm_89' <<<"$elfs" || {
      echo "stage-engine: $(basename "$cuda_module") has no sm_89 SASS!" >&2
      exit 1
    }
    echo "stage-engine: verified $(basename "$cuda_module") carries sm_89 SASS"
  else
    echo "stage-engine: cuobjdump not found; skipping sm_89 SASS check"
  fi
fi

import_re='libcu(dart|blas|blasLt)\.so\.[0-9]+'
imports_of() { tr -d '\0' < "$1" | grep -aoE "$import_re" | sort -u; }

needed="$(imports_of "$cuda_module")"
[ -n "$needed" ] || {
  echo "stage-engine: $(basename "$cuda_module") imports no CUDA runtime library" >&2
  exit 1
}

first="$(echo "$needed" | head -1)"
nvcc="$(command -v nvcc 2>/dev/null || true)"
roots=("${CUDA_PATH:-}" "${CUDA_HOME:-}" "/opt/cuda" "/usr/local/cuda")
[ -n "$nvcc" ] && roots+=("$(dirname "$nvcc")/..")
LIBDIR=""
for root in "${roots[@]}"; do
  [ -n "$root" ] && [ -d "$root" ] || continue
  hit="$(find -L "$root" -maxdepth 4 -iname "$first" -print -quit 2>/dev/null)"
  if [ -n "$hit" ]; then LIBDIR="$(dirname "$hit")"; break; fi
done
[ -n "$LIBDIR" ] || {
  echo "stage-engine: $(basename "$cuda_module") needs $first, not found in any CUDA toolkit" >&2
  exit 1
}

runtime=0
staged_names=""
queue="$needed"
while [ -n "$queue" ]; do
  next=""
  for name in $queue; do
    case " $staged_names " in *" $name "*) continue ;; esac
    matched=0
    for src in "$LIBDIR/$name"*; do
      [ -e "$src" ] || [ -L "$src" ] || continue
      stage_lib "$src"
      matched=$((matched + 1))
    done
    if [ "$matched" -eq 0 ]; then
      echo "stage-engine: $name is imported but missing from $LIBDIR" >&2
      exit 1
    fi
    runtime=$((runtime + matched))
    staged_names="$staged_names $name"
    next="$next $(imports_of "$DEST/$name")"
  done
  queue="$next"
done

echo "stage-engine: staged $runtime CUDA runtime libraries from $LIBDIR"
