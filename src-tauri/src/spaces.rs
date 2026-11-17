//! Detects switching between desktops (Spaces). There is no public call for
//! "which desktop is showing", so the window server is asked through two
//! long-standing private functions, looked up at runtime so that their
//! absence only disables the effect.

#[cfg(not(target_os = "macos"))]
pub fn active_space() -> Option<u64> {
    None
}

#[cfg(target_os = "macos")]
pub fn active_space() -> Option<u64> {
    use std::ffi::{c_int, CString};
    use std::sync::OnceLock;

    type Connection = extern "C" fn() -> c_int;
    type ActiveSpace = extern "C" fn(c_int) -> u64;
    static CALLS: OnceLock<Option<(Connection, ActiveSpace)>> = OnceLock::new();

    let (connection, active) = (*CALLS.get_or_init(|| unsafe {
        let find = |name: &str| {
            let c = CString::new(name).unwrap();
            libc::dlsym(libc::RTLD_DEFAULT, c.as_ptr())
        };
        let (a, b) = (find("CGSMainConnectionID"), find("CGSGetActiveSpace"));
        (!a.is_null() && !b.is_null())
            .then(|| (std::mem::transmute::<_, Connection>(a), std::mem::transmute::<_, ActiveSpace>(b)))
    }))?;
    Some(active(connection()))
}
