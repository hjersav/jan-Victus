use crate::commands::*;
use crate::cpu::parse_cpu_list;
use crate::types::CpuStaticInfo;

#[test]
fn test_system_info() {
    let info = get_system_info();
    assert_eq!(info.os_type, "linux");
    println!("System Static Info: {:?}", info);
}

#[test]
fn test_system_usage() {
    let usage = get_system_usage();
    assert!(usage.power_source.is_some());
    println!("System Usage Info: {:?}", usage);
}

#[test]
fn test_parse_cpu_list() {
    assert_eq!(parse_cpu_list("0-7\n"), vec![0, 1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(parse_cpu_list("8-15"), vec![8, 9, 10, 11, 12, 13, 14, 15]);
    assert_eq!(parse_cpu_list("0-1,4,6-7"), vec![0, 1, 4, 6, 7]);
    assert!(parse_cpu_list("").is_empty());
}

#[test]
fn test_read_power_source() {
    let src = read_power_source();
    assert!(matches!(src.as_str(), "ac" | "battery" | "unknown"));
}

#[cfg(test)]
mod cpu_tests {
    use super::*;

    #[test]
    fn test_cpu_static_info_new() {
        let cpu_info = CpuStaticInfo::new();
        assert!(!cpu_info.name.is_empty());
        assert_ne!(cpu_info.name, "unknown");
        assert!(cpu_info.core_count > 0);
        assert!(!cpu_info.arch.is_empty());
        assert!(cpu_info.recommended_threads.unwrap_or(0) > 0);
    }

    #[test]
    fn test_x86_extensions() {
        let cpu_info = CpuStaticInfo::new();
        assert!(cpu_info.extensions.contains(&"fpu".to_string()));
        let valid_extensions = [
            "fpu",
            "mmx",
            "sse",
            "sse2",
            "sse3",
            "ssse3",
            "sse4_1",
            "sse4_2",
            "pclmulqdq",
            "avx",
            "avx2",
            "aes",
            "f16c",
            "avx_vnni",
        ];
        for ext in &cpu_info.extensions {
            assert!(
                valid_extensions.contains(&ext.as_str()),
                "Unexpected extension for Raptor Lake: {ext}"
            );
        }
    }

    #[test]
    fn test_cpu_info_serialization() {
        let cpu_info = CpuStaticInfo::new();
        let json_str = serde_json::to_string(&cpu_info).unwrap();
        assert!(json_str.contains("name"));
        assert!(json_str.contains("core_count"));
        assert!(json_str.contains("arch"));
        assert!(json_str.contains("extensions"));
    }
}
