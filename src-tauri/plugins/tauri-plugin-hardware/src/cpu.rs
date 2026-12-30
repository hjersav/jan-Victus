use std::collections::BTreeSet;
use std::fs;
use sysinfo::System;

use crate::types::CpuStaticInfo;

/// Parses a Linux sysfs CPU list like `"0-7"` or `"0-3,8-11"` into logical CPU indices.
pub fn parse_cpu_list(text: &str) -> Vec<usize> {
    let mut cpus = Vec::new();
    for part in text.trim().split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((start_s, end_s)) = part.split_once('-') {
            if let (Ok(start), Ok(end)) = (start_s.trim().parse::<usize>(), end_s.trim().parse::<usize>()) {
                if start <= end {
                    cpus.extend(start..=end);
                }
            }
        } else if let Ok(id) = part.parse::<usize>() {
            cpus.push(id);
        }
    }
    cpus
}

/// Counts unique physical cores represented by `logical_cpus` using sysfs
/// `thread_siblings_list`. Falls back to the logical count if unavailable.
fn count_physical_cores(logical_cpus: &[usize]) -> usize {
    let mut seen_groups = BTreeSet::new();
    for &cpu in logical_cpus {
        let path = format!("/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list");
        match fs::read_to_string(&path) {
            Ok(siblings) => {
                let mut group = parse_cpu_list(&siblings);
                group.sort_unstable();
                if !group.is_empty() {
                    seen_groups.insert(group);
                }
            }
            Err(_) => {
                seen_groups.insert(vec![cpu]);
            }
        }
    }
    seen_groups.len()
}

/// Detects Intel 13th Gen Raptor Lake hybrid P-core / E-core topology from sysfs.
fn detect_hybrid_topology(total_physical_cores: usize) -> (Option<usize>, Option<usize>, Option<usize>) {
    let p_list = fs::read_to_string("/sys/devices/cpu_core/cpus")
        .ok()
        .map(|s| parse_cpu_list(&s))
        .unwrap_or_default();
    let e_list = fs::read_to_string("/sys/devices/cpu_atom/cpus")
        .ok()
        .map(|s| parse_cpu_list(&s))
        .unwrap_or_default();

    if p_list.is_empty() {
        let fallback = (total_physical_cores / 2).max(4).min(total_physical_cores.max(1));
        return (None, None, Some(fallback));
    }

    let p_cores = count_physical_cores(&p_list);
    let e_cores = if e_list.is_empty() {
        None
    } else {
        Some(count_physical_cores(&e_list))
    };
    let recommended = p_cores.max(1);
    (Some(p_cores), e_cores, Some(recommended))
}

fn cpuinfo_has_flag(flag: &str) -> bool {
    let Ok(text) = fs::read_to_string("/proc/cpuinfo") else {
        return false;
    };
    text.lines()
        .find(|line| line.starts_with("flags"))
        .and_then(|line| line.split_once(':'))
        .is_some_and(|(_, flags)| flags.split_whitespace().any(|f| f == flag))
}

impl Default for CpuStaticInfo {
    fn default() -> Self {
        Self::new()
    }
}

impl CpuStaticInfo {
    pub fn new() -> Self {
        let mut system = System::new();
        system.refresh_cpu_all();

        let name = system
            .cpus()
            .first()
            .map(|cpu| {
                let brand = cpu.brand();
                if brand.is_empty() {
                    cpu.name()
                } else {
                    brand
                }
            })
            .unwrap_or("unknown")
            .to_string();

        let core_count = System::physical_core_count().unwrap_or(0);
        let (p_core_count, e_core_count, recommended_threads) =
            detect_hybrid_topology(core_count);

        CpuStaticInfo {
            name,
            core_count,
            arch: System::cpu_arch(),
            extensions: CpuStaticInfo::get_extensions(),
            p_core_count,
            e_core_count,
            recommended_threads,
        }
    }

    /// Raptor Lake x86_64 instruction set probes (no AVX-512; includes AVX-VNNI).
    fn get_extensions() -> Vec<String> {
        let mut exts = vec!["fpu".to_string()];

        if is_x86_feature_detected!("mmx") {
            exts.push("mmx".to_string());
        }
        if is_x86_feature_detected!("sse") {
            exts.push("sse".to_string());
        }
        if is_x86_feature_detected!("sse2") {
            exts.push("sse2".to_string());
        }
        if is_x86_feature_detected!("sse3") {
            exts.push("sse3".to_string());
        }
        if is_x86_feature_detected!("ssse3") {
            exts.push("ssse3".to_string());
        }
        if is_x86_feature_detected!("sse4.1") {
            exts.push("sse4_1".to_string());
        }
        if is_x86_feature_detected!("sse4.2") {
            exts.push("sse4_2".to_string());
        }
        if is_x86_feature_detected!("pclmulqdq") {
            exts.push("pclmulqdq".to_string());
        }
        if is_x86_feature_detected!("avx") {
            exts.push("avx".to_string());
        }
        if is_x86_feature_detected!("avx2") {
            exts.push("avx2".to_string());
        }
        if is_x86_feature_detected!("aes") {
            exts.push("aes".to_string());
        }
        if is_x86_feature_detected!("f16c") {
            exts.push("f16c".to_string());
        }
        if cpuinfo_has_flag("avx_vnni") {
            exts.push("avx_vnni".to_string());
        }

        exts
    }
}
