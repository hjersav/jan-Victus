// The desktop app builds `custom_updater`/`hmac_client` only because
// `downloads::helpers` and `cli::telemetry`/`cli::updater` reuse HMAC signing
// and session helpers. The desktop auto-updater plugin and commands are removed
// so upstream releases never overwrite this specialized HP Victus build.
pub mod custom_updater;
pub mod hmac_client;
#[cfg(not(feature = "cli"))]
pub mod session;
