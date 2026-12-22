//! Manual server profiles. Authentication stays with the operating system's
//! OpenSSH client or curl's .netrc. No passwords in the profile, argv or logs.
use crate::{Activity, Result, Store};
use crypto_box::aead::rand_core::{OsRng, RngCore};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Manager;

mod sudo;
pub(crate) use sudo::agent_sudo;

const BAD: &str = "Проверь адрес, порт, пользователя и абсолютный путь на сервере.";
const FAIL: &str =
    "Не удалось выполнить операцию. Проверь доступ, путь, ключ хоста OpenSSH или настройки FTPS.";
const MAX: usize = 1024 * 1024;
const LIMIT: &str = "Превышен лимит текста 1 МБ или 30 секунд. Проверь состояние файла на сервере.";

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    name: String,
    protocol: String,
    host: String,
    user: String,
    port: u16,
    dir: String,
    agents: bool,
    #[serde(default, rename = "phone")]
    _phone: Option<bool>,
    #[serde(default, rename = "sudoId")]
    sudo_id: Option<String>,
    #[serde(default, rename = "sudoTerminal")]
    sudo_terminal: bool,
    #[serde(default, rename = "sudoAgents")]
    sudo_agents: bool,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Action {
    List {
        path: String,
    },
    Read {
        path: String,
        #[serde(default)]
        root: bool,
    },
    Save {
        path: String,
        text: String,
        version: String,
    },
    Exec {
        text: String,
    },
}
fn ident(s: &str, n: usize) -> bool {
    !s.is_empty()
        && s.len() <= n
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn check_path(p: &str) -> Result<()> {
    // Only literal absolute paths in OpenSSH batch mode. Reject globbing,
    // shell escapes and newlines even inside quotes.
    if !p.starts_with('/')
        || p.len() > 1024
        || p.split('/').any(|s| matches!(s, ".." | "."))
        || p.chars()
            .any(|c| c.is_control() || "\"'\\*?[]{}`$!#".contains(c))
    {
        return Err(BAD.into());
    }
    Ok(())
}
impl Profile {
    fn validate(&self) -> Result<()> {
        if !ident(&self.host, 253)
            || self.port == 0
            || self.name.trim().is_empty()
            || self.name.len() > 200
            || !matches!(self.protocol.as_str(), "ssh" | "sftp" | "ftps" | "ftp")
            || (self.ssh() && !ident(&self.user, 64))
            || (!self.ssh() && !self.user.is_empty())
            || (self.agents && self.protocol != "ssh")
            || (self.sudo_agents && !self.agents)
            || ((self.sudo_terminal || self.sudo_agents) && self.sudo_id.is_none())
            || self.sudo_id.as_ref().is_some_and(|id| {
                self.protocol != "ssh"
                    || id.len() != 32
                    || !id.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
            })
        {
            return Err(BAD.into());
        }
        check_path(&self.dir)
    }
    fn ssh(&self) -> bool {
        matches!(self.protocol.as_str(), "ssh" | "sftp")
    }
    pub(crate) fn openssh_base(sftp: bool) -> Command {
        let mut c = binary(if sftp { "sftp" } else { "ssh" });
        c.args([
            "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes",
            "-oForwardAgent=no",
            "-oForwardX11=no",
            "-oConnectTimeout=8",
            "-oClearAllForwardings=yes",
            "-oPermitLocalCommand=no",
            "-oUpdateHostKeys=no",
            "-oControlMaster=no",
            "-oControlPath=none",
        ]);
        c
    }
    fn openssh(&self, sftp: bool, root: bool) -> Command {
        let mut c = Self::openssh_base(sftp);
        if sftp {
            c.args(["-q", "-b", "-", "-P"]);
        } else {
            c.args(["-T", "-p"]);
        }
        c.arg(self.port.to_string()).arg(format!(
            "{}@{}",
            if root { "root" } else { &self.user },
            self.host
        ));
        c
    }
    fn ftp(&self, path: &str, list: bool, upload: bool) -> Result<Command> {
        if self.protocol == "ftp" && upload {
            return Err("Анонимный FTP доступен только на чтение.".into());
        }
        let mut url =
            url::Url::parse(&format!("ftp://{}:{}/", self.host, self.port)).map_err(|_| BAD)?;
        url.set_path(&format!(
            "/{}{}",
            path,
            if list && !path.ends_with('/') {
                "/"
            } else {
                ""
            }
        ));
        let mut cmd = binary("curl");
        cmd.args([
            "--disable",
            "--silent",
            "--fail",
            "--noproxy",
            "*",
            "--proto",
            "=ftp",
            "--connect-timeout",
            "8",
            "--max-time",
            "25",
            "--max-filesize",
            "1048576",
            "--ftp-skip-pasv-ip",
            "--globoff",
        ]);
        if self.protocol == "ftps" {
            cmd.args(["--ssl-reqd", "--netrc"]);
        } else {
            cmd.args(["--user", "anonymous:anonymous@"]);
        }
        if list {
            cmd.arg("--list-only");
        }
        if upload {
            cmd.args(["--upload-file", "-"]);
        }
        cmd.arg("--url").arg(url.as_str());
        Ok(cmd)
    }
}
// A terminal permission binds only the public connection fields. Never
// retain the profile's desktop-only sudo settings or a credential reference.
#[derive(Clone, Deserialize, Hash, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct TerminalProfile {
    name: String,
    protocol: String,
    host: String,
    user: String,
    port: u16,
    dir: String,
}

impl TerminalProfile {
    pub(crate) fn saved(value: &Value) -> Option<Self> {
        let p: Profile = serde_json::from_value(value.clone()).ok()?;
        p.validate().ok()?;
        if p.protocol != "ssh" || !p._phone.unwrap_or(!p.user.eq_ignore_ascii_case("root")) {
            return None;
        }
        Some(Self {
            name: p.name,
            protocol: p.protocol,
            host: p.host,
            user: p.user,
            port: p.port,
            dir: p.dir,
        })
    }

    pub(crate) fn interactive(&self) -> Command {
        let mut command = Profile::openssh_base(false);
        command
            .args([
                "-oPreferredAuthentications=publickey",
                "-oPasswordAuthentication=no",
                "-oKbdInteractiveAuthentication=no",
                "-oEscapeChar=none",
                "-tt",
                "-p",
            ])
            .arg(self.port.to_string())
            .arg(format!("{}@{}", self.user, self.host));
        command
    }
}

fn binary(name: &str) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut path =
            PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
                .join("System32");
        if name != "curl" {
            path.push("OpenSSH")
        }
        let mut c = Command::new(path.join(format!("{name}.exe")));
        c.creation_flags(0x08000000);
        c
    }
    #[cfg(not(windows))]
    {
        Command::new(Path::new("/usr/bin").join(name))
    }
}
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let mut seed = [0u8; 16];
        OsRng.try_fill_bytes(&mut seed).map_err(|_| FAIL)?;
        let dir =
            std::env::temp_dir().join(format!("herness-remote-{:032x}", u128::from_le_bytes(seed)));
        let mut create = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            create.mode(0o700);
        }
        create.create(&dir).map_err(|_| FAIL)?;
        Ok(Self(dir))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("buffer"));
        let _ = std::fs::remove_dir(&self.0);
    }
}
fn run(cmd: Command, dir: &Path, input: Vec<u8>) -> Result<Vec<u8>> {
    run_client(cmd, dir, input, false)
}

fn client_output(mut out: impl Read, listing: bool) -> std::io::Result<Vec<u8>> {
    let mut bytes = vec![];
    out.by_ref().take(MAX as u64 + 1).read_to_end(&mut bytes)?;
    if listing && bytes.len() > MAX {
        // A large optional long listing must not displace a valid short one.
        // Discard the extra columns without storing them or opening SSH again.
        if let Some(slash) = bytes.iter().position(|&b| b == b'/') {
            let end = bytes[..slash].iter().rposition(|&b| b == b'\n');
            bytes.truncate(end.map_or(0, |i| i + 1));
            std::io::copy(&mut out, &mut std::io::sink())?;
        }
    }
    Ok(bytes)
}

fn run_client(mut cmd: Command, dir: &Path, input: Vec<u8>, listing: bool) -> Result<Vec<u8>> {
    let mut child = cmd
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Не найден системный клиент OpenSSH или curl.")?;
    let out = child.stdout.take().ok_or(FAIL)?;
    let mut stdin = child.stdin.take().ok_or(FAIL)?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(client_output(out, listing));
    });
    let sent = std::thread::spawn(move || stdin.write_all(&input));
    let start = Instant::now();
    loop {
        if start.elapsed() > Duration::from_secs(30)
            || dir
                .join("buffer")
                .metadata()
                .is_ok_and(|m| m.len() > MAX as u64)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(LIMIT.into());
        }
        match child.try_wait() {
            Ok(None) => std::thread::sleep(Duration::from_millis(12)),
            Ok(Some(s)) if s.success() => break,
            Ok(Some(_)) => return Err(FAIL.into()),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(FAIL.into());
            }
        }
    }
    let bytes = rx
        .recv_timeout(Duration::from_secs(1))
        .map_err(|_| FAIL)?
        .map_err(|_| LIMIT)?;
    if bytes.len() > MAX {
        return Err(LIMIT.into());
    }
    if !matches!(sent.join(), Ok(Ok(()))) {
        return Err(FAIL.into());
    }
    Ok(bytes)
}
fn batch(p: &Profile, dir: &Path, commands: String, root: bool) -> Result<Vec<u8>> {
    run(p.openssh(true, root), dir, commands.into_bytes())
}
fn fetch(p: &Profile, path: &str, root: bool, dir: &Path) -> Result<Vec<u8>> {
    if root && !p.ssh() {
        return Err(BAD.into());
    }
    if p.ssh() {
        batch(p, dir, format!("@get \"{path}\" buffer\n"), root)?;
        let mut bytes = vec![];
        std::fs::File::open(dir.join("buffer"))
            .map_err(|_| FAIL)?
            .take(MAX as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| FAIL)?;
        if bytes.len() > MAX {
            return Err(LIMIT.into());
        }
        Ok(bytes)
    } else {
        run(p.ftp(path, false, false)?, dir, vec![])
    }
}
fn revision(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn text_file(bytes: Vec<u8>) -> Result<String> {
    if bytes.contains(&0) {
        return Err("Поддерживаются только текстовые файлы.".into());
    }
    String::from_utf8(bytes).map_err(|_| "Нужен текст в UTF-8.".into())
}

// Keep the plain listing as the source of truth. OpenSSH's optional long
// format varies with server, locale and client version. A separate pwd line
// (absolute paths contain '/', unlike file names) delimits the two listings.
// Never turn a substring of a formatted line into a path.
const SFTP_LIST: &str = "@ls -1a\n@pwd\n@-ls -an\n";

fn listing(text: &str, sftp: bool) -> Value {
    let mut lines = text.lines();
    let mut names = vec![];
    let mut details = false;
    for line in lines.by_ref() {
        if sftp && line.contains('/') {
            details = true;
            break;
        }
        if line.is_empty() || line.contains('/') {
            continue;
        }
        names.push(line);
        if names.len() > 2002 {
            break;
        }
    }
    let mut dirs = vec![];
    if details {
        for name in &names {
            let Some(prefix) = lines.next().and_then(|row| row.strip_suffix(*name)) else {
                details = false;
                break;
            };
            let mode = prefix.split_ascii_whitespace().next().unwrap_or_default();
            if !prefix.ends_with(' ')
                || mode.len() < 10
                || !matches!(
                    mode.as_bytes().first(),
                    Some(b'd' | b'-' | b'l' | b'c' | b'b' | b'p' | b's')
                )
            {
                details = false;
                break;
            }
            if prefix.starts_with('d') && !matches!(*name, "." | "..") {
                dirs.push(*name);
            }
        }
        details &= lines.next().is_none();
    }
    names.retain(|n| !matches!(*n, "." | ".."));
    let truncated = names.len() > 2000;
    names.truncate(2000);
    let mut result = json!({"names":names,"truncated":truncated});
    if details && !truncated {
        result["dirs"] = json!(dirs);
    }
    result
}

// OpenSSH's "ls -l file" follows the last link. Instead, compare both
// directory listings, including dotfiles, and require a regular final entry.
fn phone_regular(list: &str, file: &str) -> bool {
    let mut names = Vec::new();
    let mut lines = list.lines();
    if !lines.by_ref().any(|name| {
        if name.contains('/') {
            return true;
        }
        names.push(name);
        false
    }) {
        return false;
    }
    let mut found = false;
    for name in names {
        let Some(row) = lines.next().and_then(|line| line.strip_suffix(name)) else {
            return false;
        };
        if !row.ends_with(' ')
            || row
                .split_ascii_whitespace()
                .next()
                .is_none_or(|mode| mode.len() < 10)
        {
            return false;
        }
        if name == file {
            if found || !row.starts_with('-') {
                return false;
            }
            found = true;
        }
    }
    found && lines.next().is_none()
}

fn phone_path(p: &Profile, action: &Action) -> Result<()> {
    p.validate()?;
    let (path, list) = match action {
        Action::List { path } => (path, true),
        Action::Read { path, root: false } | Action::Save { path, .. } => (path, false),
        _ => return Err(BAD.into()),
    };
    check_path(path)?;
    let base = p.dir.trim_end_matches('/');
    let relative = path.strip_prefix(base).ok_or(BAD)?;
    if !relative.is_empty() && !relative.starts_with('/') || relative.contains("//") {
        return Err(BAD.into());
    }
    if !p.ssh() {
        return if relative
            .split('/')
            .any(|s| s.starts_with('.') || s.to_ascii_lowercase().contains(".env"))
        {
            Err(BAD.into())
        } else {
            Ok(())
        };
    }
    let (subdir, file) = if list {
        (relative.trim_end_matches('/'), None)
    } else {
        let (part, file) = relative.rsplit_once('/').ok_or(BAD)?;
        if file.is_empty() {
            return Err(BAD.into());
        }
        (part, Some(file))
    };
    // pwd resolves directory links. The configured base itself may be an
    // alias (e.g. /var), but descendants must match its canonical path.
    let mut query = format!("@cd \"{}\"\n@pwd\n", p.dir);
    if !subdir.is_empty() {
        query.push_str(&format!("@cd \"{base}{subdir}\"\n"));
    }
    query.push_str("@pwd\n");
    if file.is_some() {
        query.push_str(SFTP_LIST);
    }
    let scratch = Scratch::new()?;
    let text = text_file(batch(p, &scratch.0, query, false)?)?;
    check_phone_listing(&text, subdir, file)
}

fn check_phone_listing(text: &str, subdir: &str, file: Option<&str>) -> Result<()> {
    let (root, rest) = text.split_once('\n').ok_or(FAIL)?;
    let (folder, contents) = rest.split_once('\n').ok_or(FAIL)?;
    let root = root.trim_end_matches('\r');
    let folder = folder.trim_end_matches('\r');
    if !root.contains('/')
        || folder
            != if subdir.is_empty() {
                root.to_owned()
            } else {
                format!("{}{subdir}", root.trim_end_matches('/'))
            }
        || file.is_some_and(|name| !phone_regular(contents, name))
    {
        return Err("Для телефона выбери файл или папку без ссылок в каталоге профиля.".into());
    }
    Ok(())
}

fn perform(p: &Profile, action: Action) -> Result<Value> {
    p.validate()?;
    let scratch = Scratch::new()?;
    let dir = &scratch.0;
    match action {
        Action::List { path } => {
            check_path(&path)?;
            let bytes = if p.ssh() {
                run_client(
                    p.openssh(true, false),
                    dir,
                    format!("@cd \"{path}\"\n{SFTP_LIST}").into_bytes(),
                    true,
                )?
            } else {
                run(p.ftp(&path, true, false)?, dir, vec![])?
            };
            Ok(listing(&text_file(bytes)?, p.ssh()))
        }
        Action::Read { path, root } => {
            check_path(&path)?;
            let bytes = fetch(p, &path, root, dir)?;
            Ok(json!({"version":revision(&bytes),"text":text_file(bytes)?}))
        }
        Action::Save {
            path,
            text,
            version,
        } => {
            check_path(&path)?;
            if p.protocol == "ftp" || text.len() > MAX || text.contains('\0') {
                return Err(BAD.into());
            }
            let current = fetch(p, &path, false, dir)?;
            if revision(&current) != version {
                return Err("Файл изменился на сервере. Сохрани свои правки отдельно и открой свежую версию.".into());
            }
            text_file(current)?;
            if p.ssh() {
                std::fs::write(dir.join("buffer"), &text).map_err(|_| FAIL)?;
                batch(p, dir, format!("@put buffer \"{path}\"\n"), false)?;
            } else {
                run(p.ftp(&path, false, true)?, dir, text.as_bytes().to_vec())?;
            }
            if fetch(p, &path, false, dir)? != text.as_bytes() {
                return Err("Не удалось подтвердить содержимое после записи.".into());
            }
            Ok(json!({"version":revision(text.as_bytes())}))
        }
        Action::Exec { text } => {
            if p.protocol != "ssh"
                || text.trim().is_empty()
                || text.len() > 8192
                || text.contains('\0')
            {
                return Err(BAD.into());
            }
            let mut cmd = p.openssh(false, false);
            cmd.arg(text);
            let out = run(cmd, dir, vec![])?;
            Ok(json!({"text":String::from_utf8_lossy(&out)}))
        }
    }
}

#[tauri::command]
pub(crate) async fn server_password(
    app: tauri::AppHandle,
    cwd: String,
    profile: Profile,
    op: String,
    password: Option<String>,
) -> Result<()> {
    let password = password.map(zeroize::Zeroizing::new);
    tauri::async_runtime::spawn_blocking(move || {
        let activity = app.state::<Activity>();
        let _guard = activity.local_permission()?;
        app.state::<Store>().check(&cwd)?;
        let key = sudo::slot(&cwd, &profile)?;
        match (op.as_str(), password) {
            ("set", Some(p)) if profile.sudo_terminal || profile.sudo_agents => {
                crate::sudo_store::set(&key, &p)
            }
            ("remove", None) => crate::sudo_store::remove(&key),
            _ => Err(BAD.into()),
        }
    })
    .await
    .map_err(crate::err)?
}

#[tauri::command]
pub(crate) async fn server_io(
    app: tauri::AppHandle,
    cwd: String,
    profile: Profile,
    action: Action,
    phone: Option<bool>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let activity = app.state::<Activity>();
        let _guard = activity.local_permission()?;
        app.state::<Store>().check(&cwd)?;
        if phone == Some(true) {
            phone_path(&profile, &action)?;
        }
        if let Action::Exec { text } = &action {
            if profile.sudo_terminal {
                if let Some(command) = sudo::terminal_command(text)? {
                    let output = sudo::terminal(&app.state::<Store>(), &cwd, &profile, command)?;
                    return Ok(json!({"text":output}));
                }
            }
        }
        perform(&profile, action)
    })
    .await
    .map_err(crate::err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn profile() -> Profile {
        Profile {
            name: "Dev".into(),
            host: "dev.example.org".into(),
            user: "worker".into(),
            port: 22,
            protocol: "ssh".into(),
            dir: "/srv/app".into(),
            agents: false,
            _phone: None,
            sudo_id: None,
            sudo_terminal: false,
            sudo_agents: false,
        }
    }
    #[test]
    fn phone_checks_scope_and_does_not_follow_sftp_links() {
        let data = "pwd /srv\npwd /srv/app\n.env\nlink\npwd /srv/app\n-rw------- 1 u g 1 Jan 1 11:00 .env\nlrwx------ 1 u g 1 Jan 1 11:00 link\n";
        assert!(check_phone_listing(data, "/app", Some(".env")).is_ok());
        assert!(check_phone_listing(data, "/app", Some("link")).is_err());
        assert!(check_phone_listing(data, "/alias", None).is_err());
        assert!(check_phone_listing(data, "/app", Some("other")).is_err());
        let mut p = profile();
        p.dir = "/srv".into();
        for path in ["/srv2/file", "/srv/../file", "/etc", "/srv//file"] {
            assert!(phone_path(&p, &Action::List { path: path.into() }).is_err());
        }
        assert!(phone_path(
            &p,
            &Action::Read {
                path: "/srv/.env".into(),
                root: true
            }
        )
        .is_err());
    }

    #[test]
    fn only_literal_destinations_and_paths() {
        for value in [
            "-V",
            "bad.example/extra",
            "bad name",
            "user@host",
            "host:22",
        ] {
            let mut p = profile();
            p.host = value.into();
            assert!(p.validate().is_err())
        }
        for path in ["../path", "/../../file", "/tmp/\n", "/a\"b", "/test*"] {
            assert!(check_path(path).is_err())
        }
        assert!(check_path("/srv/Папка 1/index.html").is_ok());
        for value in ["", "-V", "root@other", "root user", "root\n"] {
            let mut p = profile();
            p.user = value.into();
            assert!(p.validate().is_err());
        }
    }
    #[test]
    fn saved_root_and_one_time_root_read_use_the_expected_accounts() {
        let destination = |cmd: Command| cmd.get_args().last().unwrap().to_owned();
        let mut p = profile();
        assert_eq!(destination(p.openssh(true, true)), "root@dev.example.org");
        assert_eq!(
            destination(p.openssh(true, false)),
            "worker@dev.example.org"
        );

        p.user = "root".into();
        assert!(p.validate().is_ok());
        assert_eq!(destination(p.openssh(false, false)), "root@dev.example.org");
        assert_eq!(destination(p.openssh(true, false)), "root@dev.example.org");
        p.agents = true;
        assert!(p.validate().is_ok());
        p.protocol = "sftp".into();
        assert!(p.validate().is_err());
        p.agents = false;
        assert!(p.validate().is_ok());
        assert_eq!(destination(p.openssh(true, false)), "root@dev.example.org");
        for protocol in ["ftp", "ftps"] {
            p.protocol = protocol.into();
            assert!(p.validate().is_err());
        }
    }
    #[test]
    fn listing_preserves_names_and_checks_sftp_metadata() {
        let names = ".\n..\n.env\n  текст.md\nsrc lib\n";
        let marker = "Remote working directory: /project\n";
        let rows = "drwxr-xr-x ? 1 1 1 .\ndrwxr-xr-x ? 1 1 1 ..\n-rw-r--r-- ? 1 1 1 .env\n-rw-r--r-- ? 1 1 1   текст.md\ndrwxr-xr-x ? 1 1 1 src lib\n";
        let raw = format!("{names}{marker}{rows}");
        let sftp = listing(&raw, true);
        assert_eq!(sftp["names"], json!([".env", "  текст.md", "src lib"]));
        assert_eq!(sftp["dirs"], json!(["src lib"]));
        for reply in [
            names.to_owned(),
            raw.replace("1 src lib", "1 updated"),
            format!("{raw}extra\n"),
            format!("{names}{marker}unknown\n"),
        ] {
            let fallback = listing(&reply, true);
            assert_eq!(fallback["names"], sftp["names"]);
            assert!(fallback.get("dirs").is_none());
        }
        let ftp = listing(&format!("{names}/invalid\nmore\n"), false);
        assert_eq!(
            ftp["names"],
            json!([".env", "  текст.md", "src lib", "more"])
        );
        assert!(ftp.get("dirs").is_none());
        let large = listing(&"x\n".repeat(2001), true);
        assert_eq!(large["names"].as_array().unwrap().len(), 2000);
        assert_eq!(large["truncated"], true);
        let over = format!("{names}{marker}{}", rows.repeat(MAX / rows.len() + 2));
        assert_eq!(
            client_output(over.as_bytes(), true).unwrap(),
            names.as_bytes()
        );
        assert!(client_output(over.as_bytes(), false).unwrap().len() > MAX);
        assert!(
            client_output("name\n".repeat(MAX / 4).as_bytes(), true)
                .unwrap()
                .len()
                > MAX
        );
    }
    #[test]
    fn clear_ftp_is_never_authenticated_or_writable() {
        let mut p = profile();
        p.protocol = "ftp".into();
        p.user.clear();
        assert!(p.ftp("/a", false, true).is_err());
        let c = p.ftp("/a b", false, false).unwrap();
        let flags: Vec<_> = c.get_args().map(|s| s.to_str().unwrap()).collect();
        assert!(flags.contains(&"anonymous:anonymous@") && !flags.contains(&"--netrc"));
        assert!(flags.last().unwrap().ends_with("//a%20b"));
        assert!(matches!(
            perform(
                &p,
                Action::Read {
                    path: "/a".into(),
                    root: true
                }
            ),
            Err(_)
        ));
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn real_sftp_transfer_inside_temporary_directory() {
        let d = Scratch::new().unwrap();
        let filename = d.0.join("buffer");
        std::fs::write(&filename, "Herness\n").unwrap();
        let mut cmd = binary("sftp");
        cmd.args(["-q", "-b", "-", "-D", "/usr/libexec/sftp-server"]);
        let content = run(
            cmd,
            &d.0,
            b"@put buffer second\n@ls -1a\n@get second buffer\n@rm second\n".to_vec(),
        )
        .unwrap();
        assert!(String::from_utf8(content).unwrap().contains("second"));
        assert_eq!(std::fs::read(filename).unwrap(), b"Herness\n");
        let mut cmd = binary("sftp");
        cmd.args(["-q", "-b", "-", "-D", "/usr/libexec/sftp-server"]);
        let output = run(
            cmd,
            &d.0,
            format!("@mkdir \"Каталог 1\"\n{SFTP_LIST}@rmdir \"Каталог 1\"\n").into_bytes(),
        )
        .unwrap();
        let result = listing(&String::from_utf8(output).unwrap(), true);
        assert_eq!(result["dirs"], json!(["Каталог 1"]));
    }
}
