use super::{key_codes, Action, DynamicImage, CAPTURE_FAILED, INPUT_FAILED};
use image::RgbaImage;
use std::mem::size_of;
use std::ptr::null_mut;
use windows_sys::Win32::{
    Graphics::Gdi::*,
    UI::{
        Input::KeyboardAndMouse::*,
        WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN, WHEEL_DELTA},
    },
};

pub(super) fn size() -> (u32, u32) {
    unsafe {
        (
            GetSystemMetrics(SM_CXSCREEN).max(0) as u32,
            GetSystemMetrics(SM_CYSCREEN).max(0) as u32,
        )
    }
}

pub(super) fn snapshot(width: u32, height: u32) -> Result<DynamicImage, String> {
    // A top-down 32-bit DIB has exactly four bytes per pixel, with no row
    // padding. check_bounds caps both the Rust buffer and the GDI allocation.
    let mut image = RgbaImage::new(width, height);
    let w = width as i32;
    let h = height as i32;
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };
    // Keep ownership of every GDI object in this block. No fallible Rust
    // operations between acquiring the desktop DC and the matching cleanup.
    let copied = unsafe {
        let desktop = GetDC(null_mut());
        if desktop.is_null() {
            return Err(CAPTURE_FAILED.into());
        }
        let memory = CreateCompatibleDC(desktop);
        let bitmap = CreateCompatibleBitmap(desktop, w, h);
        let mut copied = false;
        if !memory.is_null() && !bitmap.is_null() {
            let old = SelectObject(memory, bitmap);
            if !old.is_null() {
                let ok = BitBlt(memory, 0, 0, w, h, desktop, 0, 0, SRCCOPY | CAPTUREBLT);
                // GetDIBits requires the bitmap to be deselected first.
                let restored = SelectObject(memory, old);
                copied = ok != 0
                    && !restored.is_null()
                    && GetDIBits(
                        desktop,
                        bitmap,
                        0,
                        height,
                        image.as_mut_ptr().cast(),
                        &mut info,
                        DIB_RGB_COLORS,
                    ) == h;
            }
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        ReleaseDC(null_mut(), desktop);
        copied
    };
    if !copied {
        return Err(CAPTURE_FAILED.into());
    }
    // GDI returns BGRX. The unused byte is often zero.
    for pixel in image.pixels_mut() {
        pixel.0.swap(0, 2);
        pixel.0[3] = 255;
    }
    Ok(DynamicImage::ImageRgba8(image))
}

fn mouse(dx: i32, dy: i32, flags: MOUSE_EVENT_FLAGS, delta: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: delta as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn key_pair(virtual_key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> [INPUT; 2] {
    [flags, flags | KEYEVENTF_KEYUP].map(|flags| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: virtual_key,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    })
}

pub(super) fn input(action: &Action, width: u32, height: u32) -> Result<(), String> {
    let mut events = Vec::new();
    match action {
        Action::Click { x, y, .. } | Action::Move { x, y } => {
            // MOUSEEVENTF_ABSOLUTE without VIRTUALDESK addresses the primary
            // monitor. Aim for the centre of the requested pixel.
            let absolute =
                |pos: u32, size: u32| ((2 * u64::from(pos) + 1) * 32768 / u64::from(size)) as i32;
            events.push(mouse(
                absolute(*x, width),
                absolute(*y, height),
                MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE,
                0,
            ));
            if let Action::Click { double, .. } = action {
                for _ in 0..if *double { 2 } else { 1 } {
                    events.push(mouse(0, 0, MOUSEEVENTF_LEFTDOWN, 0));
                    events.push(mouse(0, 0, MOUSEEVENTF_LEFTUP, 0));
                }
            }
        }
        Action::Scroll { lines } => {
            events.push(mouse(0, 0, MOUSEEVENTF_WHEEL, -*lines * WHEEL_DELTA as i32));
        }
        Action::Type(text) => {
            for unit in text.encode_utf16() {
                events.extend(key_pair(0, unit, KEYEVENTF_UNICODE));
            }
        }
        Action::Key(name) => {
            let (_, code) = key_codes(name)?;
            let flags = if (VK_PRIOR..=VK_DOWN).contains(&code) {
                KEYEVENTF_EXTENDEDKEY
            } else {
                0
            };
            events.extend(key_pair(code, 0, flags));
        }
        Action::Snapshot => unreachable!(),
    }
    // One bounded batch prevents unrelated user input from being interleaved
    // between button down/up, or between two halves of a surrogate pair.
    let sent = unsafe {
        SendInput(
            events.len() as u32,
            events.as_ptr(),
            size_of::<INPUT>() as i32,
        )
    };
    if sent as usize != events.len() {
        return Err(INPUT_FAILED.into());
    }
    Ok(())
}
