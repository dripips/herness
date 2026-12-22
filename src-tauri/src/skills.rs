//! Project-local installation of reviewed, compiled-in text. Neither the file
//! name nor the bytes written are supplied by the webview.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{File, Metadata};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

macro_rules! bundled {
    ($($id:literal),+ $(,)?) => {
        &[$(($id, include_str!(concat!("skills/", $id, "/SKILL.md")))),+]
    };
}
const BUNDLES: &[(&str, &str)] = bundled!(
    "herness-debug",
    "herness-regression",
    "herness-api-contract",
    "herness-ui-layout",
    "herness-code-review",
    "herness-db-migration",
    "herness-payment-retry",
    "herness-accessibility",
);
const CONFLICT: &str = "Путь занят или изменился. Обнови каталог навыков.";
const INVALID: &str = "Навык или его версия изменились. Обнови каталог навыков.";

fn digest(body: &str) -> String {
    Sha256::digest(body.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn relative(id: &str) -> String {
    format!(".agents/skills/{id}/SKILL.md")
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
    !meta.is_symlink()
}

// Each Unix component is opened relative to its already verified parent.
// Never adopt an existing skill directory on install, even if it is empty.
#[cfg(unix)]
fn skill_file(root: &Path, id: &str, create: bool) -> io::Result<File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    fn check_dir(handle: &File, path: &Path) -> io::Result<()> {
        let (held, current) = (handle.metadata()?, path.symlink_metadata()?);
        if held.dev() != current.dev()
            || held.ino() != current.ino()
            || path.canonicalize()? != path
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(())
    }
    let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let mut parent = File::options().read(true).custom_flags(flags).open(root)?;
    let mut path = root.to_path_buf();
    check_dir(&parent, &path)?;
    for part in [".agents", "skills", id] {
        let name = CString::new(part)?;
        // SAFETY: parent stays open and name is a single NUL-terminated component.
        if create && unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } < 0 {
            let e = io::Error::last_os_error();
            if part == id || e.kind() != io::ErrorKind::AlreadyExists {
                return Err(e);
            }
        }
        // SAFETY: openat without O_CREAT takes no mode. On success it returns
        // a new descriptor owned exclusively by this File.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), libc::O_RDONLY | flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        parent = unsafe { File::from_raw_fd(fd) };
        path.push(part);
        check_dir(&parent, &path)?;
    }
    let access = if create {
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL
    } else {
        libc::O_RDONLY | libc::O_NONBLOCK
    };
    // SAFETY: the name is constant, and the variadic mode is passed as a
    // promoted integer. O_EXCL prevents writes through an existing entry.
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            c"SKILL.md".as_ptr(),
            access | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600u32,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let info = file.metadata()?;
    if !info.is_file() || info.nlink() != 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

#[cfg(windows)]
fn skill_file(root: &Path, id: &str, create: bool) -> io::Result<File> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;
    // Hold each directory without FILE_SHARE_DELETE until the file is open.
    // Opening the reparse point itself lets us reject junctions and links.
    let mut parents = Vec::new();
    let mut path = root.to_path_buf();
    for part in ["", ".agents", "skills", id] {
        if !part.is_empty() {
            path.push(part);
            if create {
                if let Err(e) = std::fs::create_dir(&path) {
                    if part == id || e.kind() != io::ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
            }
        }
        let handle = File::options()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)?;
        let meta = handle.metadata()?;
        if !meta.is_dir() || !ordinary(&meta) || path.canonicalize()? != path {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        parents.push(handle);
    }
    let file = File::options()
        .read(!create)
        .write(create)
        .create_new(create)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path.join("SKILL.md"))?;
    let meta = file.metadata()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed handle is live and info is an initialized output buffer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || !meta.is_file()
        || !ordinary(&meta)
        || info.nNumberOfLinks != 1
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

fn exact(root: &Path, id: &str, body: &str) -> io::Result<bool> {
    let dir = root.join(".agents/skills").join(id);
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir() || !ordinary(&meta) {
        return Ok(false);
    }
    let mut entries = dir.read_dir()?;
    let Some(only) = entries.next() else {
        return Ok(false);
    };
    if only?.file_name() != "SKILL.md" || entries.next().is_some() {
        return Ok(false);
    }
    let meta = dir.join("SKILL.md").symlink_metadata()?;
    // A Git checkout may have converted every newline from LF to CRLF or back.
    // Reject partial conversions and changes to any other bytes.
    let other = if body.contains("\r\n") {
        body.replace("\r\n", "\n")
    } else {
        body.replace('\n', "\r\n")
    };
    if !meta.is_file()
        || !ordinary(&meta)
        || (meta.len() != body.len() as u64 && meta.len() != other.len() as u64)
    {
        return Ok(false);
    }
    let mut content = Vec::new();
    skill_file(root, id, false)?
        .take(body.len().max(other.len()) as u64 + 1)
        .read_to_end(&mut content)?;
    Ok(content == body.as_bytes() || content == other.as_bytes())
}

struct Workspace {
    project: PathBuf,
    home: Option<PathBuf>,
    codex_home: Option<PathBuf>,
}

impl Workspace {
    fn new(cwd: &str) -> Self {
        Self {
            project: PathBuf::from(cwd),
            home: std::env::home_dir(),
            codex_home: std::env::var_os("CODEX_HOME").map(PathBuf::from),
        }
    }

    fn inventory(&self) -> Result<(BTreeSet<String>, [&'static str; BUNDLES.len()]), String> {
        let root = &self.project;
        if !root.is_absolute() || !root.is_dir() || root.canonicalize().as_ref().ok() != Some(root)
        {
            return Err("Папка проекта изменилась. Открой её заново.".into());
        }
        let mut installed = BTreeSet::new();
        let mut status = ["available"; BUNDLES.len()];
        let mut roots = vec![root.join(".agents"), root.join(".codex")];
        if let Some(home) = &self.home {
            if !home.canonicalize().is_ok_and(|p| p != *root) {
                status.fill("conflict");
            }
            roots.extend([home.join(".codex"), home.join(".agents")]);
        } else {
            status.fill("conflict");
        }
        let legacy_roots = roots.len();
        if let Some(home) = &self.codex_home {
            if home == &roots[0] || home.canonicalize().is_ok_and(|p| p == roots[0]) {
                status.fill("conflict");
            }
            if !roots.contains(home) {
                roots.push(home.clone());
            }
        }
        for (index, base) in roots.into_iter().enumerate() {
            let dir = base.join("skills");
            for path in [&base, &dir] {
                match path.symlink_metadata() {
                    Ok(m) if m.is_dir() && ordinary(&m) => {}
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    _ => status.fill("conflict"),
                }
            }
            let entries = match dir.read_dir() {
                Ok(entries) => entries,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    status.fill("conflict");
                    continue;
                }
            };
            for (position, entry) in entries.enumerate() {
                let Ok(entry) = entry else {
                    status.fill("conflict");
                    continue;
                };
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.to_ascii_lowercase().starts_with("herness-") {
                    // This namespace is reserved. A second copy, even if
                    // byte-identical, would make name-based selection ambiguous.
                    if let Some(i) = BUNDLES
                        .iter()
                        .position(|(id, _)| id.eq_ignore_ascii_case(&name))
                    {
                        let (id, body) = BUNDLES[i];
                        status[i] = if index == 0
                            && name == id
                            && status[i] == "available"
                            && exact(root, id, body).unwrap_or(false)
                        {
                            "installed"
                        } else {
                            "conflict"
                        };
                    }
                } else if index < legacy_roots
                    && position < 500
                    && name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    && entry.path().join("SKILL.md").is_file()
                {
                    installed.insert(name);
                }
            }
        }
        for ((id, _), state) in BUNDLES.iter().zip(status) {
            if state == "installed" {
                installed.insert((*id).into());
            }
        }
        Ok((installed, status))
    }

    fn catalog(&self) -> Result<Value, String> {
        let (installed, status) = self.inventory()?;
        let items: Vec<_> = BUNDLES.iter().zip(status).map(|((id,body), state)|
            json!({"id":id,"body":body,"sha256":digest(body),"status":state,"path":relative(id)})
        ).collect();
        Ok(json!({"installed":installed,"items":items}))
    }

    fn candidate(&self, id: &str, sha256: &str) -> Result<(&'static str, &'static str), String> {
        let index = BUNDLES
            .iter()
            .position(|(key, _)| *key == id)
            .ok_or(INVALID)?;
        let bundle = BUNDLES[index];
        if sha256 != digest(bundle.1) {
            return Err(INVALID.into());
        }
        if self.inventory()?.1[index] != "available" {
            return Err(CONFLICT.into());
        }
        Ok(bundle)
    }

    fn install(&self, id: &str, sha256: &str) -> Result<(), String> {
        let (id, body) = self.candidate(id, sha256)?;
        let mut file = skill_file(&self.project, id, true).map_err(|_| CONFLICT)?;
        file.write_all(body.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "Не удалось записать навык в папку проекта.")?;
        drop(file);
        if !self.inventory()?.0.contains(id) {
            return Err(CONFLICT.into());
        }
        Ok(())
    }
}

pub fn catalog(cwd: &str) -> Result<Value, String> {
    Workspace::new(cwd).catalog()
}

pub fn candidate(cwd: &str, id: &str, sha256: &str) -> Result<String, String> {
    Workspace::new(cwd)
        .candidate(id, sha256)
        .map(|(key, _)| relative(key))
}

pub fn install(cwd: &str, id: &str, sha256: &str) -> Result<(), String> {
    Workspace::new(cwd).install(id, sha256)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            // Parallel fixtures can share the same wall-clock tick.
            use std::sync::atomic::{AtomicUsize, Ordering};
            static SERIAL: AtomicUsize = AtomicUsize::new(0);
            let tmp = std::env::temp_dir().join(format!(
                "herness-skills-{}-{}-{}",
                std::process::id(),
                SERIAL.fetch_add(1, Ordering::Relaxed),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&tmp).unwrap();
            for name in ["project", "home", "custom"] {
                fs::create_dir(tmp.join(name)).unwrap();
            }
            Self(tmp.canonicalize().unwrap())
        }
        fn workspace(&self) -> Workspace {
            Workspace {
                project: self.0.join("project"),
                home: Some(self.0.join("home")),
                codex_home: Some(self.0.join("custom")),
            }
        }
        fn put(&self, path: &str, body: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
    fn conflict(w: &Workspace) {
        let (id, body) = BUNDLES[0];
        let info = w.catalog().unwrap();
        assert_eq!(info["items"][0]["status"], "conflict");
        assert!(!info["installed"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == id));
        assert!(w.candidate(id, &digest(body)).is_err());
        assert!(w.install(id, &digest(body)).is_err());
    }

    #[test]
    fn checkout_line_endings_are_portable_but_other_edits_are_conflicts() {
        let tmp = Fixture::new();
        let w = tmp.workspace();
        let (id, body) = BUNDLES[0];
        let lf = body.replace("\r\n", "\n");
        let crlf = lf.replace('\n', "\r\n");
        let path = format!("project/{}", relative(id));
        for contents in [&lf, &crlf] {
            tmp.put(&path, contents);
            assert!(w.inventory().unwrap().0.contains(id));
        }
        tmp.put(&path, &crlf.replacen("\r\n", "\n", 1));
        conflict(&w);
        tmp.put(&path, &lf.replacen("name:", "test:", 1));
        conflict(&w);
    }

    #[test]
    fn catalog_lists_legacy_names_and_only_exact_local_bundles() {
        let tmp = Fixture::new();
        let w = tmp.workspace();
        tmp.put("home/.codex/skills/graphify/SKILL.md", "external");
        tmp.put("home/.agents/skills/design/SKILL.md", "external");
        tmp.put("project/.codex/skills/dev/SKILL.md", "external");
        tmp.put("project/.agents/skills/dev/SKILL.md", "external");
        tmp.put(
            "project/.agents/skills/herness-unknown/SKILL.md",
            "external",
        );
        let catalog = w.catalog().unwrap();
        assert_eq!(catalog["installed"], json!(["design", "dev", "graphify"]));
        assert_eq!(catalog["items"].as_array().unwrap().len(), 8);
        assert_eq!(
            digest("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        for (i, (id, body)) in BUNDLES.iter().enumerate() {
            let item = &catalog["items"][i];
            assert_eq!(item["id"], *id);
            assert_eq!(item["body"], *body);
            assert_eq!(item["sha256"], digest(body));
            assert_eq!(item["path"], relative(id));
            assert_eq!(item["status"], "available");
            w.install(id, &digest(body)).unwrap();
            assert_eq!(
                fs::read(w.project.join(relative(id))).unwrap(),
                body.as_bytes()
            );
            assert!(w.install(id, &digest(body)).is_err());
        }
        let after = w.catalog().unwrap();
        assert_eq!(after["installed"].as_array().unwrap().len(), 11);
        assert!(after["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["status"] == "installed"));
    }

    #[test]
    fn bad_inputs_or_a_new_occupant_during_confirmation_never_write() {
        let tmp = Fixture::new();
        let w = tmp.workspace();
        let (id, body) = BUNDLES[0];
        for invalid in ["../herness-debug", "herness-unknown", "HERNESS-DEBUG", ""] {
            assert!(w.install(invalid, &digest(body)).is_err());
        }
        assert!(w.install(id, &digest(BUNDLES[1].1)).is_err());
        assert!(!w.project.join(".agents").exists());
        assert!(w.candidate(id, &digest(body)).is_ok());
        let replacement = "x".repeat(body.len());
        tmp.put(&format!("project/{}", relative(id)), &replacement);
        conflict(&w);
        assert_eq!(
            fs::read_to_string(w.project.join(relative(id))).unwrap(),
            replacement
        );
        assert!(!w.catalog().unwrap().to_string().contains(&replacement));
    }

    #[test]
    fn shadowing_and_extra_payloads_disable_installed_bundles() {
        let (id, body) = BUNDLES[0];
        for dir in ["home/.codex", "home/.agents", "project/.codex", "custom"] {
            let tmp = Fixture::new();
            let w = tmp.workspace();
            w.install(id, &digest(body)).unwrap();
            tmp.put(&format!("{dir}/skills/{id}/SKILL.md"), body);
            conflict(&w);
        }
        let tmp = Fixture::new();
        let w = tmp.workspace();
        w.install(id, &digest(body)).unwrap();
        tmp.put(&format!("project/.agents/skills/{id}/scripts/run"), "extra");
        conflict(&w);
    }

    #[test]
    fn a_home_directory_is_never_an_install_target() {
        let tmp = Fixture::new();
        let mut w = tmp.workspace();
        w.project = w.home.clone().unwrap();
        conflict(&w);
        assert!(!w.project.join(".agents").exists());
    }

    #[test]
    fn an_existing_directory_or_hard_link_is_never_accepted() {
        let tmp = Fixture::new();
        let w = tmp.workspace();
        let (id, body) = BUNDLES[0];
        let path = w.project.join(relative(id));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        conflict(&w);
        tmp.put("other", body);
        fs::hard_link(tmp.0.join("other"), path).unwrap();
        conflict(&w);
    }

    #[test]
    #[cfg(unix)]
    fn replaced_directories_and_linked_skill_files_are_rejected() {
        use std::os::unix::fs::symlink;
        let (id, body) = BUNDLES[0];
        for part in [".agents", ".agents/skills", ".agents/skills/herness-debug"] {
            let tmp = Fixture::new();
            let w = tmp.workspace();
            assert!(w.candidate(id, &digest(body)).is_ok());
            let target = w.project.join(part);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            symlink(tmp.0.join("home"), target).unwrap();
            conflict(&w);
            assert_eq!(tmp.0.join("home").read_dir().unwrap().count(), 0);
        }
        let tmp = Fixture::new();
        let w = tmp.workspace();
        let path = w.project.join(relative(id));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        tmp.put("other", body);
        symlink(tmp.0.join("other"), path).unwrap();
        conflict(&w);
    }
}
