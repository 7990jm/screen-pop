//! Reads the accelerometer built into Apple Silicon MacBooks. Apple exposes
//! it as an undocumented HID device (`AppleSPUHIDDevice`, vendor usage page
//! 0xFF00, usage 3) that only root may open. The wire format follows the
//! open-source readers `olvvier/apple-silicon-accelerometer` and
//! `taigrr/apple-silicon-accelerometer` (both MIT).

use std::ffi::{c_char, c_void, CString};

type CFRef = *const c_void;
type IoObject = u32;

const PAGE_VENDOR: i64 = 0xFF00;
const USAGE_ACCEL: i64 = 3;
const REPORT_LEN: isize = 22;
const DATA_OFFSET: usize = 6;
/// Raw counts per g (Q16 fixed point).
const COUNTS_PER_G: f32 = 65536.0;
const REPORT_INTERVAL_US: i32 = 1000;
const BUFFER_LEN: usize = 4096;
const UTF8: u32 = 0x0800_0100;
const NUMBER_SINT32: isize = 3;
const NUMBER_SINT64: isize = 4;

type ReportCallback = extern "C" fn(
    context: *mut c_void,
    result: i32,
    sender: *mut c_void,
    report_type: u32,
    report_id: u32,
    report: *mut u8,
    length: isize,
);

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOServiceMatching(name: *const c_char) -> CFRef;
    fn IOServiceGetMatchingServices(port: u32, matching: CFRef, iter: *mut IoObject) -> i32;
    fn IOIteratorNext(iter: IoObject) -> IoObject;
    fn IOObjectRelease(object: IoObject) -> i32;
    fn IORegistryEntryCreateCFProperty(entry: IoObject, key: CFRef, alloc: CFRef, options: u32) -> CFRef;
    fn IORegistryEntrySetCFProperty(entry: IoObject, key: CFRef, value: CFRef) -> i32;
    fn IOHIDDeviceCreate(alloc: CFRef, service: IoObject) -> CFRef;
    fn IOHIDDeviceOpen(device: CFRef, options: u32) -> i32;
    fn IOHIDDeviceRegisterInputReportCallback(
        device: CFRef,
        report: *mut u8,
        length: isize,
        callback: ReportCallback,
        context: *mut c_void,
    );
    fn IOHIDDeviceScheduleWithRunLoop(device: CFRef, run_loop: CFRef, mode: CFRef);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFRunLoopDefaultMode: CFRef;
    fn CFStringCreateWithCString(alloc: CFRef, s: *const c_char, encoding: u32) -> CFRef;
    fn CFNumberCreate(alloc: CFRef, kind: isize, value: *const c_void) -> CFRef;
    fn CFNumberGetValue(number: CFRef, kind: isize, out: *mut c_void) -> bool;
    fn CFRunLoopGetCurrent() -> CFRef;
    fn CFRunLoopRun();
    fn CFRelease(cf: CFRef);
}

#[derive(Debug)]
pub enum Error {
    /// This Mac has no such sensor (Intel, desktop, or an unsupported chip).
    NoSensor,
    /// The sensor exists but could not be opened; carries the IOKit code.
    /// 0xE00002E2 (not permitted) means the process is not root.
    OpenFailed(i32),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Error::NoSensor => write!(f, "no accelerometer found on this Mac"),
            Error::OpenFailed(code) => write!(
                f,
                "accelerometer found but could not be opened (IOKit 0x{:08X}){}",
                *code as u32,
                if *code as u32 == 0xE000_02E2 { " — run as root" } else { "" }
            ),
        }
    }
}

unsafe fn cfstr(s: &str) -> CFRef {
    let c = CString::new(s).unwrap();
    CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8)
}

unsafe fn services(class: &str) -> Vec<IoObject> {
    let name = CString::new(class).unwrap();
    let mut iter = 0;
    let mut found = Vec::new();
    // IOServiceGetMatchingServices consumes the matching dictionary.
    if IOServiceGetMatchingServices(0, IOServiceMatching(name.as_ptr()), &mut iter) != 0 {
        return found;
    }
    loop {
        let service = IOIteratorNext(iter);
        if service == 0 {
            break;
        }
        found.push(service);
    }
    IOObjectRelease(iter);
    found
}

unsafe fn int_property(service: IoObject, key: &str) -> Option<i64> {
    let key = cfstr(key);
    let value = IORegistryEntryCreateCFProperty(service, key, std::ptr::null(), 0);
    CFRelease(key);
    if value.is_null() {
        return None;
    }
    let mut out = 0i64;
    let ok = CFNumberGetValue(value, NUMBER_SINT64, &mut out as *mut i64 as *mut c_void);
    CFRelease(value);
    ok.then_some(out)
}

/// The sensor hub idles until its driver is told to power up and report.
unsafe fn wake_drivers() {
    for service in services("AppleSPUHIDDriver") {
        for (key, value) in [
            ("SensorPropertyReportingState", 1i32),
            ("SensorPropertyPowerState", 1),
            ("ReportInterval", REPORT_INTERVAL_US),
        ] {
            let (k, v) = (
                cfstr(key),
                CFNumberCreate(std::ptr::null(), NUMBER_SINT32, &value as *const i32 as *const c_void),
            );
            IORegistryEntrySetCFProperty(service, k, v);
            CFRelease(k);
            CFRelease(v);
        }
        IOObjectRelease(service);
    }
}

type Sink = Box<dyn FnMut([f32; 3])>;

extern "C" fn on_report(
    context: *mut c_void,
    _result: i32,
    _sender: *mut c_void,
    _report_type: u32,
    _report_id: u32,
    report: *mut u8,
    length: isize,
) {
    if length != REPORT_LEN || report.is_null() {
        return;
    }
    let data = unsafe { std::slice::from_raw_parts(report, length as usize) };
    let axis = |i: usize| {
        let at = DATA_OFFSET + i * 4;
        i32::from_le_bytes(data[at..at + 4].try_into().unwrap()) as f32 / COUNTS_PER_G
    };
    let sink = unsafe { &mut *(context as *mut Sink) };
    sink([axis(0), axis(1), axis(2)]);
}

/// Whether an accelerometer is present. Needs no privileges.
pub fn present() -> bool {
    unsafe { accelerometers(true) > 0 }
}

unsafe fn accelerometers(release: bool) -> usize {
    let mut count = 0;
    for service in services("AppleSPUHIDDevice") {
        if int_property(service, "PrimaryUsagePage") == Some(PAGE_VENDOR)
            && int_property(service, "PrimaryUsage") == Some(USAGE_ACCEL)
        {
            count += 1;
        }
        if release {
            IOObjectRelease(service);
        }
    }
    count
}

/// Opens the accelerometer and calls `sink` with each sample (x, y, z in g)
/// on the calling thread. Only returns on failure.
pub fn run(sink: impl FnMut([f32; 3]) + 'static) -> Result<std::convert::Infallible, Error> {
    unsafe {
        wake_drivers();
        let context = Box::into_raw(Box::new(Box::new(sink) as Sink)) as *mut c_void;
        let buffer = Box::leak(vec![0u8; BUFFER_LEN].into_boxed_slice());

        let mut failure = Error::NoSensor;
        let mut opened = false;
        for service in services("AppleSPUHIDDevice") {
            let is_accel = int_property(service, "PrimaryUsagePage") == Some(PAGE_VENDOR)
                && int_property(service, "PrimaryUsage") == Some(USAGE_ACCEL);
            if is_accel && !opened {
                let device = IOHIDDeviceCreate(std::ptr::null(), service);
                let code = if device.is_null() { -1 } else { IOHIDDeviceOpen(device, 0) };
                if code == 0 {
                    IOHIDDeviceRegisterInputReportCallback(
                        device,
                        buffer.as_mut_ptr(),
                        BUFFER_LEN as isize,
                        on_report,
                        context,
                    );
                    IOHIDDeviceScheduleWithRunLoop(device, CFRunLoopGetCurrent(), kCFRunLoopDefaultMode);
                    opened = true;
                } else {
                    failure = Error::OpenFailed(code);
                }
            }
            IOObjectRelease(service);
        }
        if !opened {
            return Err(failure);
        }
        loop {
            CFRunLoopRun();
        }
    }
}
