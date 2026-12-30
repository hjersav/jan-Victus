use std::fs;
use std::path::Path;
use std::sync::Mutex;

use sysinfo::System;

use crate::{
    types::{CpuStaticInfo, SystemInfo, SystemUsage},
    vendor::nvidia,
    SYSTEM_INFO,
};

/// Persistent `sysinfo::System` handle so repeated usage polls compute CPU
/// deltas instantaneously without spawning a new `System` or sleeping 200 ms.
static SYSINFO: Mutex<Option<System>> = Mutex::new(None);

/// Reads AC vs Battery power source from Linux `/sys/class/power_supply/`.
pub fn read_power_source() -> String {
    let Ok(entries) = fs::read_dir(Path::new("/sys/class/power_supply")) else {
        return "unknown".to_string();
    };
    let mut found_mains = false;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let is_mains = name.starts_with("ADP")
            || name.starts_with("AC")
            || fs::read_to_string(path.join("type"))
                .map(|t| t.trim() == "Mains")
                .unwrap_or(false);
        if !is_mains {
            continue;
        }
        found_mains = true;
        if let Ok(online) = fs::read_to_string(path.join("online")) {
            match online.trim() {
                "1" => return "ac".to_string(),
                "0" => return "battery".to_string(),
                _ => {}
            }
        }
    }
    if found_mains {
        "battery".to_string()
    } else {
        "unknown".to_string()
    }
}

fn compute_system_info() -> SystemInfo {
    let mut system = System::new();
    system.refresh_memory();

    let os_name = System::long_os_version().unwrap_or_else(|| "Linux".to_string());

    SystemInfo {
        cpu: CpuStaticInfo::new(),
        os_type: "linux".to_string(),
        os_name,
        total_memory: system.total_memory() / 1024 / 1024,
        gpus: nvidia::get_nvidia_gpus(),
    }
}

#[tauri::command]
pub fn get_system_info() -> SystemInfo {
    {
        let guard = SYSTEM_INFO.read().unwrap_or_else(|e| e.into_inner());
        if let Some(ref info) = *guard {
            return info.clone();
        }
    }
    let info = compute_system_info();
    {
        let mut guard = SYSTEM_INFO.write().unwrap_or_else(|e| e.into_inner());
        *guard = Some(info.clone());
    }
    info
}

/// Invalidates cached hardware info and NVML state (e.g. after Linux suspend/resume).
#[tauri::command]
pub fn refresh_system_info() {
    nvidia::invalidate_nvml();
    let mut guard = SYSTEM_INFO.write().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

#[tauri::command]
pub fn get_system_usage() -> SystemUsage {
    let (cpu_usage, used_memory, total_memory) = {
        let mut guard = SYSINFO.lock().unwrap_or_else(|e| e.into_inner());
        let system = guard.get_or_insert_with(|| {
            let mut s = System::new();
            s.refresh_cpu_all();
            std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
            s
        });
        system.refresh_memory();
        system.refresh_cpu_all();

        let cpus = system.cpus();
        let cpu_usage =
            cpus.iter().map(|cpu| cpu.cpu_usage()).sum::<f32>() / (cpus.len().max(1) as f32);
        (
            cpu_usage,
            system.used_memory() / 1024 / 1024,
            system.total_memory() / 1024 / 1024,
        )
    };

    SystemUsage {
        cpu: cpu_usage,
        used_memory,
        total_memory,
        gpus: get_system_info()
            .gpus
            .iter()
            .map(|gpu| gpu.get_usage())
            .collect(),
        power_source: Some(read_power_source()),
    }
}
