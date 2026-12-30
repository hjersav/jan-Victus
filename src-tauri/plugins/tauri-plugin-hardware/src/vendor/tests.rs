use crate::vendor::nvidia::{self, normalize_bdf, CudaVersion};

#[test]
fn test_get_nvidia_gpus() {
    let gpus = nvidia::get_nvidia_gpus();
    for (i, gpu) in gpus.iter().enumerate() {
        println!("GPU {}: {:?} -> {:?}", i, gpu, gpu.get_usage());
    }
}

#[test]
fn test_normalize_bdf() {
    assert_eq!(normalize_bdf("00000000:01:00.0"), "0000:01:00.0");
    assert_eq!(normalize_bdf("0000:01:00.0\n"), "0000:01:00.0");
    assert_eq!(normalize_bdf("00000000:0A:00.0"), "0000:0a:00.0");
}

mod nvidia_driver {
    use super::CudaVersion;

    #[test]
    fn the_driver_reported_cuda_int_splits_into_major_and_minor() {
        assert_eq!(
            CudaVersion::from_driver_int(13020),
            Some(CudaVersion { major: 13, minor: 2 })
        );
        assert_eq!(
            CudaVersion::from_driver_int(12080),
            Some(CudaVersion { major: 12, minor: 8 })
        );
        assert_eq!(CudaVersion::from_driver_int(0), None);
        assert_eq!(CudaVersion::from_driver_int(-1), None);
    }

    #[test]
    fn a_cuda_version_parses_and_prints_as_major_dot_minor() {
        let v = CudaVersion::parse(" 13.2 ").expect("parses");
        assert_eq!(v.to_string(), "13.2");
        assert_eq!(CudaVersion::parse("13"), None);
        assert_eq!(CudaVersion::parse("x.y"), None);
    }

    #[test]
    fn versions_order_numerically() {
        let older = CudaVersion { major: 12, minor: 9 };
        let newer = CudaVersion { major: 13, minor: 0 };
        assert!(older < newer);
        assert!(CudaVersion { major: 13, minor: 2 } < CudaVersion { major: 13, minor: 10 });
    }
}
