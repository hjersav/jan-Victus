#!/usr/bin/env bash
# Dual-mode native Linux x86_64 builder, installer, and uninstaller for
# Jan-Victus (HP Victus 15-fa1xxx: Intel 13th Gen Raptor Lake + NVIDIA Ada sm_89).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_LIB="$HOME/.local/lib/jan-victus"
INSTALL_BIN="$HOME/.local/bin"
LAUNCHER="$INSTALL_BIN/jan-victus"
CLI_BIN="$INSTALL_BIN/jan"
DESKTOP_FILE="$HOME/.local/share/applications/jan-victus.desktop"
ICON_FILE="$HOME/.local/share/icons/hicolor/128x128/apps/jan-victus.png"
MANIFEST="$INSTALL_LIB/.install-manifest"
DATA_DIR="$HOME/.local/share/Jan"
WEBVIEW_DIR="$HOME/.local/share/jan.ai.app"

MODE=""
SKIP_BUILD=0
BUILD_DIR=""
CUDA_DIR=""

usage() {
  cat <<'EOF'
Usage: ./install-victus.sh [OPTIONS]

Options:
  --mode=local       Install Mode 1: Local-only Desktop GUI (llama.cpp only, no cloud SDKs, no CLI)
  --mode=full        Install Mode 3: Full Desktop GUI + Remote Cloud Providers + jan-cli
  --update-engine    Rebuild only jan-llama-worker and stage it directly into the installed app dir
  --update-app       Rebuild only web-app + Jan-Desktop and replace the installed binary (keeps engine intact)
  --build-dir=<path> Put temporary CMake, Cargo target, Yarn cache, and TMPDIR files under <path> (e.g. HDD)
  --cuda-dir=<path>  Use/install the CUDA Toolkit at <path> instead of keeping it on /opt/cuda (e.g. HDD)
  --uninstall        Uninstall Jan-Victus (with interactive user-data preservation choices)
  --skip-build       Skip compiling and install already-built artifacts
  -h, --help         Show this help message

Run with no flags for the interactive menu.
EOF
}

for arg in "$@"; do
  case "$arg" in
    --mode=local) MODE="local" ;;
    --mode=full) MODE="full" ;;
    --update-engine) MODE="update-engine" ;;
    --update-app) MODE="update-app" ;;
    --build-dir=*) BUILD_DIR="${arg#--build-dir=}" ;;
    --cuda-dir=*) CUDA_DIR="${arg#--cuda-dir=}" ;;
    --uninstall) MODE="uninstall" ;;
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage; exit 1 ;;
  esac
done

apply_build_dir() {
  [ -n "$BUILD_DIR" ] || return 0
  mkdir -p "$BUILD_DIR/cmake" "$BUILD_DIR/cargo-target" "$BUILD_DIR/tmp" \
    "$BUILD_DIR/yarn-global" "$BUILD_DIR/yarn-cache"
  export JAN_ENGINE_BUILD_DIR="$BUILD_DIR/cmake"
  export CARGO_TARGET_DIR="$BUILD_DIR/cargo-target"
  export TMPDIR="$BUILD_DIR/tmp"
  export YARN_GLOBAL_FOLDER="$BUILD_DIR/yarn-global"
  export YARN_CACHE_FOLDER="$BUILD_DIR/yarn-cache"
  echo "Using external build dir: $BUILD_DIR"
}

ensure_cuda_path() {
  if [ -n "$CUDA_DIR" ] && [ -x "$CUDA_DIR/bin/nvcc" ]; then
    export PATH="$CUDA_DIR/bin:$PATH"
    export CUDA_HOME="$CUDA_DIR"
    export CUDA_PATH="$CUDA_DIR"
    export CUDAToolkit_ROOT="$CUDA_DIR"
    return 0
  fi

  if ! command -v nvcc >/dev/null 2>&1; then
    for cand in /opt/cuda/bin /usr/local/cuda/bin; do
      if [ -x "$cand/nvcc" ]; then
        export PATH="$cand:$PATH"
        export CUDA_HOME="${CUDA_HOME:-$(dirname "$cand")}"
        export CUDA_PATH="${CUDA_PATH:-$CUDA_HOME}"
        break
      fi
    done
  fi
}

relocate_cuda_to_dir() {
  local target="$1"
  [ -n "$target" ] || return 0
  if [[ "$target" != /* ]]; then
    echo "Error: --cuda-dir must be an absolute path (got '$target')." >&2
    exit 1
  fi
  if [ ! -d /opt/cuda ] || [ -L /opt/cuda ]; then
    return 0
  fi

  echo "==> Moving /opt/cuda to $target (and symlinking /opt/cuda -> $target)..."
  sudo mkdir -p "$(dirname "$target")"
  sudo rm -rf "$target"
  sudo cp -a /opt/cuda "$target"
  if [ ! -x "$target/bin/nvcc" ]; then
    echo "Error: verification failed ($target/bin/nvcc missing); leaving /opt/cuda intact." >&2
    exit 1
  fi
  sudo rm -rf /opt/cuda
  sudo ln -s "$target" /opt/cuda
  CUDA_DIR="$target"
  ensure_cuda_path
}

ensure_yarn4() {
  local yarn_ver major
  yarn_ver="$(yarn --version 2>/dev/null || echo 0)"
  major="${yarn_ver%%.*}"
  if [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 4 ]; then
    echo "Using Yarn $yarn_ver"
    return
  fi

  echo "==> Bootstrapping Yarn 4.5.3 (system yarn is $yarn_ver; workspace requires Yarn 4)..."
  local cache_dir="$HOME/.cache/jan-victus"
  local yarn_cjs="$cache_dir/yarn-4.5.3.cjs"
  local shim_dir="$cache_dir/bin"
  local shim="$shim_dir/yarn"
  mkdir -p "$shim_dir"
  if [ ! -s "$yarn_cjs" ]; then
    curl -fsSL "https://repo.yarnpkg.com/4.5.3/packages/yarnpkg-cli/bin/yarn.js" -o "$yarn_cjs"
  fi
  cat > "$shim" <<EOF
#!/usr/bin/env bash
exec node "$yarn_cjs" "\$@"
EOF
  chmod 755 "$shim"
  export PATH="$shim_dir:$PATH"
  echo "Using bootstrapped Yarn $(yarn --version)"
}

preflight_check() {
  if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
    echo "Error: Jan-Victus is specialized strictly for Linux x86_64." >&2
    exit 1
  fi

  local product="unknown"
  [ -r /sys/devices/virtual/dmi/id/product_name ] && product="$(cat /sys/devices/virtual/dmi/id/product_name)"
  echo "Detected system: $product"
  if [[ "$product" != *"Victus"* ]]; then
    echo "Warning: This build targets HP Victus 15-fa1xxx (Intel 13th Gen Raptor Lake + RTX 40xx sm_89)."
    if [ -t 0 ]; then
      read -r -p "Continue anyway? [y/N]: " ans
      [[ "$ans" =~ ^[Yy]$ ]] || exit 1
    fi
  fi

  local missing=()
  for tool in rustc cargo cmake gcc g++ make git curl pkg-config node yarn; do
    command -v "$tool" >/dev/null 2>&1 || missing+=("$tool")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "Error: Missing required build tools: ${missing[*]}" >&2
    exit 1
  fi

  if ! pkg-config --exists webkit2gtk-4.1 gtk+-3.0; then
    echo "Error: Missing Linux GUI dev libraries (webkit2gtk-4.1 / gtk3)." >&2
    echo "On Arch Linux: sudo pacman -S --needed webkit2gtk-4.1 gtk3 librsvg openssl libayatana-appindicator" >&2
    exit 1
  fi

  ensure_cuda_path
  if ! command -v nvcc >/dev/null 2>&1; then
    echo "Warning: nvcc (NVIDIA CUDA Toolkit) was not found."
    echo "Building the pure Ada Lovelace (sm_89) CUDA engine requires nvcc."
    if [ -t 0 ] && command -v pacman >/dev/null 2>&1; then
      read -r -p "Install Arch 'cuda' package now via sudo pacman -S --needed cuda? [y/N]: " ans
      if [[ "$ans" =~ ^[Yy]$ ]]; then
        if [ -z "$CUDA_DIR" ]; then
          read -r -p "Custom CUDA install path (e.g. /mnt/hdd/cuda) [leave blank for /opt/cuda]: " custom_cuda_dir
          [ -n "$custom_cuda_dir" ] && CUDA_DIR="$custom_cuda_dir"
        fi
        sudo pacman -S --needed cuda
        if [ -n "$CUDA_DIR" ] && [ "$CUDA_DIR" != "/opt/cuda" ]; then
          relocate_cuda_to_dir "$CUDA_DIR"
        fi
        ensure_cuda_path
      fi
    fi
    if ! command -v nvcc >/dev/null 2>&1; then
      echo "Please install the CUDA toolkit (e.g. 'sudo pacman -S cuda') and re-run ./install-victus.sh." >&2
      exit 1
    fi
  fi
  echo "Using nvcc: $(command -v nvcc)"
}

build_all() {
  local mode="$1"
  cd "$REPO_ROOT"

  ensure_yarn4

  if [ ! -d node_modules ]; then
    echo "==> Installing JS workspace dependencies..."
    yarn install
  fi

  if [ ! -f src-tauri/plugins/tauri-plugin-llamacpp/vendor/llama.cpp/CMakeLists.txt ]; then
    echo "==> Fetching pinned llama.cpp source..."
    make engine-source
  fi

  echo "==> Building pure CUDA sm_89 + Raptor Lake jan-llama-worker..."
  export JAN_ENGINE_CUDA_ARCHS="89-real"
  export JAN_ENGINE_VULKAN_FALLBACK="0"
  (
    cd src-tauri/plugins/tauri-plugin-llamacpp
    RUSTFLAGS="-C target-cpu=raptorlake" cargo build --release --features engine-cuda --bin jan-llama-worker
  )
  bash src-tauri/build-utils/stage-engine.sh release

  echo "==> Downloading Linux x86_64 companion binaries (bun, uv, sqlite-vec)..."
  yarn download:bin

  echo "==> Building Tauri plugin APIs, core, and extensions..."
  yarn build:icon
  yarn copy:assets:tauri
  yarn build:tauri:plugin:api
  yarn build:core
  yarn build:extensions

  if [ "$mode" = "local" ]; then
    echo "==> Building frontend (Mode 1: Local-only)..."
    yarn build:web:local
    echo "==> Building Jan-Desktop (Mode 1: Local-only, Raptor Lake optimized)..."
    (
      cd src-tauri
      cargo build --release --bin Jan-Desktop
    )
  else
    echo "==> Building frontend (Mode 3: Full Desktop + Cloud Providers)..."
    yarn build:web:full
    echo "==> Building Jan-Desktop (Mode 3: Full Desktop + Remote Providers)..."
    (
      cd src-tauri
      cargo build --release --features desktop-full --bin Jan-Desktop
    )
    echo "==> Building headless jan CLI/TUI..."
    (
      cd src-tauri/jan-cli
      cargo build --release --no-default-features --features cli --bin jan
    )
  fi
}

install_native() {
  local mode="$1"
  local target_dir="${CARGO_TARGET_DIR:-$REPO_ROOT/src-tauri/target}"
  local desktop_bin="$target_dir/release/Jan-Desktop"
  local cli_src="$target_dir/release/jan"
  local res_src="$REPO_ROOT/src-tauri/resources"

  if [ ! -x "$desktop_bin" ]; then
    echo "Error: $desktop_bin not found. Run without --skip-build first." >&2
    exit 1
  fi

  echo "==> Installing Jan-Victus natively (no sudo, zero AppImage FUSE overhead)..."
  rm -rf "$INSTALL_LIB/resources"
  mkdir -p "$INSTALL_LIB/resources/bin" "$INSTALL_BIN" \
    "$(dirname "$DESKTOP_FILE")" "$(dirname "$ICON_FILE")"

  install -m755 "$desktop_bin" "$INSTALL_LIB/Jan-Desktop"
  [ -f "$res_src/LICENSE" ] && install -m644 "$res_src/LICENSE" "$INSTALL_LIB/resources/LICENSE"

  if [ -d "$res_src/bin" ]; then
    cp -a "$res_src/bin/." "$INSTALL_LIB/resources/bin/"
    chmod +x "$INSTALL_LIB/resources/bin/jan-llama-worker" \
      "$INSTALL_LIB/resources/bin/bun" \
      "$INSTALL_LIB/resources/bin/uv" 2>/dev/null || true
    # core/mcp/helpers.rs looks for bun and uv beside the Jan-Desktop executable.
    [ -x "$INSTALL_LIB/resources/bin/bun" ] && ln -sfn "resources/bin/bun" "$INSTALL_LIB/bun"
    [ -x "$INSTALL_LIB/resources/bin/uv" ] && ln -sfn "resources/bin/uv" "$INSTALL_LIB/uv"
  fi

  # Optimus & WebKitGTK launcher: keep UI on Intel Iris Xe iGPU so 100% of
  # RTX 40xx VRAM stays free for CUDA inference.
  cat > "$LAUNCHER" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
export DRI_PRIME=0
export __NV_PRIME_RENDER_OFFLOAD=0
export __GLX_VENDOR_LIBRARY_NAME=mesa
export WEBKIT_DISABLE_DMABUF_RENDERER="${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"
export JAN_LLAMA_WORKER_BIN="$HOME/.local/lib/jan-victus/resources/bin/jan-llama-worker"
exec "$HOME/.local/lib/jan-victus/Jan-Desktop" "$@"
WRAPPER
  chmod 755 "$LAUNCHER"

  local cli_installed=0
  if [ "$mode" = "full" ] && [ -x "$cli_src" ]; then
    install -m755 "$cli_src" "$CLI_BIN"
    cli_installed=1
  elif [ "$mode" = "local" ] && [ -f "$MANIFEST" ] && grep -q '^CLI_INSTALLED=1$' "$MANIFEST"; then
    rm -f "$CLI_BIN"
  fi

  if [ -f "$REPO_ROOT/src-tauri/icons/128x128.png" ]; then
    install -m644 "$REPO_ROOT/src-tauri/icons/128x128.png" "$ICON_FILE"
  elif [ -f "$REPO_ROOT/src-tauri/icons/icon.png" ]; then
    install -m644 "$REPO_ROOT/src-tauri/icons/icon.png" "$ICON_FILE"
  fi

  cat > "$DESKTOP_FILE" <<DESKTOP
[Desktop Entry]
Name=Jan (Victus)
Comment=Local AI Assistant specialized for HP Victus 15-fa1xxx (Raptor Lake + RTX 40xx sm_89)
Exec=$LAUNCHER %u
Icon=jan-victus
Terminal=false
Type=Application
Categories=Utility;Development;
MimeType=x-scheme-handler/jan;
DESKTOP

  command -v update-desktop-database >/dev/null 2>&1 && \
    update-desktop-database "$(dirname "$DESKTOP_FILE")" >/dev/null 2>&1 || true

  cat > "$MANIFEST" <<META
MODE=$mode
CLI_INSTALLED=$cli_installed
INSTALLED_AT=$(date -Iseconds)
META

  echo ""
  echo "Installation complete! (Mode: $mode)"
  echo "  Launcher : $LAUNCHER"
  echo "  App dir  : $INSTALL_LIB"
  [ "$cli_installed" -eq 1 ] && echo "  CLI      : $CLI_BIN"
  echo "  Desktop  : $DESKTOP_FILE"
  echo "  Data dir : $DATA_DIR"
  case ":$PATH:" in
    *":$INSTALL_BIN:"*) ;;
    *) echo "  Note     : Add '$INSTALL_BIN' to your PATH to run 'jan-victus' from any shell." ;;
  esac
}

uninstall_victus() {
  echo "==> Uninstalling Jan-Victus..."

  if pgrep -f "$INSTALL_LIB/Jan-Desktop|$INSTALL_LIB/resources/bin/jan-llama-worker" >/dev/null 2>&1; then
    read -r -p "Jan-Victus appears to be running. Stop running processes now? [Y/n]: " stop_ans
    if [[ ! "$stop_ans" =~ ^[Nn]$ ]]; then
      pkill -f "$INSTALL_LIB/Jan-Desktop" 2>/dev/null || true
      pkill -f "$INSTALL_LIB/resources/bin/jan-llama-worker" 2>/dev/null || true
      sleep 1
    fi
  fi

  local remove_cli=0
  if [ -f "$MANIFEST" ] && grep -q '^CLI_INSTALLED=1$' "$MANIFEST"; then
    remove_cli=1
  fi

  rm -rf "$INSTALL_LIB"
  rm -f "$LAUNCHER" "$DESKTOP_FILE" "$ICON_FILE"
  [ "$remove_cli" -eq 1 ] && rm -f "$CLI_BIN"

  command -v update-desktop-database >/dev/null 2>&1 && \
    update-desktop-database "$(dirname "$DESKTOP_FILE")" >/dev/null 2>&1 || true

  echo "Removed Jan-Victus binaries and desktop integration."
  echo ""
  echo "What would you like to do with user data in $DATA_DIR?"
  echo "  1) Keep ALL user data (models, conversations, assistants, preferences) [default]"
  echo "  2) Selective cleanup (choose each category individually)"
  echo "  3) Full purge (DELETE everything including models and chats)"
  read -r -p "Select option [1-3]: " data_choice
  data_choice="${data_choice:-1}"

  case "$data_choice" in
    1)
      echo "Kept all user data in $DATA_DIR."
      ;;
    2)
      local ans
      if [ -d "$DATA_DIR/data/models" ]; then
        read -r -p "  Remove downloaded GGUF models ($DATA_DIR/data/models)? [y/N]: " ans
        [[ "$ans" =~ ^[Yy]$ ]] && rm -rf "$DATA_DIR/data/models"
      fi
      if [ -d "$DATA_DIR/data/threads" ] || [ -d "$DATA_DIR/data/assistants" ]; then
        read -r -p "  Remove conversations & assistants (threads/, assistants/)? [y/N]: " ans
        [[ "$ans" =~ ^[Yy]$ ]] && rm -rf "$DATA_DIR/data/threads" "$DATA_DIR/data/assistants"
      fi
      read -r -p "  Remove preferences & MCP configs (settings.json, mcp_config.json, llamacpp/settings.json)? [y/N]: " ans
      if [[ "$ans" =~ ^[Yy]$ ]]; then
        rm -f "$DATA_DIR/settings.json" "$DATA_DIR/data/settings.json" \
          "$DATA_DIR/data/mcp_config.json" "$DATA_DIR/data/llamacpp/settings.json"
      fi
      read -r -p "  Remove logs & webview cache (logs/, $WEBVIEW_DIR)? [y/N]: " ans
      if [[ "$ans" =~ ^[Yy]$ ]]; then
        rm -rf "$DATA_DIR/data/logs" "$WEBVIEW_DIR"
      fi
      echo "Selective cleanup finished."
      ;;
    3)
      read -r -p "Type DELETE to permanently remove $DATA_DIR and $WEBVIEW_DIR: " confirm
      if [ "$confirm" = "DELETE" ]; then
        rm -rf "$DATA_DIR" "$WEBVIEW_DIR"
        echo "Full purge completed."
      else
        echo "Aborted purge; user data kept."
      fi
      ;;
    *)
      echo "Unrecognized choice; kept all user data."
      ;;
  esac
}

if [ -z "$MODE" ]; then
  echo "=========================================="
  echo " Jan-Victus Installer (HP Victus 15-fa1xxx)"
  echo " Intel 13th Gen Raptor Lake + RTX 40xx sm_89"
  echo "=========================================="
  echo "  1) Install Mode 1 — Local-only Desktop GUI (llama.cpp only, minimal overhead)"
  echo "  2) Install Mode 3 — Full Desktop GUI + Remote Cloud Providers + jan-cli"
  echo "  3) Uninstall Jan-Victus"
  echo "  4) Exit"
  read -r -p "Choose an option [1-4]: " choice
  case "$choice" in
    1) MODE="local" ;;
    2) MODE="full" ;;
    3) MODE="uninstall" ;;
    4) exit 0 ;;
    *) echo "Invalid option." >&2; exit 1 ;;
  esac
fi

update_engine() {
  cd "$REPO_ROOT"
  apply_build_dir
  ensure_cuda_path
  if ! command -v nvcc >/dev/null 2>&1; then
    echo "Error: nvcc not found. Install the CUDA toolkit first." >&2
    exit 1
  fi
  echo "Using nvcc: $(command -v nvcc)"

  if [ -z "${JAN_LLAMA_CPP_DIR:-}" ] && [ ! -f src-tauri/plugins/tauri-plugin-llamacpp/vendor/llama.cpp/CMakeLists.txt ]; then
    echo "==> Fetching pinned llama.cpp source..."
    make engine-source
  fi

  echo "==> Building pure CUDA sm_89 + Raptor Lake jan-llama-worker..."
  export JAN_ENGINE_CUDA_ARCHS="89-real"
  export JAN_ENGINE_VULKAN_FALLBACK="0"
  (
    cd src-tauri/plugins/tauri-plugin-llamacpp
    RUSTFLAGS="-C target-cpu=raptorlake" cargo build --release --features engine-cuda --bin jan-llama-worker
  )

  local stage_dir="$INSTALL_LIB/resources/bin"
  echo "==> Staging updated engine directly into $stage_dir..."
  JAN_ENGINE_STAGE_DIR="$stage_dir" bash src-tauri/build-utils/stage-engine.sh release
  echo "Engine update complete. Restart Jan-Victus if it is currently running."
}

update_app() {
  cd "$REPO_ROOT"
  apply_build_dir
  ensure_yarn4

  local mode="full"
  if [ -f "$MANIFEST" ]; then
    local manifest_mode
    manifest_mode="$(grep '^MODE=' "$MANIFEST" | cut -d= -f2- || true)"
    [ -n "$manifest_mode" ] && mode="$manifest_mode"
  fi
  echo "Updating Jan-Victus app (mode: $mode; engine resources preserved)..."

  if [ ! -d node_modules ]; then
    echo "==> Installing JS workspace dependencies..."
    yarn install
  fi

  echo "==> Building Tauri plugin APIs, core, and extensions..."
  yarn build:tauri:plugin:api
  yarn build:core
  yarn build:extensions

  local target_dir="${CARGO_TARGET_DIR:-$REPO_ROOT/src-tauri/target}"
  TEMP_RES_LINK=""
  if [ ! -e "$REPO_ROOT/src-tauri/resources/bin" ] && [ -d "$INSTALL_LIB/resources/bin" ]; then
    ln -s "$INSTALL_LIB/resources/bin" "$REPO_ROOT/src-tauri/resources/bin"
    TEMP_RES_LINK="$REPO_ROOT/src-tauri/resources/bin"
    trap 'if [ -n "${TEMP_RES_LINK:-}" ] && [ -L "$TEMP_RES_LINK" ]; then rm -f "$TEMP_RES_LINK"; fi' EXIT RETURN
  fi

  if [ "$mode" = "local" ]; then
    echo "==> Building frontend (Mode 1: Local-only)..."
    yarn build:web:local
    echo "==> Building Jan-Desktop (Mode 1: Local-only, Raptor Lake optimized)..."
    (
      cd src-tauri
      RUSTFLAGS="-C target-cpu=raptorlake" cargo build --release --bin Jan-Desktop
    )
  else
    echo "==> Building frontend (Mode 3: Full Desktop + Cloud Providers)..."
    yarn build:web:full
    echo "==> Building Jan-Desktop (Mode 3: Full Desktop + Remote Providers)..."
    (
      cd src-tauri
      RUSTFLAGS="-C target-cpu=raptorlake" cargo build --release --features desktop-full --bin Jan-Desktop
    )
    echo "==> Building headless jan CLI/TUI..."
    (
      cd src-tauri/jan-cli
      RUSTFLAGS="-C target-cpu=raptorlake" cargo build --release --no-default-features --features cli --bin jan
    )
  fi

  local desktop_bin="$target_dir/release/Jan-Desktop"
  if [ ! -x "$desktop_bin" ]; then
    echo "Error: $desktop_bin not found after build." >&2
    exit 1
  fi

  mkdir -p "$INSTALL_LIB"
  install -m755 "$desktop_bin" "$INSTALL_LIB/Jan-Desktop"
  if [ "$mode" = "full" ] && [ -x "$target_dir/release/jan" ]; then
    install -m755 "$target_dir/release/jan" "$CLI_BIN"
  fi
  echo "App update complete! Replaced $INSTALL_LIB/Jan-Desktop (left $INSTALL_LIB/resources/bin untouched)."
}

if [ "$MODE" = "uninstall" ]; then
  uninstall_victus
  exit 0
fi

if [ "$MODE" = "update-engine" ]; then
  update_engine
  exit 0
fi

if [ "$MODE" = "update-app" ]; then
  update_app
  exit 0
fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  apply_build_dir
  preflight_check
  build_all "$MODE"
fi

install_native "$MODE"
