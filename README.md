# Jan-Victus

A specialized Linux `x86_64` fork of [Jan](https://github.com/janhq/jan) (`v0.8.8+`) engineered for the **HP Victus 15-fa1xxx** laptop series. It strips out unused platforms and backends, tunes compiler and inference defaults for Raptor Lake + Ada Lovelace (`sm_89`), protects battery life via Optimus iGPU isolation and D3cold GPU sleep hygiene, and upgrades the Model Hub with live Hugging Face browsing and keyword search.

> **Disclaimer:** Unofficial community fork based on [Jan](https://github.com/janhq/jan) (Copyright Menlo Research, Apache 2.0). Not affiliated with or endorsed by Menlo Research, HP, or NVIDIA. Windows, macOS, iOS, Android, Apple MLX, Vulkan/HIP fallbacks, telemetry, and auto-updater code have been removed.

---

## Target Laptop Specifications

| Component | Target Specification |
| :--- | :--- |
| **Laptop Series** | **HP Victus 15-fa1xxx** (15.6" Gaming Laptop, Intel 13th Gen + NVIDIA RTX 40-Series) |
| **CPU** | Intel 13th Gen Core Raptor Lake-H hybrid (P-cores + E-cores) — compiled with `-march=raptorlake -mtune=raptorlake` and `-C target-cpu=raptorlake` |
| **Discrete GPU (Inference)** | NVIDIA GeForce RTX 4050 / 4060 / 4070 Laptop GPU (Ada Lovelace, compute capability `sm_89`, 6–8 GB VRAM) — pure CUDA SASS (`89-real`) |
| **Integrated GPU (UI)** | Intel Iris Xe Graphics — runs the WebKitGTK desktop UI so 100% of RTX VRAM stays available for LLMs |
| **Memory** | 16 GB+ system RAM |
| **OS / Architecture** | Linux `x86_64` (NVIDIA proprietary driver + CUDA Toolkit, GTK 3, WebKitGTK 4.1) |

Other Linux `x86_64` laptops with Intel 13th Gen+ CPUs and NVIDIA Ada Lovelace (`sm_89`) GPUs may also work, though defaults, thread heuristics, and hardware probes are tuned specifically for the HP Victus 15-fa1xxx series.

---

## Key Optimizations & Improvements

### Pure CUDA `sm_89` + Raptor Lake Engine
- Single portable Raptor Lake CPU module (`GGML_CPU_ALL_VARIANTS=OFF`, `-march=raptorlake`, OpenMP) and pure Ada Lovelace CUDA SASS (`CMAKE_CUDA_ARCHITECTURES=89-real`).
- Enables Flash Attention across all quants (`GGML_CUDA_FA_ALL_QUANTS=ON`), CUDA Graphs (`GGML_CUDA_GRAPHS=ON`), and `llamafile` kernels while dropping unused Vulkan, HIP, Metal, and multi-arch cubins.
- Strips Optimus render-offload environment variables inside the worker process (`CUDA_VISIBLE_DEVICES=0` by default) so inference always targets the RTX 40xx cleanly.

### Power & Thermal Hygiene (Optimus + D3cold)
- Desktop launcher keeps `Jan-Desktop` / WebKitGTK on the Intel Iris Xe iGPU (`DRI_PRIME=0`, `__NV_PRIME_RENDER_OFFLOAD=0`, `__GLX_VENDOR_LIBRARY_NAME=mesa`).
- Hardware monitor checks `/sys/bus/pci/devices/<bdf>/power/runtime_status` **before** calling NVML, preventing periodic polling from waking a sleeping RTX 40xx GPU (`D3cold Sleep (0W)`).
- Displays Raptor Lake P-core / E-core counts, an advisory AC/Battery badge, and live GPU temperature (°C) and power draw (W) when active.

### Tuned 6–8 GB VRAM Defaults & Idle Auto-Unload
- Ships Victus-tuned `llama.cpp` defaults: `fit=on`, `fit_target=768 MiB`, Flash Attention `on`, `q8_0` K/V cache quantization, `device=CUDA0`, `split_mode=none`, `cache_ram=2048 MiB`, and automatic P-core thread selection.
- Adds race-free idle VRAM auto-unload (10 minutes default) using a streaming release guard and a 15-second sweep loop that saves KV slots and emits SSE `"unloaded"` events back to the UI.

### Live Hugging Face Model Hub
- Browses live **Trending** (default), **Newest**, and **Most downloaded** GGUF models directly from the Hugging Face API instead of relying solely on upstream Jan's static catalog.
- Supports plain-keyword Hugging Face search (e.g., `qwen`, `llama`, `gemma`) alongside exact `author/repo` or URL lookups.
- Fixes upstream `createdAt` vs. `created_at` date sorting, preserves both `text-generation` and `image-text-to-text` LLM repos, skips bloated Jinja chat-template metadata on list queries, lazily hydrates exact file sizes when expanding a card, filters multi-part split GGUF shards (`-00001-of-0000N.gguf`) that Jan's single-file importer cannot assemble, and fixes duplicate-developer Hugging Face links.

### Frontend & Backend Diet
- Removed Windows, macOS, iOS, Android, Flatpak, Apple MLX, PostHog telemetry, auto-updater background timers, and unused dependencies.
- Lazy-loads heavy UI libraries (`shiki`, `katex`, `mermaid`, `emoji-picker-react`) into separate chunks.
- Lowered Rust log verbosity (`Info`/`Warn`) and dropped high-overhead `TargetKind::Webview` IPC log broadcasts.

### Upstream Jan `v0.8.8+` Features Included
- **Desktop notifications** when runs finish, fail, or require tool approval.
- **Close-to-tray** option on Linux desktop.
- **Unified Chat + Cowork on threads** (attach folders to chats and continue chats as Cowork tasks in place).
- **Rust-owned tool-call consent store** enforcing MCP and agent approvals on the backend.
- **Per-model `llama.cpp` Load Mode** replacing separate `mmap`/`mlock` checkboxes.
- **Runtime-installable npm extensions**, **keyless You.com web search / Markdown `web_fetch`**, and updated agent memory, compaction, worktrees, and TUI subagent steering.
- **Backend diagnostics** (`--diagnose*`) and updated `llama.cpp` `1.0.0` (`b12359`) plugin baseline.

### Preserved Core Features
- All 8 core Jan subsystems: **Local OpenAI-compatible API Server** (`localhost:1337`), **RAG & Vector DB**, **MCP Servers**, **Cowork / Agent Mode & Tools**, **Web Search**, **Model Hub & Downloader**, **Assistants & Projects**, and **System Monitor**.
- All **18 UI locales** and Linux `x86_64` companion binaries (`bun`, `uv`, `sqlite-vec.so`).

---

## Prerequisites

Required build tools and libraries:
- Linux `x86_64`
- Rust (`rustc`, `cargo`)
- C/C++ toolchain & build tools (`gcc`, `g++`, `cmake`, `make`, `git`, `curl`, `pkg-config`)
- GTK 3 & WebKitGTK 4.1 development libraries
- NVIDIA CUDA Toolkit (`nvcc` targeting `sm_89`)
- Node.js (`>= 20`) and Yarn (the installer bootstraps Yarn `4.5.3` automatically if the system `yarn` is older)

Example package install on Arch Linux (use equivalent packages on Debian/Ubuntu/Fedora):

```bash
sudo pacman -S --needed webkit2gtk-4.1 gtk3 librsvg openssl libayatana-appindicator \
  cuda rust cmake gcc make git curl pkg-config nodejs yarn
```

---

## Installation & Usage

`install-victus.sh` performs a native user-space installation (no `sudo`, zero AppImage FUSE overhead).

### Interactive Menu

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>
./install-victus.sh
```

### CLI Options

| Flag | Description |
| :--- | :--- |
| `--mode=local` | **Mode 1:** Local-only Desktop GUI (`llama.cpp` only; cloud AI SDKs stubbed out, no `jan-cli`). |
| `--mode=full` | **Mode 3:** Full Desktop GUI + Remote Cloud Providers + headless `jan` CLI/TUI. |
| `--update-app` | Rebuilds only `web-app` and `Jan-Desktop` and replaces the installed binary while preserving `~/.local/lib/jan-victus/resources/bin/`. |
| `--update-engine` | Rebuilds only `jan-llama-worker` (`sm_89` CUDA + Raptor Lake) and stages it directly into `~/.local/lib/jan-victus/resources/bin/`. |
| `--build-dir=<path>` | Places temporary CMake, Cargo `target/`, Yarn cache, and `TMPDIR` files under `<path>` (recommended to keep heavy build writes off your primary SSD). |
| `--cuda-dir=<path>` | Uses an existing CUDA Toolkit at `<path>`, or relocates the Arch `cuda` package there (symlinking `/opt/cuda -> <path>`) when installing via `pacman`. |
| `--skip-build` | Skips compilation and installs already-built artifacts. |
| `--uninstall` | Removes binaries and desktop integration with interactive user-data options (keep all data, selective cleanup, or full purge). |

### Common Commands

```bash
# Full install (Desktop + Cloud Providers + jan CLI) with build cache on another drive
./install-victus.sh --mode=full --build-dir=/path/to/external-build-dir

# Local-only minimal install
./install-victus.sh --mode=local --build-dir=/path/to/external-build-dir

# Rebuild only the frontend + desktop app after UI/hub changes
./install-victus.sh --update-app --build-dir=/path/to/external-build-dir

# Rebuild only the CUDA engine against a custom llama.cpp checkout (e.g., newer architectures)
JAN_LLAMA_CPP_DIR=/path/to/llama.cpp ./install-victus.sh --update-engine --build-dir=/path/to/external-build-dir

# Uninstall (interactive: keep all data by default)
./install-victus.sh --uninstall
```

### Installed Layout

| Path | Purpose |
| :--- | :--- |
| `~/.local/bin/jan-victus` | Optimus / WebKitGTK launcher script (keeps UI on Intel iGPU) |
| `~/.local/bin/jan` | Headless CLI / TUI binary (Mode 3 `--mode=full` only) |
| `~/.local/lib/jan-victus/` | `Jan-Desktop`, `resources/bin/` (`jan-llama-worker`, `libggml-*`, CUDA runtime libs, `bun`, `uv`, `sqlite-vec.so`) |
| `~/.local/share/applications/jan-victus.desktop` | Application menu entry |
| `~/.local/share/icons/hicolor/128x128/apps/jan-victus.png` | Desktop icon |
| `~/.local/share/Jan/` | Standard user data directory (models, threads, assistants, settings) |

> If `jan-victus` is not found in your shell, add `~/.local/bin` to your `PATH`.

---

## Tips

- **Reduce SSD writes:** If you want to minimize SSD wear on long-term use, disable **Persist Thread Cache** in Jan's `llama.cpp` settings. This keeps the in-RAM prompt cache (`cache_ram = 2048 MiB`) active while avoiding large KV-cache snapshot writes to disk during thread switches and idle unloads.
- **External build directory:** Pass `--build-dir=/path/to/external-build-dir` to keep Cargo, CMake, Yarn, and temporary compiler files off your primary SSD.
- **Multi-part (split) GGUF models:** Repos whose main quants are split into shards (e.g., `*-00001-of-00002.gguf`) show a **View on HuggingFace** link because Jan's importer currently downloads single-file GGUFs.

---

## Privacy & Security

- Telemetry (`posthog-js`) and background auto-updater checks are removed.
- No API keys, tokens, or personal credentials are committed to this repository. Any Hugging Face tokens or cloud provider API keys you enter at runtime are stored only in your local user data directory (`~/.local/share/Jan`) or OS keyring.

---

## License

Licensed under the **Apache License 2.0** — see [LICENSE](LICENSE).

## Acknowledgements

- [Jan](https://github.com/janhq/jan) — upstream open-source desktop AI assistant
- [llama.cpp](https://github.com/ggml-org/llama.cpp) — C/C++ LLM inference engine
- [Tauri](https://tauri.app/) — lightweight native desktop framework
