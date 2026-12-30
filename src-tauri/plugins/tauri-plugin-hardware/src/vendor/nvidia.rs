use std::fs;
use std::path::Path;
use std::sync::RwLock;

use nvml_wrapper::enum_wrappers::device::TemperatureSensor;
use nvml_wrapper::{error::NvmlError, Nvml};

use crate::types::{GpuInfo, GpuUsage, Vendor};

/// NVML handle. Invalidated after Linux sleep/resume when driver state resets.
static NVML: RwLock<Option<Nvml>> = RwLock::new(None);

#[derive(Debug, Clone, serde::Serialize)]
pub struct NvidiaInfo {
    pub index: u32,
    pub compute_capability: String,
}

/// A CUDA version. NVML reports `1000 * major + 10 * minor`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CudaVersion {
    pub major: u32,
    pub minor: u32,
}

impl CudaVersion {
    pub fn from_driver_int(v: i32) -> Option<Self> {
        let v = u32::try_from(v).ok().filter(|v| *v > 0)?;
        Some(Self {
            major: v / 1000,
            minor: (v % 1000) / 10,
        })
    }

    /// Parses `13.2`, the form `nvcc --version` and the engine report.
    pub fn parse(text: &str) -> Option<Self> {
        let (major, minor) = text.trim().split_once('.')?;
        Some(Self {
            major: major.parse().ok()?,
            minor: minor.parse().ok()?,
        })
    }
}

impl std::fmt::Display for CudaVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.major, self.minor)
    }
}

/// Normalizes NVML's 8-hex-digit PCI domain (`"00000000:01:00.0"`) to Linux
/// sysfs 4-hex-digit lowercase format (`"0000:01:00.0"`).
pub fn normalize_bdf(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if let Some((domain, rest)) = trimmed.split_once(':') {
        if domain.len() > 4 {
            let short_domain = &domain[domain.len() - 4..];
            return format!("{short_domain}:{rest}");
        }
    }
    trimmed
}

/// Checks Linux runtime PM sysfs state WITHOUT touching NVML, so an idle
/// RTX 40xx GPU stays in 0W D3cold sleep on Optimus laptops (HP Victus).
pub fn is_pci_device_suspended(pci_bus_id: Option<&str>) -> bool {
    if let Some(bdf) = pci_bus_id {
        let status_path = format!(
            "/sys/bus/pci/devices/{}/power/runtime_status",
            normalize_bdf(bdf)
        );
        if let Ok(status) = fs::read_to_string(status_path) {
            return status.trim() == "suspended";
        }
        return false;
    }

    let Ok(entries) = fs::read_dir(Path::new("/sys/bus/pci/devices")) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let vendor = fs::read_to_string(path.join("vendor")).unwrap_or_default();
        if vendor.trim() != "0x10de" {
            continue;
        }
        let class = fs::read_to_string(path.join("class")).unwrap_or_default();
        let class = class.trim();
        if !class.starts_with("0x0300") && !class.starts_with("0x0302") {
            continue;
        }
        if let Ok(status) = fs::read_to_string(path.join("power/runtime_status")) {
            return status.trim() == "suspended";
        }
    }
    false
}

/// What the installed NVIDIA driver says about itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NvidiaDriver {
    pub version: String,
    pub cuda: Option<CudaVersion>,
}

/// The installed NVIDIA driver, or None if unavailable or GPU is suspended.
pub fn nvidia_driver() -> Option<NvidiaDriver> {
    with_nvml(|nvml| {
        let nvml = nvml?;
        let version = nvml.sys_driver_version().ok()?;
        let cuda = nvml
            .sys_cuda_driver_version()
            .ok()
            .and_then(CudaVersion::from_driver_int);
        Some(NvidiaDriver { version, cuda })
    })
}

fn with_nvml<F, R>(f: F) -> R
where
    F: FnOnce(Option<&Nvml>) -> R,
{
    {
        let guard = NVML.read().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return f(guard.as_ref());
        }
    }
    {
        let mut guard = NVML.write().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let result = Nvml::init().or_else(|e| {
                log::debug!("NVML init failed, trying libnvidia-ml.so.1 fallback: {}", e);
                let lib_path = std::ffi::OsStr::new("libnvidia-ml.so.1");
                Nvml::builder().lib_path(lib_path).init()
            });
            match result {
                Ok(nvml) => {
                    log::debug!("NVML initialized successfully");
                    *guard = Some(nvml);
                }
                Err(e) => {
                    log::debug!("Unable to initialize NVML: {}", e);
                }
            }
        }
        f(guard.as_ref())
    }
}

/// Invalidates the NVML handle so the next use re-initializes after resume.
pub fn invalidate_nvml() {
    let mut guard = NVML.write().unwrap_or_else(|e| e.into_inner());
    *guard = None;
    log::debug!("NVML invalidated; will re-init on next use");
}

impl GpuInfo {
    pub fn get_usage_nvidia(&self) -> GpuUsage {
        // D3cold hygiene: never wake a suspended RTX 40xx GPU just to poll UI stats.
        if is_pci_device_suspended(self.pci_bus_id.as_deref()) {
            return GpuUsage {
                uuid: self.uuid.clone(),
                used_memory: 0,
                total_memory: self.total_memory,
                is_sleeping: Some(true),
                temperature: None,
                power_draw_watts: None,
            };
        }

        let index = match &self.nvidia_info {
            Some(nvidia_info) => nvidia_info.index,
            None => {
                log::error!("get_usage_nvidia() called on non-NVIDIA GPU");
                return self.get_usage_unsupported();
            }
        };

        self.get_nvidia_usage(index).unwrap_or_else(|e| {
            log::warn!("Failed to get usage for NVIDIA GPU {}: {}", index, e);
            self.get_usage_unsupported()
        })
    }

    fn get_nvidia_usage(&self, index: u32) -> Result<GpuUsage, NvmlError> {
        with_nvml(|nvml| {
            let nvml = nvml.ok_or(NvmlError::Unknown)?;
            let device = nvml.device_by_index(index)?;
            let mem_info = device.memory_info()?;
            let temperature = device.temperature(TemperatureSensor::Gpu).ok();
            let power_draw_watts = device.power_usage().ok().map(|mw| mw as f32 / 1000.0);

            Ok(GpuUsage {
                uuid: self.uuid.clone(),
                used_memory: mem_info.used / (1024 * 1024),
                total_memory: mem_info.total / (1024 * 1024),
                is_sleeping: Some(false),
                temperature,
                power_draw_watts,
            })
        })
    }
}

pub fn get_nvidia_gpus() -> Vec<GpuInfo> {
    with_nvml(|nvml| {
        let nvml = match nvml {
            Some(n) => n,
            None => {
                log::debug!("NVML not available");
                return vec![];
            }
        };

        let (num_gpus, driver_version) = match (nvml.device_count(), nvml.sys_driver_version()) {
            (Ok(count), Ok(version)) => (count, version),
            (Err(e), _) | (_, Err(e)) => {
                log::error!("Failed to get NVIDIA system info: {}", e);
                return vec![];
            }
        };

        let mut gpus = Vec::with_capacity(num_gpus as usize);
        for i in 0..num_gpus {
            match create_gpu_info(nvml, i, &driver_version) {
                Ok(gpu_info) => gpus.push(gpu_info),
                Err(e) => log::warn!("Failed to get info for NVIDIA GPU {}: {}", i, e),
            }
        }
        gpus
    })
}

fn create_gpu_info(nvml: &Nvml, index: u32, driver_version: &str) -> Result<GpuInfo, NvmlError> {
    let device = nvml.device_by_index(index)?;
    let memory_info = device.memory_info()?;
    let compute_capability = device.cuda_compute_capability()?;
    let pci_bus_id = device.pci_info().ok().map(|p| normalize_bdf(&p.bus_id));

    let uuid = device.uuid()?;
    let clean_uuid = uuid.strip_prefix("GPU-").unwrap_or(&uuid).to_string();

    Ok(GpuInfo {
        name: device.name()?,
        total_memory: memory_info.total / (1024 * 1024),
        vendor: Vendor::NVIDIA,
        uuid: clean_uuid,
        driver_version: driver_version.to_string(),
        nvidia_info: Some(NvidiaInfo {
            index,
            compute_capability: format!("{}.{}", compute_capability.major, compute_capability.minor),
        }),
        pci_bus_id,
    })
}
