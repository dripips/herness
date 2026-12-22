use super::{check_bounds, key_codes, Action, DynamicImage, CAPTURE_FAILED, INPUT_FAILED};
use crypto_box::aead::{rand_core::RngCore, OsRng};
use image::{ImageDecoder, ImageFormat, ImageReader};
use std::ffi::c_void;
use std::fs::{self, DirBuilder, File};
use std::io::BufReader;
use std::os::unix::{fs::DirBuilderExt, fs::OpenOptionsExt, process::CommandExt};
use std::process::{Command, Stdio};
use std::ptr::null;

#[derive(Clone, Copy)]
#[repr(C)]
struct Point {
    x: f64,
    y: f64,
}

#[repr(C)]
struct Rect {
    origin: Point,
    width: f64,
    height: f64,
}

type Ref = *const c_void;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: Ref);
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(id: u32) -> Rect;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGPreflightPostEventAccess() -> bool;
    fn CGEventCreateMouseEvent(source: Ref, kind: u32, at: Point, button: u32) -> Ref;
    fn CGEventCreateKeyboardEvent(source: Ref, key: u16, down: bool) -> Ref;
    fn CGEventCreateScrollWheelEvent2(
        source: Ref,
        unit: u32,
        count: u32,
        vertical: i32,
        horizontal: i32,
        third: i32,
    ) -> Ref;
    fn CGEventSetIntegerValueField(event: Ref, field: u32, value: i64);
    fn CGEventSetFlags(event: Ref, flags: u64);
    fn CGEventKeyboardSetUnicodeString(event: Ref, count: usize, units: *const u16);
    fn CGEventPost(tap: u32, event: Ref);
}

pub(super) fn size() -> (u32, u32) {
    let bounds = unsafe { CGDisplayBounds(CGMainDisplayID()) };
    (bounds.width as u32, bounds.height as u32)
}

fn capture_file() -> Result<File, String> {
    let mut nonce = [0; 16];
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| CAPTURE_FAILED)?;
    let dir = std::env::temp_dir().join(format!("herness-{:032x}", u128::from_be_bytes(nonce)));
    if !dir.is_absolute() {
        return Err(CAPTURE_FAILED.into());
    }
    DirBuilder::new()
        .mode(0o700)
        .create(&dir)
        .map_err(|_| CAPTURE_FAILED)?;
    let path = dir.join("screen.png");
    let mut command = Command::new("/usr/sbin/screencapture");
    command
        .args(["-x", "-D", "1", "-t", "png"])
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Apply the restrictive mask only to the child, including files it
    // creates by atomic replacement. umask is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::umask(0o077);
            Ok(())
        });
    }
    let captured = command.status().is_ok_and(|s| s.success());
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path);
    // Unlink before decoding. Both cleanup attempts run on every error path.
    let removed = fs::remove_file(&path);
    let cleaned = fs::remove_dir(&dir);
    if !captured || removed.is_err() || cleaned.is_err() {
        return Err(CAPTURE_FAILED.into());
    }
    file.map_err(|_| CAPTURE_FAILED.into())
}

pub(super) fn snapshot(_: u32, _: u32) -> Result<DynamicImage, String> {
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err("Разреши Herness запись экрана в настройках конфиденциальности macOS и перезапусти приложение.".into());
    }
    let file = capture_file()?;
    let decoder = ImageReader::with_format(BufReader::new(file), ImageFormat::Png)
        .into_decoder()
        .map_err(|_| CAPTURE_FAILED)?;
    let (width, height) = decoder.dimensions();
    check_bounds(&Action::Snapshot, width, height)?;
    DynamicImage::from_decoder(decoder).map_err(|_| CAPTURE_FAILED.into())
}

// Each successful CGEventCreate* call gives us one owned reference.
struct Event(Ref);

impl Drop for Event {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

impl Event {
    fn new(raw: Ref) -> Result<Self, String> {
        if raw.is_null() {
            return Err(INPUT_FAILED.into());
        }
        unsafe { CGEventSetFlags(raw, 0) };
        Ok(Self(raw))
    }

    fn post(self) {
        unsafe { CGEventPost(0, self.0) }; // kCGHIDEventTap
    }
}

fn key(code: u16, text: &[u16]) -> Result<(), String> {
    let create = |down| {
        let event = Event::new(unsafe { CGEventCreateKeyboardEvent(null(), code, down) })?;
        if !text.is_empty() {
            unsafe { CGEventKeyboardSetUnicodeString(event.0, text.len(), text.as_ptr()) };
        }
        Ok::<_, String>(event)
    };
    // Allocate both halves first so a failed allocation can't leave a key held.
    let down = create(true)?;
    let up = create(false)?;
    down.post();
    up.post();
    Ok(())
}

pub(super) fn input(action: &Action, _: u32, _: u32) -> Result<(), String> {
    if !unsafe { CGPreflightPostEventAccess() } {
        return Err(
            "Разреши Herness универсальный доступ в настройках конфиденциальности macOS.".into(),
        );
    }
    match action {
        Action::Click { x, y, .. } | Action::Move { x, y } => {
            const MOVE: u32 = 5;
            const LEFT_DOWN: u32 = 1;
            const LEFT_UP: u32 = 2;
            const CLICK_STATE: u32 = 1;
            let point = Point {
                x: *x as f64,
                y: *y as f64,
            };
            let mouse =
                |kind| Event::new(unsafe { CGEventCreateMouseEvent(null(), kind, point, 0) });
            mouse(MOVE)?.post();
            if let Action::Click { double, .. } = action {
                for count in 1..=if *double { 2 } else { 1 } {
                    let down = mouse(LEFT_DOWN)?;
                    let up = mouse(LEFT_UP)?;
                    for event in [down, up] {
                        unsafe { CGEventSetIntegerValueField(event.0, CLICK_STATE, count) };
                        event.post();
                    }
                }
            }
        }
        Action::Scroll { lines } => {
            Event::new(unsafe { CGEventCreateScrollWheelEvent2(null(), 1, 1, -*lines, 0, 0) })?
                .post();
        }
        Action::Type(text) => {
            for ch in text.chars() {
                key(0, ch.encode_utf16(&mut [0; 2]))?;
            }
        }
        Action::Key(name) => key(key_codes(name)?.0, &[])?,
        Action::Snapshot => unreachable!(),
    }
    Ok(())
}
