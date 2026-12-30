// The proxy server and its Tauri command surface are desktop-only; the `jan`
// CLI is a headless agent client with no local API server.
#[cfg(not(feature = "cli"))]
pub mod commands;
pub mod converters;
pub mod provider_secrets;
#[cfg(not(feature = "cli"))]
pub mod proxy;
#[cfg(not(feature = "cli"))]
pub mod remote_provider_commands;
#[cfg(test)]
#[cfg(not(feature = "cli"))]
pub mod tests;
