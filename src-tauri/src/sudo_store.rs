//! Device-local sudo passwords. The caller owns and clears the input string.
//! Only the derived profile key is used to address a record in the OS vault.
use zeroize::Zeroizing;

const SERVICE: &str = "app.herness.desktop.sudo";
const INVALID: &str = "Проверь привязку пароля sudo к профилю сервера.";
const PASSWORD: &str = "Пароль sudo должен занимать от 1 до 255 байт без управляющих символов.";
const STORAGE: &str = "Нет доступа к системному хранилищу паролей. Проверь его настройки.";

fn validate_key(key: &str) -> Result<(), String> {
    if key.len() != 64 || !key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(INVALID.into());
    }
    Ok(())
}

fn validate_password(password: &str) -> Result<(), String> {
    if !(1..=255).contains(&password.len()) || password.chars().any(char::is_control) {
        return Err(PASSWORD.into());
    }
    Ok(())
}

// Other programs running as this user may have changed a stored credential.
// Enforce the single-line format again before any bytes reach the caller.
fn copy_password(bytes: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    validate_password(std::str::from_utf8(bytes).map_err(|_| PASSWORD)?)?;
    Ok(Zeroizing::new(bytes.to_vec()))
}

pub(crate) fn set(key: &str, password: &str) -> Result<(), String> {
    validate_key(key)?;
    validate_password(password)?;
    platform::set(key, password.as_bytes())
}

pub(crate) fn get(key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
    validate_key(key)?;
    platform::get(key)
}

pub(crate) fn remove(key: &str) -> Result<(), String> {
    validate_key(key)?;
    platform::remove(key)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};

    type Ref = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const NOT_FOUND: i32 = -25300;
    const DUPLICATE: i32 = -25299;

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: Ref;
        static kSecClassGenericPassword: Ref;
        static kSecAttrService: Ref;
        static kSecAttrAccount: Ref;
        static kSecReturnData: Ref;
        static kSecValueData: Ref;
        fn SecItemAdd(attributes: Ref, result: *mut Ref) -> i32;
        fn SecItemUpdate(query: Ref, attributes: Ref) -> i32;
        fn SecItemCopyMatching(query: Ref, result: *mut Ref) -> i32;
        fn SecItemDelete(query: Ref) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: Ref;
        static kCFAllocatorNull: Ref;
        // Opaque callback tables, referenced solely by address.
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFDictionaryCreate(
            alloc: Ref,
            keys: *const Ref,
            values: *const Ref,
            count: isize,
            key_callbacks: Ref,
            value_callbacks: Ref,
        ) -> Ref;
        fn CFStringCreateWithBytes(
            alloc: Ref,
            bytes: *const u8,
            len: isize,
            encoding: u32,
            external: u8,
        ) -> Ref;
        fn CFDataCreateWithBytesNoCopy(
            alloc: Ref,
            bytes: *const u8,
            len: isize,
            deallocator: Ref,
        ) -> Ref;
        fn CFDataGetLength(data: Ref) -> isize;
        fn CFDataGetBytePtr(data: Ref) -> *const u8;
        fn CFDataGetTypeID() -> usize;
        fn CFGetTypeID(value: Ref) -> usize;
        fn CFRelease(value: Ref);
    }

    // Own one +1 reference from a Core Foundation Create or Copy function.
    struct Owned(Ref);
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0) }
        }
    }

    impl Owned {
        unsafe fn take(value: Ref) -> Result<Self, String> {
            if value.is_null() {
                return Err(STORAGE.into());
            }
            Ok(Self(value))
        }

        fn string(value: &str) -> Result<Self, String> {
            unsafe {
                Self::take(CFStringCreateWithBytes(
                    null(),
                    value.as_ptr(),
                    value.len() as isize,
                    UTF8,
                    0,
                ))
            }
        }
    }

    // All entries are live CF objects. The standard callbacks retain them for
    // the lifetime of the dictionary, including the service and account strings.
    unsafe fn dict<const N: usize>(entries: [(Ref, Ref); N]) -> Result<Owned, String> {
        let keys = entries.map(|(key, _)| key);
        let values = entries.map(|(_, value)| value);
        Owned::take(CFDictionaryCreate(
            null(),
            keys.as_ptr(),
            values.as_ptr(),
            N as isize,
            (&raw const kCFTypeDictionaryKeyCallBacks).cast(),
            (&raw const kCFTypeDictionaryValueCallBacks).cast(),
        ))
    }

    struct Account {
        service: Owned,
        key: Owned,
    }
    impl Account {
        fn new(key: &str) -> Result<Self, String> {
            Ok(Self {
                service: Owned::string(SERVICE)?,
                key: Owned::string(key)?,
            })
        }

        fn query(&self, extra: Option<(Ref, Ref)>) -> Result<Owned, String> {
            unsafe {
                let class = (kSecClass, kSecClassGenericPassword);
                let service = (kSecAttrService, self.service.0);
                let account = (kSecAttrAccount, self.key.0);
                match extra {
                    Some(item) => dict([class, service, account, item]),
                    None => dict([class, service, account]),
                }
            }
        }
    }

    fn status(code: i32) -> Result<bool, String> {
        match code {
            0 => Ok(true),
            NOT_FOUND => Ok(false),
            -128 => Err("Доступ к связке ключей отменён.".into()),
            _ => Err(STORAGE.into()),
        }
    }

    pub(super) fn set(key: &str, bytes: &[u8]) -> Result<(), String> {
        let account = Account::new(key)?;
        // Borrow the caller's bytes for the synchronous Security calls. The
        // dictionaries and CFData are released before this borrow ends.
        unsafe {
            let data = Owned::take(CFDataCreateWithBytesNoCopy(
                null(),
                bytes.as_ptr(),
                bytes.len() as isize,
                kCFAllocatorNull,
            ))?;
            let value = (kSecValueData, data.0);
            let attributes = account.query(Some(value))?;
            let mut result = SecItemAdd(attributes.0, null_mut());
            if result == DUPLICATE {
                let query = account.query(None)?;
                let update = dict([value])?;
                result = SecItemUpdate(query.0, update.0);
            }
            if !status(result)? {
                return Err(STORAGE.into());
            }
            Ok(())
        }
    }

    pub(super) fn get(key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        unsafe {
            let query = Account::new(key)?.query(Some((kSecReturnData, kCFBooleanTrue)))?;
            let mut value = null();
            if !status(SecItemCopyMatching(query.0, &mut value))? {
                return Ok(None);
            }
            let data = Owned::take(value)?;
            if CFGetTypeID(data.0) != CFDataGetTypeID() {
                return Err(STORAGE.into());
            }
            let len = CFDataGetLength(data.0);
            let ptr = CFDataGetBytePtr(data.0);
            if !(1..=255).contains(&len) || ptr.is_null() {
                return Err(PASSWORD.into());
            }
            // CFData is immutable. Copy once into a zeroizing buffer and
            // release the system's retained data object immediately after.
            copy_password(std::slice::from_raw_parts(ptr, len as usize)).map(Some)
        }
    }

    pub(super) fn remove(key: &str) -> Result<(), String> {
        let query = Account::new(key)?.query(None)?;
        unsafe { status(SecItemDelete(query.0)).map(|_| ()) }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND, FILETIME};
    use zeroize::Zeroize;

    const GENERIC: u32 = 1;
    const LOCAL_MACHINE: u32 = 2;

    // CREDENTIALW from wincred.h. Only generic, per-user, non-roaming items.
    #[repr(C)]
    #[derive(Default)]
    struct Credential {
        flags: u32,
        kind: u32,
        target: *mut u16,
        comment: *mut u16,
        last_written: FILETIME,
        size: u32,
        blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut c_void,
        alias: *mut u16,
        username: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredWriteW(credential: *const Credential, flags: u32) -> i32;
        fn CredReadW(target: *const u16, kind: u32, flags: u32, out: *mut *mut Credential) -> i32;
        fn CredDeleteW(target: *const u16, kind: u32, flags: u32) -> i32;
        fn CredFree(buffer: *const c_void);
    }

    fn target(key: &str) -> Vec<u16> {
        format!("{SERVICE}/{key}")
            .encode_utf16()
            .chain([0])
            .collect()
    }

    pub(super) fn set(key: &str, bytes: &[u8]) -> Result<(), String> {
        let mut name = target(key);
        let mut secret = Zeroizing::new(bytes.to_vec());
        let record = Credential {
            kind: GENERIC,
            target: name.as_mut_ptr(),
            size: secret.len() as u32,
            blob: secret.as_mut_ptr(),
            persist: LOCAL_MACHINE,
            ..Credential::default()
        };
        // Both buffers outlive the synchronous CredWriteW call.
        if unsafe { CredWriteW(&record, 0) } == 0 {
            return Err(STORAGE.into());
        }
        Ok(())
    }

    struct Record(*mut Credential);
    impl Drop for Record {
        fn drop(&mut self) {
            // CredReadW allocates a single writable buffer for this result.
            unsafe {
                let entry = &*self.0;
                if !entry.blob.is_null() && entry.size > 0 {
                    std::slice::from_raw_parts_mut(entry.blob, entry.size as usize).zeroize();
                }
                CredFree(self.0.cast());
            }
        }
    }

    fn read(key: &str) -> Result<Option<Record>, String> {
        let name = target(key);
        let mut out = null_mut();
        if unsafe { CredReadW(name.as_ptr(), GENERIC, 0, &mut out) } == 0 {
            return if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                Ok(None)
            } else {
                Err(STORAGE.into())
            };
        }
        if out.is_null() {
            return Err(STORAGE.into());
        }
        Ok(Some(Record(out)))
    }

    pub(super) fn get(key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let Some(record) = read(key)? else {
            return Ok(None);
        };
        // The Record guard keeps the blob alive through the copy.
        unsafe {
            let entry = &*record.0;
            if entry.blob.is_null() || !(1..=255).contains(&entry.size) {
                return Err(PASSWORD.into());
            }
            copy_password(std::slice::from_raw_parts(entry.blob, entry.size as usize)).map(Some)
        }
    }

    pub(super) fn remove(key: &str) -> Result<(), String> {
        let name = target(key);
        unsafe {
            if CredDeleteW(name.as_ptr(), GENERIC, 0) == 0 && GetLastError() != ERROR_NOT_FOUND {
                return Err(STORAGE.into());
            }
        }
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;
    const UNSUPPORTED: &str = "Сохранение пароля sudo доступно на macOS и Windows.";
    pub(super) fn set(_: &str, _: &[u8]) -> Result<(), String> {
        Err(UNSUPPORTED.into())
    }
    pub(super) fn get(_: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        Err(UNSUPPORTED.into())
    }
    pub(super) fn remove(_: &str) -> Result<(), String> {
        Err(UNSUPPORTED.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_lowercase_hex_identifiers() {
        assert!(validate_key(&"0123456789abcdef".repeat(4)).is_ok());
        for key in [
            "a".repeat(63),
            "b".repeat(65),
            "E".repeat(64),
            "/".repeat(64),
        ] {
            assert!(validate_key(&key).is_err());
        }
    }

    #[test]
    fn input_and_stored_data_follow_the_same_single_line_contract() {
        assert!(validate_password(&"я".repeat(127)).is_ok());
        assert!(validate_password(&"я".repeat(128)).is_err());
        assert!(copy_password(&[b'x'; 255]).is_ok());
        for input in ["", "a\0b", "a\nb", "a\rb", "a\tb", "a\u{85}b"] {
            assert!(validate_password(input).is_err());
            assert!(copy_password(input.as_bytes()).is_err());
        }
        assert!(copy_password(&[0xff]).is_err());
    }
}
