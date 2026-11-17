use std::ffi::{c_char, c_void, CString};

use super::WindowRect;

type CFRef = *const c_void;

#[repr(C)]
#[derive(Default)]
struct CGRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

const ON_SCREEN_ONLY: u32 = 1 << 0;
const EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
const UTF8: u32 = 0x0800_0100;
const NUMBER_SINT64: isize = 4;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFRef, rect: *mut CGRect) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(array: CFRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CFRef, index: isize) -> CFRef;
    fn CFDictionaryGetValue(dict: CFRef, key: CFRef) -> CFRef;
    fn CFNumberGetValue(number: CFRef, kind: isize, out: *mut c_void) -> bool;
    fn CFStringCreateWithCString(alloc: CFRef, s: *const c_char, encoding: u32) -> CFRef;
    fn CFRelease(cf: CFRef);
}

struct Key(CFRef);

impl Key {
    fn new(name: &str) -> Self {
        let c = CString::new(name).unwrap();
        Key(unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8) })
    }
}

impl Drop for Key {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

unsafe fn number(dict: CFRef, key: &Key) -> Option<i64> {
    let value = CFDictionaryGetValue(dict, key.0);
    if value.is_null() {
        return None;
    }
    let mut out = 0i64;
    CFNumberGetValue(value, NUMBER_SINT64, &mut out as *mut i64 as *mut c_void).then_some(out)
}

/// Normal (layer 0) windows of other apps, front to back. Only bounds, layer
/// and owner pid are read, none of which need Screen Recording permission.
pub fn list() -> Vec<WindowRect> {
    let own_pid = std::process::id() as i64;
    let (k_layer, k_pid, k_id, k_bounds) = (
        Key::new("kCGWindowLayer"),
        Key::new("kCGWindowOwnerPID"),
        Key::new("kCGWindowNumber"),
        Key::new("kCGWindowBounds"),
    );
    let mut out = Vec::new();
    unsafe {
        let array = CGWindowListCopyWindowInfo(ON_SCREEN_ONLY | EXCLUDE_DESKTOP_ELEMENTS, 0);
        if array.is_null() {
            return out;
        }
        for i in 0..CFArrayGetCount(array) {
            let dict = CFArrayGetValueAtIndex(array, i);
            if number(dict, &k_layer) != Some(0) {
                continue;
            }
            let pid = number(dict, &k_pid).unwrap_or(0);
            if pid == own_pid {
                continue;
            }
            let bounds = CFDictionaryGetValue(dict, k_bounds.0);
            let mut rect = CGRect::default();
            if bounds.is_null() || !CGRectMakeWithDictionaryRepresentation(bounds, &mut rect) {
                continue;
            }
            out.push(WindowRect {
                id: number(dict, &k_id).unwrap_or(0) as u32,
                pid: pid as i32,
                x: rect.x,
                y: rect.y,
                w: rect.w,
                h: rect.h,
            });
        }
        CFRelease(array);
    }
    out
}
