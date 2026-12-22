//! Local desktop only. File snapshots, command text and output do not go
//! through chat, device sync, Codex or the project database.
use crate::{err, Activity, Result, Store};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{File, Metadata};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, Manager, State};

const BAD: &str = "Путь недоступен. Выбери обычный файл или папку внутри проекта.";
const CONFLICT: &str = "Файл изменился на диске. Скопируй свои правки и открой новую версию.";
const LARGE: &str = "Редактор открывает файлы до 1 МБ.";
const BINARY: &str = "Редактор поддерживает только текст UTF-8.";
const LIMIT: usize = 1024 * 1024;
const PREVIEW_CSS: usize = 512 * 1024;
const PREVIEW_RASTER: usize = 3 * 1024 * 1024;
const MAX_ENTRIES: usize = 2000;
const MAX_OUTPUT: usize = 256 * 1024;

fn valid(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && !name.eq_ignore_ascii_case(".git")
        && !name.ends_with(['.', ' '])
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn ordinary(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    !meta.is_symlink() && (meta.is_file() || meta.is_dir())
}

// Keep directories pinned for the whole operation, including the final rename.
struct Dir {
    path: PathBuf,
    #[cfg(unix)]
    fd: File,
    #[cfg(windows)]
    _parents: Vec<File>,
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    fn relative(parent: &File, name: &str, flags: i32) -> io::Result<File> {
        let n = CString::new(name)?;
        // SAFETY: name is a single component and parent is held open throughout.
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                n.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600u32,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor owned by this File.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    impl Dir {
        pub(super) fn open(root: &Path, path: &str) -> io::Result<Self> {
            let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW;
            let mut fd = File::options().read(true).custom_flags(flags).open(root)?;
            if !path.is_empty() {
                for part in path.split('/') {
                    fd = relative(&fd, part, flags | libc::O_RDONLY)?;
                }
            }
            Ok(Self {
                path: root.join(path),
                fd,
            })
        }
        pub(super) fn unchanged(&self) -> bool {
            let (Ok(a), Ok(b)) = (self.fd.metadata(), self.path.symlink_metadata()) else {
                return false;
            };
            a.dev() == b.dev() && a.ino() == b.ino()
        }
        pub(super) fn file(&self, name: &str, new: bool) -> io::Result<File> {
            let flags = if new {
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL
            } else {
                libc::O_RDONLY | libc::O_NONBLOCK
            };
            let file = relative(&self.fd, name, flags)?;
            let info = file.metadata()?;
            if !info.is_file() || info.nlink() != 1 {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            Ok(file)
        }
        pub(super) fn rename(&self, from: &str, to: Option<&str>) -> io::Result<()> {
            let from = CString::new(from)?;
            let fd = self.fd.as_raw_fd();
            // SAFETY: both single-component names stay alive for each call and the
            // descriptor belongs to the validated parent, even if its path moves.
            let rc = if let Some(target) = to {
                let to = CString::new(target)?;
                unsafe { libc::renameat(fd, from.as_ptr(), fd, to.as_ptr()) }
            } else {
                unsafe { libc::unlinkat(fd, from.as_ptr(), 0) }
            };
            if rc < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
    pub(super) fn writable(meta: &Metadata) -> bool {
        // Never install someone else's ownership or special mode bits on new bytes.
        meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o7200 == 0o200
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;
    impl Dir {
        pub(super) fn open(root: &Path, relative: &str) -> io::Result<Self> {
            let mut path = root.to_path_buf();
            let mut parents = Vec::new();
            for component in
                std::iter::once("").chain(relative.split('/').filter(|s| !s.is_empty()))
            {
                if !component.is_empty() {
                    path.push(component);
                }
                let handle = File::options()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&path)?;
                let meta = handle.metadata()?;
                if !meta.is_dir() || !ordinary(&meta) || path.canonicalize()? != path {
                    return Err(io::ErrorKind::InvalidInput.into());
                }
                parents.push(handle);
            }
            Ok(Self {
                path,
                _parents: parents,
            })
        }
        pub(super) fn unchanged(&self) -> bool {
            true
        }
        pub(super) fn file(&self, name: &str, new: bool) -> io::Result<File> {
            let file = File::options()
                .read(!new)
                .write(new)
                .create_new(new)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(self.path.join(name))?;
            let meta = file.metadata()?;
            let mut info = BY_HANDLE_FILE_INFORMATION::default();
            // SAFETY: file is open and info is an initialized output buffer.
            if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
                || !meta.is_file()
                || !ordinary(&meta)
                || info.nNumberOfLinks != 1
            {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            Ok(file)
        }
        pub(super) fn rename(&self, from: &str, to: Option<&str>) -> io::Result<()> {
            match to {
                Some(to) => std::fs::rename(self.path.join(from), self.path.join(to)),
                None => std::fs::remove_file(self.path.join(from)),
            }
        }
    }
    pub(super) fn writable(meta: &Metadata) -> bool {
        !meta.permissions().readonly()
    }
}

impl Dir {
    fn checked(root: &Path, path: &str) -> Result<Self> {
        if path.len() > 4096
            || (!path.is_empty() && (!path.split('/').all(valid) || path.split('/').count() > 80))
        {
            return Err(BAD.into());
        }
        let dir = Self::open(root, path).map_err(|_| BAD)?;
        dir.verify()?;
        Ok(dir)
    }
    fn verify(&self) -> Result<()> {
        if !self.unchanged() || self.path.canonicalize().map_err(|_| BAD)? != self.path {
            return Err(BAD.into());
        }
        Ok(())
    }
    fn list(&self) -> Result<Value> {
        let mut files = vec![];
        let mut truncated = false;
        for (i, entry) in self.path.read_dir().map_err(err)?.enumerate() {
            if i >= MAX_ENTRIES {
                truncated = true;
                break;
            }
            let entry = entry.map_err(err)?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !valid(&name) {
                continue;
            }
            if let Ok(meta) = entry.path().symlink_metadata() {
                if ordinary(&meta) {
                    files.push(json!({"name":name, "dir":meta.is_dir(), "size":meta.len()}));
                }
            }
        }
        self.verify()?;
        Ok(json!({"files":files, "truncated":truncated,
            "shell":if cfg!(windows) { "PowerShell" } else if cfg!(target_os="macos") { "zsh" } else { "sh" }}))
    }
    fn bytes(&self, name: &str, limit: usize, too_large: &str) -> Result<(Vec<u8>, Metadata)> {
        let file = self.file(name, false).map_err(|_| BAD)?;
        let meta = file.metadata().map_err(err)?;
        if meta.len() > limit as u64 {
            return Err(too_large.into());
        }
        let mut bytes = vec![];
        file.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(err)?;
        if bytes.len() > limit {
            return Err(too_large.into());
        }
        self.verify()?;
        Ok((bytes, meta))
    }
    fn read(&self, name: &str) -> Result<(String, Metadata)> {
        let (bytes, meta) = self.bytes(name, LIMIT, LARGE)?;
        Ok((Self::utf8(bytes)?, meta))
    }
    fn utf8(bytes: Vec<u8>) -> Result<String> {
        if bytes.contains(&0) {
            return Err(BINARY.into());
        }
        String::from_utf8(bytes).map_err(|_| BINARY.into())
    }
    fn preview(&self, name: &str) -> Result<Value> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use image::{ImageFormat, ImageReader};

        const INVALID: &str = "Для просмотра нужны изображения PNG, JPEG, WebP или GIF.";
        let ext = Path::new(name).extension().ok_or(INVALID)?;
        if ext.eq_ignore_ascii_case("css") {
            let (bytes, _) = self.bytes(name, PREVIEW_CSS, "Для просмотра нужен CSS до 512 КБ.")?;
            let css = Self::utf8(bytes)?;
            return Ok(
                json!({"mime":"text/css", "text":css.strip_prefix('\u{feff}').unwrap_or(&css)}),
            );
        }
        let format = ImageFormat::from_extension(ext).ok_or(INVALID)?;
        if !matches!(
            format,
            ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif
        ) {
            return Err(INVALID.into());
        }
        let (bytes, _) = self.bytes(
            name,
            PREVIEW_RASTER,
            "Для просмотра нужно изображение до 3 МБ.",
        )?;
        if image::guess_format(&bytes).ok() != Some(format) {
            return Err(INVALID.into());
        }
        // Check the header without decoding a full image or losing animation.
        let (width, height) = ImageReader::with_format(io::Cursor::new(&bytes), format)
            .into_dimensions()
            .map_err(|_| INVALID)?;
        if width == 0
            || height == 0
            || width.max(height) > 16384
            || u64::from(width) * u64::from(height) > 25_000_000
        {
            return Err(INVALID.into());
        }
        let mime = format.to_mime_type();
        Ok(json!({"mime":mime, "data":format!("data:{mime};base64,{}", STANDARD.encode(bytes))}))
    }
    fn write(&self, name: &str, original: &str, text: &str, meta: &Metadata) -> Result<()> {
        use crypto_box::aead::{rand_core::RngCore, OsRng};
        if text.len() > LIMIT {
            return Err(LARGE.into());
        }
        if text.contains('\0') {
            return Err(BINARY.into());
        }
        let tmp = format!(".herness-{:016x}.tmp", OsRng.next_u64());
        let mut file = self.file(&tmp, true).map_err(err)?;
        let result = (|| {
            file.write_all(text.as_bytes()).map_err(err)?;
            file.set_permissions(meta.permissions()).map_err(err)?;
            file.sync_all().map_err(err)?;
            drop(file);
            let (current, now) = self.read(name)?;
            if original != current
                || !platform::writable(&now)
                || meta.permissions() != now.permissions()
            {
                return Err(CONFLICT.into());
            }
            self.rename(&tmp, Some(name)).map_err(err)
        })();
        if result.is_err() {
            let _ = self.rename(&tmp, None);
        }
        result
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Action {
    Index,
    List {
        path: String,
    },
    Read {
        path: String,
    },
    Preview {
        path: String,
    },
    Save {
        path: String,
        version: String,
        text: String,
    },
}

fn digest(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// Build the quick-open list only on demand. Visit shallow folders first.
// Apply the same pinned-directory checks as the explorer, without reading files.
fn quick_paths(root: &Path) -> Result<Value> {
    use std::collections::VecDeque;
    let mut pending = VecDeque::from([String::new()]);
    let mut paths = Vec::new();
    let mut truncated = false;
    let mut remaining = 20_000usize;
    let mut bytes = 0;
    let start = Instant::now();
    'outer: while let Some(path) = pending.pop_front() {
        if start.elapsed() > Duration::from_secs(2) || remaining == 0 || bytes > 2_000_000 {
            truncated = true;
            break;
        }
        let listing = match Dir::checked(root, &path).and_then(|d| d.list()) {
            Ok(items) => items,
            Err(e) if path.is_empty() => return Err(e),
            Err(_) => {
                truncated = true;
                continue;
            }
        };
        truncated |= listing["truncated"] == true;
        for entry in listing["files"].as_array().into_iter().flatten() {
            if remaining == 0 || bytes > 2_000_000 {
                truncated = true;
                break 'outer;
            }
            remaining -= 1;
            let Some(name) = entry["name"].as_str() else {
                continue;
            };
            let next = if path.is_empty() {
                name.to_owned()
            } else {
                format!("{path}/{name}")
            };
            bytes += next.len();
            if entry["dir"] == true {
                if !matches!(
                    name,
                    "node_modules"
                        | "target"
                        | ".venv"
                        | ".tools"
                        | ".next"
                        | ".dart_tool"
                        | "__pycache__"
                ) {
                    pending.push_back(next);
                }
            } else {
                paths.push(next);
            }
        }
    }
    Ok(json!({"paths": paths, "truncated": truncated}))
}

fn files(root: &Path, action: Action) -> Result<Value> {
    let preview = matches!(action, Action::Preview { .. });
    let (path, save) = match action {
        Action::Index => return quick_paths(root),
        Action::List { path } => return Dir::checked(root, &path)?.list(),
        Action::Read { path } | Action::Preview { path } => (path, None),
        Action::Save {
            path,
            version,
            text,
        } => (path, Some((version, text))),
    };
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", &path));
    if !valid(name) || path.starts_with('/') {
        return Err(BAD.into());
    }
    let dir = Dir::checked(root, parent)?;
    if preview {
        return dir.preview(name);
    }
    let (raw, meta) = dir.read(name)?;
    let bom = if raw.starts_with('\u{feff}') {
        "\u{feff}"
    } else {
        ""
    };
    let s = raw.strip_prefix(bom).unwrap();
    let crlf = s.contains("\r\n");
    let text = s.replace("\r\n", "\n");
    let mixed = text.contains('\r') || (crlf && s.replace("\r\n", "").contains('\n'));
    let writable = platform::writable(&meta) && !mixed;
    if let Some((version, new)) = save {
        if version != digest(&raw) {
            return Err(CONFLICT.into());
        }
        if !writable || new.contains('\r') {
            return Err("Файл открыт только для чтения.".into());
        }
        let updated = if crlf { new.replace('\n', "\r\n") } else { new };
        let updated = format!("{bom}{updated}");
        dir.write(name, &raw, &updated, &meta)?;
        return Ok(json!({"version":digest(&updated)}));
    }
    Ok(
        json!({"text":text, "version":digest(&raw), "writable":writable,
        "eol":if mixed { "Смешанные" } else if crlf { "CRLF" } else { "LF" }}),
    )
}

#[tauri::command]
pub(crate) async fn workbench_files(
    app: tauri::AppHandle,
    cwd: String,
    action: Action,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let activity = app.state::<Activity>();
        let _local = activity.local_permission()?;
        app.state::<Store>().check(&cwd)?;
        files(Path::new(&cwd), action)
    })
    .await
    .map_err(err)?
}

// Never send paths or buffers to the host to guard the native close button.
#[derive(Default)]
pub(crate) struct DraftGuard(pub(crate) AtomicBool);

#[tauri::command]
pub(crate) fn editor_dirty(guard: State<DraftGuard>, dirty: bool) {
    guard.0.store(dirty, Ordering::Release);
}

// Commands run in a fresh, noninteractive user shell. The selected folder
// sets the initial working directory only. This is intentionally not a sandbox.
#[derive(Default)]
pub(crate) struct Shell(Mutex<Option<(String, Arc<AtomicBool>)>>);
impl Shell {
    pub(crate) fn running(&self) -> bool {
        self.0.lock().is_ok_and(|s| s.is_some())
    }
    fn begin(&self, id: String) -> Result<Arc<AtomicBool>> {
        let mut current = self.0.lock().map_err(err)?;
        if current.is_some() {
            return Err("Дождись завершения текущей команды.".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *current = Some((id, cancel.clone()));
        Ok(cancel)
    }
    fn stop(&self, id: &str) -> Result<()> {
        if let Some((_, cancel)) = self
            .0
            .lock()
            .map_err(err)?
            .as_ref()
            .filter(|(k, _)| k == id)
        {
            cancel.store(true, Ordering::Release);
        }
        Ok(())
    }
}

#[cfg(windows)]
fn system32(binary: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let mut cmd = Command::new(PathBuf::from(root).join("System32").join(binary));
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

fn shell(command: &str) -> Command {
    #[cfg(windows)]
    {
        let mut cmd = system32(r"WindowsPowerShell\v1.0\powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); {command}"
            ));
        cmd
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let mut cmd = Command::new("/bin/zsh");
            cmd.arg("-f");
            let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into());
            cmd.env("PATH", format!("{path}:/opt/homebrew/bin:/usr/local/bin"));
            cmd
        };
        #[cfg(not(target_os = "macos"))]
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c").arg(command).process_group(0);
        cmd
    }
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        // SAFETY: this live child's process group was created by shell().
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    let _ = system32("taskkill.exe")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

fn drain(mut pipe: impl Read + Send + 'static, tx: mpsc::SyncSender<Vec<u8>>) {
    std::thread::spawn(move || {
        let mut buffer = [0; 8192];
        loop {
            match pipe.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(buffer[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

fn execute(
    dir: &Dir,
    command: &str,
    cancel: &AtomicBool,
    timeout: Duration,
    mut emit: impl FnMut(&str),
) -> Result<Value> {
    if command.trim().is_empty() || command.len() > 16384 || command.contains('\0') {
        return Err("Нужна команда длиной до 16 КБ.".into());
    }
    let started = Instant::now();
    if cancel.load(Ordering::Acquire) {
        return Err("Команда отменена.".into());
    }
    dir.verify()?;
    let mut child = shell(command)
        .current_dir(&dir.path)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    let (tx, rx) = mpsc::sync_channel(16);
    drain(child.stdout.take().unwrap(), tx.clone());
    drain(child.stderr.take().unwrap(), tx);
    let mut output = Vec::new();
    let mut last = Instant::now();
    let mut flushed = 0;
    let mut closed = false;
    let mut finished = None;
    let mut code = None;
    let mut reason = "done";
    loop {
        if finished.is_none() {
            if cancel.load(Ordering::Acquire) || started.elapsed() > timeout {
                reason = if cancel.load(Ordering::Acquire) {
                    "stopped"
                } else {
                    "timeout"
                };
                terminate(&mut child);
                finished = Some(Instant::now());
            } else {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        code = status.code();
                        finished = Some(Instant::now());
                    }
                    Ok(None) => {}
                    Err(e) => {
                        terminate(&mut child);
                        return Err(err(e));
                    }
                }
            }
        }
        if let Some(at) = finished {
            // A background job can inherit a pipe. Never wait for that job here.
            if closed || at.elapsed() > Duration::from_secs(1) {
                break;
            }
        }
        let tick = Duration::from_millis(25);
        if closed {
            std::thread::sleep(tick);
            continue;
        }
        match rx.recv_timeout(tick) {
            Ok(bytes) => {
                let left = MAX_OUTPUT - output.len();
                output.extend_from_slice(&bytes[..bytes.len().min(left)]);
                if bytes.len() > left {
                    if finished.is_none() {
                        terminate(&mut child);
                    }
                    reason = "limit";
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => closed = true,
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
        if flushed < output.len() && last.elapsed() > Duration::from_millis(80) {
            let text = String::from_utf8_lossy(&output[flushed..]);
            emit(&text);
            flushed = output.len();
            last = Instant::now();
        }
    }
    Ok(
        json!({"code":code,"reason":reason,"output":String::from_utf8_lossy(&output),
        "duration":started.elapsed().as_millis()}),
    )
}

#[tauri::command]
pub(crate) async fn workbench_run(
    app: tauri::AppHandle,
    cwd: String,
    path: String,
    command: String,
    id: String,
    events: Channel<String>,
) -> Result<Value> {
    let state = app.state::<Shell>();
    let activity = app.state::<Activity>();
    let _local = activity.local_permission()?;
    app.state::<Store>().check(&cwd)?;
    let cancel = state.begin(id)?;
    // The local press is now accepted. Do not block unrelated agent launches
    // or the manual editor while a long command is running.
    drop(_local);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let dir = Dir::checked(Path::new(&cwd), &path)?;
        execute(&dir, &command, &cancel, Duration::from_secs(300), |text| {
            let _ = events.send(text.to_owned());
        })
    })
    .await;
    *state.0.lock().map_err(err)? = None;
    result.map_err(err)?
}

#[tauri::command]
pub(crate) fn workbench_stop(shell: State<Shell>, id: String) -> Result<()> {
    shell.stop(&id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Project(PathBuf);
    impl Project {
        fn new() -> Self {
            use crypto_box::aead::{rand_core::RngCore, OsRng};
            let root = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("herness-edit-{:016x}", OsRng.next_u64()));
            fs::create_dir(&root).unwrap();
            fs::create_dir(root.join("src")).unwrap();
            Self(root)
        }
        fn read(&self, path: &str) -> Result<Value> {
            files(&self.0, Action::Read { path: path.into() })
        }
        fn preview(&self, path: &str) -> Result<Value> {
            let action = serde_json::from_value(json!({"op":"preview", "path":path})).unwrap();
            files(&self.0, action)
        }
        fn save(&self, path: &str, version: &str, text: &str) -> Result<Value> {
            files(
                &self.0,
                Action::Save {
                    path: path.into(),
                    version: version.into(),
                    text: text.into(),
                },
            )
        }
    }
    impl Drop for Project {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn preview_reads_only_local_stylesheets_and_matching_rasters() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use image::{DynamicImage, ImageFormat};

        let p = Project::new();
        let sheet = "src/Цвета.CSS";
        fs::write(p.0.join(sheet), "\u{feff}/* Тема */\nbody { color: green }").unwrap();
        assert_eq!(
            p.preview(sheet).unwrap(),
            json!({"mime":"text/css", "text":"/* Тема */\nbody { color: green }"})
        );
        for (ext, format, mime) in [
            ("PNG", ImageFormat::Png, "image/png"),
            ("jpg", ImageFormat::Jpeg, "image/jpeg"),
            ("gif", ImageFormat::Gif, "image/gif"),
            ("webp", ImageFormat::WebP, "image/webp"),
        ] {
            let mut buffer = io::Cursor::new(Vec::new());
            DynamicImage::new_rgb8(5, 3)
                .write_to(&mut buffer, format)
                .unwrap();
            let bytes = buffer.into_inner();
            let file = format!("src/logo.{ext}");
            fs::write(p.0.join(&file), &bytes).unwrap();
            let data = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
            assert_eq!(p.preview(&file).unwrap(), json!({"mime":mime, "data":data}));
            if format != ImageFormat::Png {
                fs::write(p.0.join("wrong.png"), &bytes).unwrap();
                assert!(p.preview("wrong.png").is_err());
            }
        }
    }

    #[test]
    fn preview_rejects_invalid_assets_and_limits_size() {
        let p = Project::new();
        for file in ["logo.svg", "page.html", ".env", "fake.png"] {
            fs::write(p.0.join(file), "<svg/>").unwrap();
            assert!(p.preview(file).is_err());
        }
        for bytes in [vec![0xff], vec![0], vec![b' '; PREVIEW_CSS + 1]] {
            fs::write(p.0.join("style.css"), bytes).unwrap();
            assert!(p.preview("style.css").is_err());
        }
        let mut bytes = io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 1)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let mut bytes = bytes.into_inner();
        fs::write(p.0.join("pic.png"), &bytes[..8]).unwrap();
        assert!(p.preview("pic.png").is_err());
        bytes.resize(PREVIEW_RASTER + 1, 0);
        fs::write(p.0.join("pic.png"), bytes).unwrap();
        assert!(p.preview("pic.png").is_err());

        fs::write(p.0.join("src/main.css"), "body{}").unwrap();
        for bad in [
            "/src/main.css",
            "src/../src/main.css",
            "src//main.css",
            "src\\main.css",
        ] {
            assert!(p.preview(bad).is_err());
        }
        #[cfg(unix)]
        {
            let css = p.0.join("src/main.css");
            std::os::unix::fs::symlink(&css, p.0.join("link.css")).unwrap();
            assert!(p.preview("link.css").is_err());
            fs::hard_link(&css, p.0.join("copy.css")).unwrap();
            assert!(p.preview("copy.css").is_err());
        }
    }

    #[test]
    fn quick_open_lists_names_only_and_skips_generated_and_linked_subtrees() {
        let p = Project::new();
        fs::write(p.0.join("src/main.rs"), "local-only text").unwrap();
        for folder in ["node_modules", ".git", "target"] {
            fs::create_dir(p.0.join(folder)).unwrap();
            fs::write(p.0.join(folder).join("other"), "ignored").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(p.0.join("src"), p.0.join("link")).unwrap();
        let data = files(&p.0, Action::Index).unwrap();
        assert_eq!(data, json!({"paths":["src/main.rs"],"truncated":false}));
    }

    #[test]
    fn versioned_save_keeps_encoding_and_respects_concurrent_edits() {
        let p = Project::new();
        let name = "src/Файл 1.md";
        let target = p.0.join(name);
        fs::write(&target, "\u{feff}текст\r\n").unwrap();
        let old = p.read(name).unwrap();
        assert_eq!(old["text"], "текст\n");
        assert_eq!(old["eol"], "CRLF");
        let saved = p
            .save(name, old["version"].as_str().unwrap(), "тест\n")
            .unwrap();
        assert_eq!(saved["version"], p.read(name).unwrap()["version"]);
        assert_eq!(fs::read_to_string(&target).unwrap(), "\u{feff}тест\r\n");
        fs::write(&target, "other edit").unwrap();
        assert_eq!(
            p.save(name, saved["version"].as_str().unwrap(), "overwrite")
                .unwrap_err(),
            CONFLICT
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "other edit");
        let dir = Dir::checked(&p.0, "src").unwrap();
        assert_eq!(
            dir.write("Файл 1.md", "stale", "oops", &target.metadata().unwrap())
                .unwrap_err(),
            CONFLICT
        );
        assert_eq!(fs::read_dir(p.0.join("src")).unwrap().count(), 1);
    }

    #[test]
    fn listing_and_content_limits() {
        let p = Project::new();
        fs::create_dir(p.0.join(".git")).unwrap();
        let list = files(
            &p.0,
            Action::List {
                path: String::new(),
            },
        )
        .unwrap();
        assert_eq!(list["files"].as_array().unwrap().len(), 1);
        assert_eq!(list["files"][0]["name"], "src");
        for bad in [
            "../src",
            "..",
            "/foo",
            "//src",
            "src/.",
            ".Git",
            "C:/file",
            "src\\file",
            "a::b",
            "a\n",
            "a/../src",
        ] {
            assert!(Dir::checked(&p.0, bad).is_err());
            assert!(p.read(bad).is_err());
        }
        let path = p.0.join("file");
        fs::write(&path, "a\nb\r\n").unwrap();
        assert_eq!(p.read("file").unwrap()["writable"], false);
        fs::write(&path, [0u8, 1, 2]).unwrap();
        assert_eq!(p.read("file").unwrap_err(), BINARY);
        fs::write(&path, vec![42u8; LIMIT + 1]).unwrap();
        assert_eq!(p.read("file").unwrap_err(), LARGE);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_links_and_keeps_executable_mode() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let p = Project::new();
        let other = Project::new();
        let out = other.0.join("file");
        fs::write(&out, "outside").unwrap();
        symlink(&other.0, p.0.join("dir")).unwrap();
        symlink(&out, p.0.join("file")).unwrap();
        fs::hard_link(&out, p.0.join("hard")).unwrap();
        for path in ["dir/file", "file", "hard"] {
            assert!(p.read(path).is_err());
            assert!(p.save(path, &digest("outside"), "oops").is_err());
        }
        assert_eq!(fs::read_to_string(&out).unwrap(), "outside");
        let path = p.0.join("go");
        fs::write(&path, "one").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
        p.save("go", &digest("one"), "two").unwrap();
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o750);
    }

    #[test]
    fn stop_is_bound_to_the_current_command() {
        let shell = Shell::default();
        let flag = shell.begin("id".into()).unwrap();
        assert!(shell.running());
        assert!(shell.begin("next".into()).is_err());
        shell.stop("other").unwrap();
        assert!(!flag.load(Ordering::Acquire));
        shell.stop("id").unwrap();
        assert!(flag.load(Ordering::Acquire));
    }

    #[cfg(unix)]
    #[test]
    fn command_stream_status_timeout_and_cancellation() {
        let p = Project::new();
        let dir = Dir::checked(&p.0, "src").unwrap();
        fs::write(dir.path.join("part"), "hello").unwrap();
        let stop = AtomicBool::new(false);
        let mut events = String::new();
        let output = execute(
            &dir,
            "cat part; sleep 0.3; echo world >&2; exit 7",
            &stop,
            Duration::from_secs(3),
            |s| events.push_str(s),
        )
        .unwrap();
        assert!(events.contains("hello"));
        assert_eq!(output["code"], 7);
        assert!(output["output"].as_str().unwrap().contains("world"));
        let timeout = execute(&dir, "sleep 12", &stop, Duration::from_millis(100), |_| {}).unwrap();
        assert_eq!(timeout["reason"], "timeout");
        let cancel = execute(
            &dir,
            "echo started; sleep 12",
            &stop,
            Duration::from_secs(3),
            |_| stop.store(true, Ordering::Release),
        )
        .unwrap();
        assert_eq!(cancel["reason"], "stopped");
        assert!(cancel["duration"].as_u64().unwrap() < 2000);
    }
}
