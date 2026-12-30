use serde::Serialize;

use crate::vendor::nvidia::NvidiaInfo;

#[derive(Clone, Serialize, Debug)]
pub struct CpuStaticInfo {
    pub name: String,
    pub core_count: usize,
    pub arch: String,
    pub extensions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p_core_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub e_core_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_threads: Option<usize>,
}

#[derive(Debug, Clone)]
pub enum Vendor {
    AMD,
    NVIDIA,
    Intel,
    Unknown(u32),
}

impl Serialize for Vendor {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Vendor::AMD => "AMD".serialize(serializer),
            Vendor::NVIDIA => "NVIDIA".serialize(serializer),
            Vendor::Intel => "Intel".serialize(serializer),
            Vendor::Unknown(vendor_id) => {
                let formatted = format!("Unknown (vendor_id: {})", vendor_id);
                serializer.serialize_str(&formatted)
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct GpuInfo {
    pub name: String,
    pub total_memory: u64,
    pub vendor: Vendor,
    pub uuid: String,
    pub driver_version: String,
    pub nvidia_info: Option<NvidiaInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pci_bus_id: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SystemInfo {
    pub cpu: CpuStaticInfo,
    pub os_type: String,
    pub os_name: String,
    pub total_memory: u64,
    pub gpus: Vec<GpuInfo>,
}

#[derive(Serialize, Clone, Debug)]
pub struct GpuUsage {
    pub uuid: String,
    pub used_memory: u64,
    pub total_memory: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_sleeping: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_draw_watts: Option<f32>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SystemUsage {
    pub cpu: f32,
    pub used_memory: u64,
    pub total_memory: u64,
    pub gpus: Vec<GpuUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_source: Option<String>,
}
