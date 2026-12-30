//! Permission generation, plus the native llama.cpp engine build specialized
//! for HP Victus 15-fa1xxx (Linux x86_64, Intel 13th Gen Raptor Lake CPU +
//! NVIDIA Ada Lovelace sm_89 CUDA GPU).

// The pinned llama.cpp. `make engine-source` reads TAG and COMMIT straight out
// of this file and shallow-clones that tag, verifying HEAD against COMMIT -- a
// git tag is mutable, so the commit is what actually pins the build. Vendored
// at vendor/llama.cpp and mirrored with engine::PINNED_* on the Rust side.
pub const LLAMA_CPP_TAG: &str = "b12359";
pub const LLAMA_CPP_BUILD_NUMBER: u32 = 12359;
pub const LLAMA_CPP_COMMIT: &str = "b1b770d90d94cad9e9ea5b993bdbc383a522fb28";
pub const LLAMA_CPP_VERSION: &str = "1.0.0";

const COMMANDS: &[&str] = &[
    // Cleanup command
    "cleanup_llama_processes",
    // Model lifecycle, served by the engine worker over loopback HTTP
    "load_llama_model",
    "unload_llama_model",
    "generate_api_key",
    "ensure_session_ready",
    "find_session_by_model",
    "get_loaded_models",
    // The in-process engine worker
    "start_engine",
    "stop_engine",
    "get_engine_info",
    "get_engine_version",
    "reload_engine_models",
    "engine_devices",
    "force_stop_engine",
    "engine_slots_idle",
    "begin_engine_restart",
    "end_engine_restart",
    "erase_thread_slot_state",
    // The ggml op diagnostic, orchestrated by the worker
    "start_diagnostics",
    "cancel_diagnostics",
    // GGUF commands
    "read_gguf_metadata",
    "find_gguf_tensors",
    "is_model_supported",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();

    println!("cargo:rustc-env=JAN_LLAMA_CPP_TAG={LLAMA_CPP_TAG}");
    println!("cargo:rustc-env=JAN_LLAMA_CPP_BUILD_NUMBER={LLAMA_CPP_BUILD_NUMBER}");
    println!("cargo:rustc-env=JAN_LLAMA_CPP_COMMIT={LLAMA_CPP_COMMIT}");
    println!("cargo:rustc-env=JAN_LLAMA_CPP_VERSION={LLAMA_CPP_VERSION}");

    if std::env::var_os("CARGO_FEATURE_ENGINE").is_some() {
        engine::build();
    }
}

mod engine {
    use std::path::{Path, PathBuf};
    use std::{env, fs, process::Command};

    use super::{LLAMA_CPP_BUILD_NUMBER, LLAMA_CPP_COMMIT, LLAMA_CPP_TAG};

    /// Static archives from stage 2, in one GNU ld --start-group/--end-group.
    const ARCHIVES: &[&str] = &[
        "jan_llama_shim",
        "server-context",
        "llama-common",
        "llama-common-base",
        "mtmd",
        "llama",
        "cpp-httplib",
        "vendor-hash",
    ];

    /// Where each archive lands under the stage 2 cmake build tree.
    const ARCHIVE_DIRS: &[&str] = &[
        "src",
        "common",
        "tools/server",
        "tools/mtmd",
        "vendor/cpp-httplib",
        "vendor/hash",
    ];

    /// ggml shared libraries from stage 1.
    const SHARED_LIBS: &[&str] = &["ggml", "ggml-base"];

    const CONFIG: &str = "Release";
    const BUILD_ROOT_MARKER: &str = "engine-build-root.txt";

    /// Target Intel 13th Gen Raptor Lake (AVX2 + AVX-VNNI + FMA + F16C, no AVX-512).
    const RAPTOR_LAKE_CFLAGS: &str = "-march=raptorlake -mtune=raptorlake";

    /// Pure NVIDIA Ada Lovelace (RTX 4050 / 4060 / 4070 Laptop GPU).
    const DEFAULT_CUDA_ARCHS: &str = "89-real";

    pub fn build() {
        println!("cargo:rerun-if-changed=shim/jan_llama_shim.cpp");
        println!("cargo:rerun-if-changed=shim/jan_llama_shim.h");
        println!("cargo:rerun-if-changed=shim/jan_llama_diag.cpp");
        println!("cargo:rerun-if-env-changed=JAN_LLAMA_PREBUILT_DIR");
        println!("cargo:rerun-if-env-changed=JAN_LLAMA_CPP_DIR");
        println!("cargo:rerun-if-env-changed=JAN_ENGINE_CUDA_ARCHS");
        for var in ["CUDACXX", "CUDA_PATH", "CUDA_HOME", "CUDAToolkit_ROOT"] {
            println!("cargo:rerun-if-env-changed={var}");
        }
        println!("cargo:rerun-if-env-changed=JAN_ENGINE_BUILD_LOG");
        println!("cargo:rerun-if-env-changed=JAN_ENGINE_BUILD_DIR");

        if feature_enabled("engine-cuda") {
            if let Some((_, v)) = nvcc_version() {
                println!("cargo:rustc-env=JAN_ENGINE_CUDA_TOOLKIT={}.{}", v.0, v.1);
            }
        }

        let src = source_dir();

        let (mut search_dirs, generated_include, backend_dir) =
            if let Ok(dir) = env::var("JAN_LLAMA_PREBUILT_DIR") {
                let dir = PathBuf::from(dir);
                let lib = dir.join("lib");
                let inc = dir.join("include");
                assert!(
                    lib.is_dir() && inc.is_dir(),
                    "JAN_LLAMA_PREBUILT_DIR={} must contain lib/ and include/",
                    dir.display()
                );
                (vec![lib], inc, dir.join("bin"))
            } else {
                let root = build_root();
                let ggml = build_ggml(&src, &root);
                let llama = build_llama(&src, &ggml, &root);
                let mut dirs = ARCHIVE_DIRS
                    .iter()
                    .map(|d| llama.join(d))
                    .collect::<Vec<_>>();
                let wuffs_dir = llama.join("vendor/wuffs");
                if wuffs_dir.join("libvendor-wuffs.a").is_file() {
                    dirs.push(wuffs_dir);
                }
                dirs.push(ggml.join("lib"));
                (dirs, llama, ggml.join("bin"))
            };

        search_dirs.push(compile_shim(&src, &generated_include));
        compile_diag(&src);
        emit_link_flags(&search_dirs);

        println!(
            "cargo:rustc-env=JAN_GGML_BACKEND_DIR={}",
            backend_dir.display()
        );
    }

    fn build_root() -> PathBuf {
        let out = PathBuf::from(env::var("OUT_DIR").unwrap());
        let root = if let Ok(dir) = env::var("JAN_ENGINE_BUILD_DIR") {
            let dir = dir.trim();
            if !dir.is_empty() {
                let root = PathBuf::from(dir).join(out_dir_key(&out));
                fs::create_dir_all(&root).expect("could not create JAN_ENGINE_BUILD_DIR");
                root
            } else {
                out.clone()
            }
        } else {
            out.clone()
        };
        fs::write(
            out.join(BUILD_ROOT_MARKER),
            root.to_string_lossy().as_bytes(),
        )
        .expect("could not record the engine build root");
        root
    }

    fn out_dir_key(out: &Path) -> String {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        out.hash(&mut h);
        format!("{:016x}", h.finish())
    }

    /// Stage 1: shared ggml with a single Raptor Lake CPU module and pure Ada
    /// Lovelace (sm_89) CUDA backend module.
    fn build_ggml(src: &Path, root: &Path) -> PathBuf {
        let wrapper = root.join("ggml-project");
        let build = root.join("ggml-build");
        let prefix = root.join("ggml-prefix");
        fs::create_dir_all(&wrapper).expect("could not create the ggml wrapper dir");
        fs::write(
            wrapper.join("CMakeLists.txt"),
            "cmake_minimum_required(VERSION 3.14)\n\
             project(jan_ggml C CXX ASM)\n\
             add_subdirectory(${JAN_GGML_SRC} ggml)\n",
        )
        .expect("could not write the ggml wrapper project");

        discard_stale_ggml_cache(&build, &src.join("ggml"));

        let mut cfg = Command::new("cmake");
        cfg.arg("-S").arg(&wrapper).arg("-B").arg(&build);
        cfg.arg(format!("-DJAN_GGML_SRC={}", src.join("ggml").display()));
        cfg.arg(format!("-DCMAKE_INSTALL_PREFIX={}", prefix.display()));
        cfg.arg("-DCMAKE_INSTALL_LIBDIR=lib");
        cfg.arg(format!("-DCMAKE_C_FLAGS={RAPTOR_LAKE_CFLAGS}"));
        cfg.arg(format!("-DCMAKE_CXX_FLAGS={RAPTOR_LAKE_CFLAGS}"));
        cfg.args([
            "-DCMAKE_BUILD_TYPE=Release",
            "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
            "-DBUILD_SHARED_LIBS=ON",
            "-DGGML_BACKEND_DL=ON",
            // Single portable Raptor Lake CPU backend instead of ~10 x86 microarch modules.
            "-DGGML_NATIVE=OFF",
            "-DGGML_CPU_ALL_VARIANTS=OFF",
            // Linux ships libgomp, enabling fast multi-threaded CPU offload.
            "-DGGML_OPENMP=ON",
            "-DGGML_CCACHE=ON",
            "-DGGML_CUDA_GRAPHS=ON",
            "-DGGML_LLAMAFILE=ON",
            "-DCMAKE_INSTALL_RPATH=$ORIGIN",
        ]);
        if feature_enabled("engine-cuda") {
            let archs = env::var("JAN_ENGINE_CUDA_ARCHS").unwrap_or_default();
            let archs = archs.trim();
            let archs = if archs.is_empty() {
                DEFAULT_CUDA_ARCHS
            } else {
                archs
            };
            let (nvcc, v) = nvcc_version().unwrap_or_else(|| {
                panic!(
                    "could not read CUDA version from `nvcc --version`. \
                     Install CUDA toolkit or point CUDACXX / PATH at nvcc."
                )
            });
            println!(
                "cargo:warning=HP Victus CUDA {}.{} ({}): CMAKE_CUDA_ARCHITECTURES={archs}",
                v.0,
                v.1,
                nvcc.display()
            );
            if env::var_os("CUDACXX").map_or(true, |v| v.is_empty()) {
                cfg.arg(format!("-DCMAKE_CUDA_COMPILER={}", nvcc.display()));
            }
            cfg.args([
                "-DGGML_CUDA=ON",
                // Enable Flash Attention kernels for q8_0/q4_0 quantized KV caches.
                "-DGGML_CUDA_FA_ALL_QUANTS=ON",
                // Single dGPU laptop: never pull in multi-GPU NCCL.
                "-DGGML_CUDA_NCCL=OFF",
            ]);
            cfg.arg(format!("-DCMAKE_CUDA_ARCHITECTURES={archs}"));
        }

        run(&mut cfg, "cmake configure (ggml)");

        let mut bld = Command::new("cmake");
        bld.arg("--build").arg(&build).args(["--config", CONFIG]);
        if let Ok(jobs) = env::var("NUM_JOBS") {
            bld.arg("-j").arg(jobs);
        }
        run(&mut bld, "cmake build (ggml)");

        let mut inst = Command::new("cmake");
        inst.arg("--install").arg(&build).args(["--config", CONFIG]);
        run(&mut inst, "cmake install (ggml)");

        prefix
    }

    /// Stage 2: static libllama / libcommon / server-context linked against stage 1.
    fn build_llama(src: &Path, ggml_prefix: &Path, root: &Path) -> PathBuf {
        let out = root.join("llama-build");
        discard_foreign_cache(&out, src);
        fs::create_dir_all(&out).expect("could not create the cmake build dir");

        let mut cfg = Command::new("cmake");
        cfg.arg("-S").arg(src).arg("-B").arg(&out);
        cfg.arg(format!("-DCMAKE_PREFIX_PATH={}", ggml_prefix.display()));
        cfg.arg(format!("-DCMAKE_C_FLAGS={RAPTOR_LAKE_CFLAGS}"));
        cfg.arg(format!("-DCMAKE_CXX_FLAGS={RAPTOR_LAKE_CFLAGS}"));
        cfg.args([
            "-DCMAKE_BUILD_TYPE=Release",
            "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
            "-DBUILD_SHARED_LIBS=OFF",
            "-DLLAMA_USE_SYSTEM_GGML=ON",
            "-DLLAMA_BUILD_TESTS=OFF",
            "-DLLAMA_BUILD_EXAMPLES=OFF",
            "-DLLAMA_BUILD_APP=OFF",
            "-DLLAMA_BUILD_SERVER=ON",
            "-DLLAMA_BUILD_TOOLS=ON",
            "-DLLAMA_BUILD_COMMON=ON",
            "-DLLAMA_BUILD_UI=OFF",
            "-DLLAMA_USE_PREBUILT_UI=OFF",
            "-DLLAMA_SUBPROCESS=OFF",
            "-DMTMD_VIDEO=OFF",
            "-DLLAMA_OPENSSL=OFF",
            "-DGGML_NATIVE=OFF",
            "-DGGML_OPENMP=ON",
            "-DLLAMA_BUILD_IS_DEV=OFF",
        ]);
        cfg.arg(format!("-DLLAMA_BUILD_NUMBER={LLAMA_CPP_BUILD_NUMBER}"));
        cfg.arg(format!("-DLLAMA_BUILD_COMMIT={LLAMA_CPP_COMMIT}"));
        run(&mut cfg, "cmake configure (llama)");

        let mut bld = Command::new("cmake");
        bld.arg("--build")
            .arg(&out)
            .args(["--config", CONFIG])
            .arg("--target")
            .arg("server-context");
        if let Ok(jobs) = env::var("NUM_JOBS") {
            bld.arg("-j").arg(jobs);
        }
        run(&mut bld, "cmake build (llama)");

        out
    }

    fn discard_foreign_cache(build_dir: &Path, src: &Path) {
        let cache = build_dir.join("CMakeCache.txt");
        let Ok(text) = fs::read_to_string(&cache) else {
            return;
        };
        let Some(home) = text
            .lines()
            .find_map(|l| l.strip_prefix("CMAKE_HOME_DIRECTORY:INTERNAL="))
            .map(str::trim)
        else {
            return;
        };
        let same = fs::canonicalize(home)
            .ok()
            .zip(fs::canonicalize(src).ok())
            .map(|(a, b)| a == b)
            .unwrap_or(false);
        if !same {
            println!(
                "cargo:warning=llama.cpp source changed ({home} -> {}); discarding cmake cache",
                src.display()
            );
            let _ = fs::remove_dir_all(build_dir);
        }
    }

    fn discard_stale_ggml_cache(build_dir: &Path, ggml_src: &Path) {
        let cache = build_dir.join("CMakeCache.txt");
        let Ok(text) = fs::read_to_string(&cache) else {
            return;
        };
        let Some(cached) = text
            .lines()
            .find_map(|l| l.split_once("JAN_GGML_SRC:").and_then(|(_, r)| r.split_once('=')))
            .map(|(_, v)| v.trim().to_string())
        else {
            return;
        };
        let same = fs::canonicalize(&cached)
            .ok()
            .zip(fs::canonicalize(ggml_src).ok())
            .map(|(a, b)| a == b)
            .unwrap_or(false);
        if !same {
            println!(
                "cargo:warning=ggml source changed ({cached} -> {}); discarding cmake cache",
                ggml_src.display()
            );
            let _ = fs::remove_dir_all(build_dir);
        }
    }

    fn nvcc_version() -> Option<(PathBuf, (u32, u32))> {
        let on_path = |name: &Path| -> Vec<PathBuf> {
            env::var_os("PATH")
                .map(|p| env::split_paths(&p).map(|d| d.join(name)).collect())
                .unwrap_or_default()
        };
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(cxx) = env::var("CUDACXX").ok().filter(|v| !v.trim().is_empty()) {
            let word = cxx
                .split_whitespace()
                .find(|w| !w.starts_with('-') && Path::new(w).file_name().and_then(|s| s.to_str()) == Some("nvcc"))
                .unwrap_or(cxx.trim());
            let p = PathBuf::from(word);
            if p.components().count() > 1 {
                candidates.push(p);
            } else {
                candidates.extend(on_path(&p));
            }
        } else {
            candidates.extend(on_path(Path::new("nvcc")));
            for var in ["CUDA_PATH", "CUDA_HOME", "CUDAToolkit_ROOT"] {
                if let Some(root) = env::var_os(var).filter(|v| !v.is_empty()) {
                    candidates.push(PathBuf::from(root).join("bin/nvcc"));
                }
            }
            candidates.push(PathBuf::from("/opt/cuda/bin/nvcc"));
            candidates.push(PathBuf::from("/usr/local/cuda/bin/nvcc"));
        }
        candidates.into_iter().filter(|c| c.is_file()).find_map(|nvcc| {
            let out = Command::new(&nvcc).arg("--version").output().ok()?;
            let text = String::from_utf8_lossy(&out.stdout);
            let rest = text.split("release ").nth(1)?;
            let (major, rest) = rest.split_once('.')?;
            let minor: String = rest.chars().take_while(char::is_ascii_digit).collect();
            Some((nvcc, (major.trim().parse().ok()?, minor.parse().ok()?)))
        })
    }


    fn feature_enabled(feature: &str) -> bool {
        env::var_os(format!(
            "CARGO_FEATURE_{}",
            feature.to_uppercase().replace('-', "_")
        ))
        .is_some()
    }

    fn source_dir() -> PathBuf {
        if let Ok(dir) = env::var("JAN_LLAMA_CPP_DIR") {
            return PathBuf::from(dir);
        }
        let vendored = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/llama.cpp");
        assert!(
            vendored.join("CMakeLists.txt").is_file(),
            "vendor/llama.cpp is empty -- run `make engine-source` to \
             shallow-clone {LLAMA_CPP_TAG}, or point JAN_LLAMA_CPP_DIR at an \
             existing checkout. (Looked in {})",
            vendored.display()
        );
        vendored
    }

    fn compile_shim(src: &Path, generated_include: &Path) -> PathBuf {
        let mut cc = cc::Build::new();
        cc.cpp(true)
            .std("c++17")
            .flag("-march=raptorlake")
            .flag("-mtune=raptorlake")
            .file("shim/jan_llama_shim.cpp")
            .include("shim")
            .include(src.join("include"))
            .include(src.join("ggml/include"))
            .include(src.join("common"))
            .include(src.join("tools/server"))
            .include(src.join("tools/mtmd"))
            .include(src.join("vendor"))
            .include(src.join("vendor/nlohmann"))
            .include(generated_include)
            .include(generated_include.join("common"));
        cc.compile("jan_llama_shim");
        PathBuf::from(env::var("OUT_DIR").unwrap())
    }

    /// Compiles `shim/jan_llama_diag.cpp`, which `#include`s upstream's
    /// `tests/test-backend-ops.cpp` whole (after renaming its `main`).
    ///
    /// One translation unit through `cc`, not `-DLLAMA_BUILD_TESTS=ON`: that
    /// switch would build and register every test target in `tests/`, which
    /// the engine does not want and which would slow every build. The upstream
    /// file needs ggml's headers only, so none of llama.cpp's generated headers
    /// are on the include path and none of libllama or libcommon is linked in
    /// for it; the ggml symbols resolve against the shared ggml the link line
    /// already names.
    ///
    /// Not in `ARCHIVES`: it takes part in no link cycle, `cc` emits its own
    /// link directive, and like the shim it is rebuilt on every build rather
    /// than shipped in a prebuilt bundle (engine-prebuilt.sh reads `ARCHIVES`
    /// to decide what the bundle must hold).
    fn compile_diag(src: &Path) {
        let upstream = src.join("tests/test-backend-ops.cpp");
        println!("cargo:rerun-if-changed=shim/jan_llama_diag_stub.cpp");
        if !upstream.is_file() {
            println!(
                "cargo:warning=tests/test-backend-ops.cpp not found in llama.cpp source; \
                 compiling diagnostic stub (inference and --list-devices unaffected)"
            );
            let mut cc = cc::Build::new();
            cc.cpp(true)
                .std("c++17")
                .file("shim/jan_llama_diag_stub.cpp")
                .include("shim")
                .include(src.join("ggml/include"))
                .include(src.join("vendor"))
                .flag("-march=raptorlake")
                .flag("-mtune=raptorlake");
            cc.compile("jan_llama_diag");
            return;
        }
        println!("cargo:rerun-if-changed={}", upstream.display());

        let mut cc = cc::Build::new();
        cc.cpp(true)
            .std("c++17")
            .file("shim/jan_llama_diag.cpp")
            .include("shim")
            // `#include "tests/test-backend-ops.cpp"` resolves from the root.
            .include(src)
            .include(src.join("ggml/include"))
            .include(src.join("vendor"));
        if cc.get_compiler().is_like_msvc() {
            // llama.cpp's own CMakeLists adds both for every target: the file
            // holds non-ASCII literals and its test table overflows the default
            // COFF section count.
            cc.flag("/utf-8").flag("/bigobj");
        }
        // Upstream defines helpers its own main() uses (the output format
        // names) that this driver does not; the file is not ours to prune.
        cc.flag_if_supported("-Wno-unused-function");
        cc.compile("jan_llama_diag");
    }

    fn emit_link_flags(dirs: &[PathBuf]) {
        for d in dirs {
            println!("cargo:rustc-link-search=native={}", d.display());
        }
        println!("cargo:rustc-link-arg=-Wl,--start-group");
        for a in ARCHIVES {
            println!("cargo:rustc-link-arg=-l{a}");
        }
        if dirs.iter().any(|d| d.ends_with("vendor/wuffs")) {
            println!("cargo:rustc-link-arg=-lvendor-wuffs");
        }
        println!("cargo:rustc-link-arg=-Wl,--end-group");

        for l in SHARED_LIBS {
            println!("cargo:rustc-link-lib=dylib={l}");
        }
        for l in ["stdc++", "m", "pthread", "dl", "gomp"] {
            println!("cargo:rustc-link-lib=dylib={l}");
        }
        println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN");
        for d in dirs {
            println!("cargo:rustc-link-arg=-Wl,-rpath,{}", d.display());
        }
    }

    fn run(cmd: &mut Command, what: &str) {
        let log_path = env::var_os("JAN_ENGINE_BUILD_LOG").map(PathBuf::from);
        let log = log_path.as_ref().and_then(|path| {
            if let Some(dir) = path.parent() {
                let _ = fs::create_dir_all(dir);
            }
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|e| {
                    println!(
                        "cargo:warning=could not open {} for the build log: {e}",
                        path.display()
                    );
                })
                .ok()
        });

        let status = match log {
            Some(file) => {
                let err = file
                    .try_clone()
                    .expect("could not duplicate the build log handle");
                cmd.stdout(file).stderr(err).status()
            }
            None => cmd.status(),
        }
        .unwrap_or_else(|e| panic!("{what} could not start ({e}); is cmake installed?"));

        if status.success() {
            return;
        }
        if let Some(path) = &log_path {
            let text = fs::read_to_string(path).unwrap_or_default();
            let errors = last_matching(&text, "error", 40);
            if !errors.is_empty() {
                eprintln!("--- error lines from {} ---", path.display());
                for line in errors {
                    eprintln!("{line}");
                }
            }
            eprintln!("--- tail of {} ---", path.display());
            for line in tail(&text, 60) {
                eprintln!("{line}");
            }
        }
        panic!("{what} failed with {status}");
    }

    fn tail(text: &str, n: usize) -> Vec<String> {
        let lines: Vec<&str> = text.lines().collect();
        lines[lines.len().saturating_sub(n)..]
            .iter()
            .map(|s| s.to_string())
            .collect()
    }

    fn last_matching(text: &str, needle: &str, n: usize) -> Vec<String> {
        let mut hits: Vec<String> = text
            .lines()
            .filter(|l| l.to_ascii_lowercase().contains(needle))
            .map(|s| s.to_string())
            .collect();
        let drop = hits.len().saturating_sub(n);
        hits.drain(..drop);
        hits
    }
}
