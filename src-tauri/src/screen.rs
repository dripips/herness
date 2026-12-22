//! One local, foreground action. The caller owns consent and cancellation.
//! No IPC entry point, background capture loop or retained image lives here.
use image::DynamicImage;
use regex::Regex;
use std::sync::{LazyLock, Mutex};

#[cfg(target_os = "macos")]
#[path = "screen/macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "screen/windows.rs"]
mod platform;

pub enum Action {
    Snapshot,
    Click {
        x: u32,
        y: u32,
        double: bool,
    },
    Move {
        x: u32,
        y: u32,
    },
    /// Positive values scroll down at the current pointer.
    Scroll {
        lines: i32,
    },
    Type(String),
    Key(String),
}

const OUTSIDE: &str = "Координаты за пределами основного экрана.";
const CAPTURE_FAILED: &str = "Не удалось получить снимок основного экрана.";
const INPUT_FAILED: &str = "Не удалось передать ввод в активное окно.";

// Carbon Events.h (kVK_*) and WinUser.h (VK_*), respectively. Never accept
// a numeric code or a modifier from the caller.
fn key_codes(name: &str) -> Result<(u16, u16), String> {
    Ok(match name {
        "Enter" => (0x24, 0x0d),
        "Escape" => (0x35, 0x1b),
        "Backspace" => (0x33, 0x08),
        "Tab" => (0x30, 0x09),
        "Space" => (0x31, 0x20),
        "ArrowLeft" => (0x7b, 0x25),
        "ArrowUp" => (0x7e, 0x26),
        "ArrowRight" => (0x7c, 0x27),
        "ArrowDown" => (0x7d, 0x28),
        "Home" => (0x73, 0x24),
        "End" => (0x77, 0x23),
        "PageUp" => (0x74, 0x21),
        "PageDown" => (0x79, 0x22),
        _ => return Err("Эта клавиша недоступна.".into()),
    })
}

/// Pure validation for use before showing the local confirmation.
pub fn validate(action: &Action) -> Result<(), String> {
    match action {
        Action::Key(name) => {
            key_codes(name)?;
        }
        Action::Type(text) => {
            // Exclude controls, formatting overrides, private-use key codes,
            // unassigned characters, and Unicode line/paragraph separators.
            static NON_PRINTING: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"[\p{C}\p{Zl}\p{Zp}]").unwrap());
            if text.is_empty()
                || text.len() > 512 * 4
                || text.chars().count() > 512
                || NON_PRINTING.is_match(text)
            {
                return Err("Можно ввести от 1 до 512 печатных символов в одну строку.".into());
            }
        }
        Action::Scroll { lines } if !(1..=20).contains(&lines.unsigned_abs()) => {
            return Err("Можно прокрутить от 1 до 20 строк за раз.".into());
        }
        _ => {}
    }
    Ok(())
}

fn check_bounds(action: &Action, width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 64 * 1024 * 1024 {
        return Err("Недоступный размер основного экрана.".into());
    }
    if let Action::Click { x, y, .. } | Action::Move { x, y } = action {
        if *x >= width || *y >= height {
            return Err(OUTSIDE.into());
        }
    }
    Ok(())
}

/// Return the primary display's image and clickable size in OS coordinates.
/// On Retina displays these dimensions can differ from the image's pixels.
pub fn perform(action: &Action) -> Result<Option<(DynamicImage, u32, u32)>, String> {
    validate(action)?;
    #[cfg(any(target_os = "macos", windows))]
    {
        // Never queue a second action that could run after focus has moved.
        static ACTIVE: Mutex<()> = Mutex::new(());
        let _active = ACTIVE
            .try_lock()
            .map_err(|_| "Уже выполняется действие на экране.")?;
        let (width, height) = platform::size();
        check_bounds(action, width, height)?;
        if matches!(action, Action::Snapshot) {
            let image = platform::snapshot(width, height)?;
            if platform::size() != (width, height) {
                return Err("Размер экрана изменился. Запроси новый снимок.".into());
            }
            return Ok(Some((image, width, height)));
        }
        platform::input(action, width, height)?;
        Ok(None)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Err("Управление экраном доступно на macOS и Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_bounded_and_can_never_emit_a_control_key() {
        for invalid in [
            "", "\t", "a\n", "\r", "\0", "\u{1b}", "\u{85}", "\u{2028}", "\u{2029}", "\u{202e}",
            "\u{f700}",
        ] {
            assert!(validate(&Action::Type(invalid.into())).is_err());
        }
        assert!(validate(&Action::Type("Привет, 世界! 👋".into())).is_ok());
        assert!(validate(&Action::Type("😺".repeat(512))).is_ok());
        assert!(validate(&Action::Type("я".repeat(513))).is_err());
    }

    #[test]
    fn only_listed_keys_and_bounded_scrolling() {
        for key in ["Alt", "Control", "Cmd+L", "F1", "Delete", "0x0d", "Enter\n"] {
            assert!(validate(&Action::Key(key.into())).is_err());
        }
        assert_eq!(key_codes("Enter").unwrap(), (0x24, 0x0d));
        assert_eq!(key_codes("ArrowUp").unwrap(), (0x7e, 0x26));
        for lines in [i32::MIN, -21, 0, 21, i32::MAX] {
            assert!(validate(&Action::Scroll { lines }).is_err());
        }
        for lines in [-20, -1, 1, 20] {
            assert!(validate(&Action::Scroll { lines }).is_ok());
        }
    }

    #[test]
    fn restrict_pointer_to_primary_screen_coordinates() {
        let last = Action::Click {
            x: 1439,
            y: 899,
            double: true,
        };
        assert!(check_bounds(&last, 1440, 900).is_ok());
        assert!(check_bounds(&last, 1439, 900).is_err());
        assert!(check_bounds(&Action::Move { x: 1, y: 900 }, 1440, 900).is_err());
        assert!(check_bounds(&Action::Move { x: u32::MAX, y: 0 }, 1440, 900).is_err());
        assert!(check_bounds(&Action::Snapshot, 0, 900).is_err());
        assert!(check_bounds(&Action::Snapshot, u32::MAX, u32::MAX).is_err());
    }
}
