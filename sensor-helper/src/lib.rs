//! Motion sensing shared by the Screen Pop app (which reads the sensor
//! directly when macOS allows it) and the privileged helper (the fallback
//! for Macs where only root may open it).

pub mod detector;
#[cfg(target_os = "macos")]
pub mod spu;
