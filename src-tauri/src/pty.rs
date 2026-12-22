//! Interactive terminals for an explicitly paired companion. A terminal owns
//! one short-lived lease, one PTY and a bounded, memory-only scrollback.
use crate::{servers::TerminalProfile, Result, Store};
use crypto_box::aead::rand_core::{OsRng, RngCore};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{mpsc, Arc, Condvar, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Manager, State};
use zeroize::Zeroizing;

const DENIED: &str = "Сессия терминала недоступна. Проверь права устройства и проект.";
const FAILED: &str = "Не удалось открыть терминал. Проверь оболочку и доступ к проекту.";
const CLOSED: &str = "Терминал закрыт. Открой новую сессию.";
const CHUNK: usize = 10 * 1024;
const BUFFER: usize = 256 * 1024;
const IDLE: Duration = Duration::from_secs(120);
const POLL: Duration = Duration::from_millis(250);
const LIMIT: usize = 8;

#[derive(Clone, Deserialize, Hash, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Grant {
    peer: String,
    session: String,
    key: String,
}

#[derive(Hash, Eq, PartialEq)]
struct Scope {
    grant: Grant,
    cwd: String,
    profile: Option<TerminalProfile>,
}

fn hex(value: &Value, size: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| s.len() == size && s.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')))
}

// The Store replaces this index only after a successful transaction. A
// revoked lease can never become valid again, even if access is re-granted
// immediately. Reading a PTY never scans chat history or the SQLite database.
#[derive(Default)]
pub(crate) struct Permissions(Mutex<HashMap<Scope, Arc<()>>>);
impl Permissions {
    pub(crate) fn update(&self, network: &Value, projects: &[Value]) {
        let mut old = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if network["enabled"] != true {
            old.clear();
            return;
        }
        let mut next = HashMap::new();
        for peer in network["peers"].as_array().into_iter().flatten() {
            if peer["pairing"] == true {
                continue;
            }
            let (Some(id), Some(session)) = (hex(&peer["id"], 64), hex(&peer["session"], 32))
            else {
                continue;
            };
            for g in peer["grants"].as_array().into_iter().flatten() {
                if g["companion"] != true || g["access"] != "project" {
                    continue;
                }
                let Some(key) = hex(&g["key"], 32) else {
                    continue;
                };
                let Some(project) = projects
                    .iter()
                    .find(|p| p["id"].is_string() && p["id"] == g["pid"])
                else {
                    continue;
                };
                let Some(cwd) = project["cwd"].as_str() else {
                    continue;
                };
                let grant = Grant {
                    peer: id.into(),
                    session: session.into(),
                    key: key.into(),
                };
                let mut add = |profile| {
                    let scope = Scope {
                        grant: grant.clone(),
                        cwd: cwd.into(),
                        profile,
                    };
                    let token = old.remove(&scope).unwrap_or_default();
                    next.insert(scope, token);
                };
                if g["terminal"] == true {
                    add(None)
                }
                if g["servers"] == true && g["sshTerminal"] == true {
                    for server in project["servers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(TerminalProfile::saved)
                        .take(32)
                    {
                        add(Some(server));
                    }
                }
            }
        }
        *old = next;
    }
    fn lease(&self, scope: &Scope) -> Result<Weak<()>> {
        self.0
            .lock()
            .map_err(|_| DENIED)?
            .get(scope)
            .map(Arc::downgrade)
            .ok_or_else(|| DENIED.into())
    }
}

fn dimensions(cols: u16, rows: u16) -> Result<PtySize> {
    if !(10..=500).contains(&cols) || !(3..=200).contains(&rows) {
        return Err("Проверь размер терминала.".into());
    }
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn local_shell() -> CommandBuilder {
    #[cfg(target_os = "macos")]
    {
        let mut shell = CommandBuilder::new("/bin/zsh");
        shell.args(["-f", "-i"]);
        shell
    }
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let mut shell = CommandBuilder::new(
            std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        );
        shell.args(["-NoLogo","-NoProfile","-NoExit","-Command",
            "if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }"]);
        shell
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let mut shell = CommandBuilder::new("/bin/sh");
        shell.arg("-i");
        shell
    }
}

fn command(scope: &Scope) -> CommandBuilder {
    let mut cmd = if let Some(profile) = &scope.profile {
        let ssh = profile.interactive();
        let mut cmd = CommandBuilder::new(ssh.get_program());
        cmd.args(ssh.get_args());
        cmd
    } else {
        local_shell()
    };
    cmd.cwd(&scope.cwd);
    cmd.env_clear();
    // Do not copy application credentials, debug variables or hooks.
    for key in [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SSH_AUTH_SOCK",
        "SystemRoot",
        "SystemDrive",
        "ComSpec",
        "PATHEXT",
        "USERPROFILE",
        "USERNAME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "PSModulePath",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value)
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    #[cfg(unix)]
    cmd.env("HISTFILE", "/dev/null");
    cmd
}

struct Output {
    text: Zeroizing<String>,
    base: u64,
    exit: Option<u32>,
    eof: bool,
    closed: bool,
    touched: Instant,
}

impl Output {
    fn new() -> Self {
        Self {
            text: Zeroizing::default(),
            base: 0,
            exit: None,
            eof: false,
            closed: false,
            touched: Instant::now(),
        }
    }
    fn push(&mut self, s: &str) {
        self.text.push_str(s);
        if self.text.len() > BUFFER {
            let trim = self
                .text
                .ceil_char_boundary(self.text.len() - BUFFER * 3 / 4);
            self.text.drain(..trim);
            self.base += trim as u64;
        }
    }
    fn end(&self) -> u64 {
        self.base + self.text.len() as u64
    }
    fn page(&self, offset: u64) -> Result<Value> {
        if self.closed {
            return Err(CLOSED.into());
        }
        if offset > self.end() {
            return Err("Проверь позицию вывода консоли.".into());
        }
        let start = offset.saturating_sub(self.base) as usize;
        if !self.text.is_char_boundary(start) {
            return Err("Проверь границу текста.".into());
        }
        let end = self
            .text
            .floor_char_boundary((start + CHUNK).min(self.text.len()));
        let more = end < self.text.len();
        let done = self.eof && self.exit.is_some() && !more;
        Ok(
            json!({"text": &self.text[start..end], "next": self.base+end as u64, "more": more,
            "dropped":offset<self.base, "done":done,"exit":if done {self.exit}else{None}}),
        )
    }
}

struct Process {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    exited: bool,
}

impl Drop for Process {
    fn drop(&mut self) {
        if self.exited || matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        #[cfg(unix)]
        if let (Some(group), Some(pid)) =
            (self.master.process_group_leader(), self.child.process_id())
        {
            // portable-pty starts an isolated session via setsid. If the shell
            // has given a job the foreground, terminate only its own PTY group.
            if group > 1 && group != pid as i32 && unsafe { libc::getsid(group) } == pid as i32 {
                unsafe {
                    libc::killpg(group, libc::SIGKILL);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Session {
    grant: Grant,
    lease: Weak<()>,
    output: Mutex<Output>,
    changed: Condvar,
    process: Mutex<Option<Process>>,
    input: mpsc::SyncSender<Zeroizing<String>>,
}

impl Session {
    fn allowed(&self) -> bool {
        self.lease.strong_count() != 0
    }
    fn spawn(
        scope: Scope,
        lease: Weak<()>,
        size: PtySize,
        cmd: CommandBuilder,
    ) -> Result<Arc<Self>> {
        let pair = native_pty_system().openpty(size).map_err(|_| FAILED)?;
        let reader = pair.master.try_clone_reader().map_err(|_| FAILED)?;
        let mut writer = pair.master.take_writer().map_err(|_| FAILED)?;
        if lease.strong_count() == 0 {
            return Err(DENIED.into());
        }
        let child = pair.slave.spawn_command(cmd).map_err(|_| FAILED)?;
        drop(pair.slave);
        let process = Process {
            master: pair.master,
            child,
            exited: false,
        };
        let (input, rx) = mpsc::sync_channel::<Zeroizing<String>>(16);
        let term = Arc::new(Self {
            grant: scope.grant,
            lease,
            output: Mutex::new(Output::new()),
            changed: Condvar::new(),
            process: Mutex::new(Some(process)),
            input,
        });
        let source = Arc::downgrade(&term);
        thread::Builder::new()
            .spawn(move || pump(source, reader))
            .map_err(|_| FAILED)?;
        let target = Arc::downgrade(&term);
        // A program can stop reading its PTY. Never hold the registry,
        // output or process locks across a potentially blocked write.
        thread::Builder::new()
            .spawn(move || {
                while let Ok(bytes) = rx.recv() {
                    if !target.upgrade().is_some_and(|s| s.active())
                        || writer.write_all(bytes.as_bytes()).is_err()
                    {
                        break;
                    }
                }
            })
            .map_err(|_| FAILED)?;
        Ok(term)
    }
    fn active(&self) -> bool {
        self.allowed()
            && self
                .output
                .lock()
                .is_ok_and(|o| !o.closed && o.exit.is_none())
    }
    fn send(&self, text: String) -> Result<()> {
        let text = Zeroizing::new(text);
        if !self.active() {
            return Err(CLOSED.into());
        }
        if text.is_empty() || text.len() > 16384 {
            return Err("Передай до 16 КиБ за один ввод.".into());
        }
        self.input
            .try_send(text)
            .map_err(|_| "Терминал занят. Повтори ввод.".into())
    }
    fn resize(&self, size: PtySize) -> Result<()> {
        if !self.active() {
            return Err(CLOSED.into());
        }
        let p = self.process.lock().map_err(|_| CLOSED)?;
        p.as_ref()
            .ok_or(CLOSED)?
            .master
            .resize(size)
            .map_err(|_| "Не удалось изменить размер терминала.".into())
    }
    fn read(&self, offset: u64) -> Result<Value> {
        let mut out = self.output.lock().map_err(|_| CLOSED)?;
        if !self.allowed() {
            return Err(DENIED.into());
        }
        out.touched = Instant::now();
        let (out, _) = self
            .changed
            .wait_timeout_while(out, POLL, |o| {
                !o.closed && self.allowed() && !(o.eof && o.exit.is_some()) && offset == o.end()
            })
            .map_err(|_| CLOSED)?;
        if !self.allowed() {
            return Err(DENIED.into());
        }
        out.page(offset)
    }
    fn close(&self) {
        if let Ok(mut out) = self.output.lock() {
            out.closed = true;
            out.text = Zeroizing::default();
            self.changed.notify_all();
        }
        if let Ok(mut p) = self.process.lock() {
            drop(p.take())
        }
    }
    fn tick(&self) -> bool {
        if !self.allowed()
            || !self
                .output
                .lock()
                .is_ok_and(|o| !o.closed && o.touched.elapsed() < IDLE)
        {
            return false;
        }
        let Ok(mut process) = self.process.lock() else {
            return false;
        };
        if let Some(child) = process.as_mut() {
            match child.child.try_wait() {
                Ok(Some(status)) => {
                    child.exited = true;
                    // Closing ConPTY flushes trailing output to the reader.
                    drop(process.take());
                    if let Ok(mut out) = self.output.lock() {
                        out.exit = Some(status.exit_code());
                        self.changed.notify_all();
                    }
                }
                Ok(None) => (),
                Err(_) => return false,
            }
        }
        true
    }
}

fn pump(term: Weak<Session>, mut reader: Box<dyn Read + Send>) {
    let mut bytes = [0u8; 8192];
    let mut carry = 0;
    loop {
        let n = match reader.read(&mut bytes[carry..]) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => 0,
        };
        let Some(term) = term.upgrade() else { break };
        let Ok(mut out) = term.output.lock() else {
            break;
        };
        if out.closed || !term.allowed() {
            break;
        }
        // Retain a split UTF-8 suffix for the next OS read. Invalid bytes
        // inside a complete chunk become replacement characters.
        let len = n + carry;
        let mut end = len;
        if n != 0 {
            let mut start = len.saturating_sub(1);
            while start > 0 && len - start < 4 && bytes[start] & 0xc0 == 0x80 {
                start -= 1
            }
            if std::str::from_utf8(&bytes[start..len]).is_err_and(|e| e.error_len().is_none()) {
                end = start;
            }
        }
        out.push(&String::from_utf8_lossy(&bytes[..end]));
        carry = len - end;
        bytes.copy_within(end..len, 0);
        out.eof = n == 0;
        term.changed.notify_all();
        if n == 0 {
            break;
        }
    }
}

#[derive(Default)]
struct Registry {
    sessions: HashMap<String, Arc<Session>>,
    shutdown: bool,
}

#[derive(Default)]
pub(crate) struct Terminals(Arc<Mutex<Registry>>);

impl Terminals {
    fn start(
        &self,
        scope: Scope,
        lease: Weak<()>,
        size: PtySize,
        cmd: CommandBuilder,
    ) -> Result<String> {
        let mut registry = self.0.lock().map_err(|_| CLOSED)?;
        if registry.shutdown
            || registry.sessions.len() >= LIMIT
            || registry
                .sessions
                .values()
                .filter(|t| t.grant == scope.grant)
                .count()
                >= 4
        {
            return Err("Закрой один из открытых терминалов.".into());
        }
        let mut bytes = [0u8; 16];
        OsRng.try_fill_bytes(&mut bytes).map_err(|_| FAILED)?;
        let id = format!("{:032x}", u128::from_be_bytes(bytes));
        let term = Session::spawn(scope, lease, size, cmd)?;
        if !term.allowed() {
            term.close();
            return Err(DENIED.into());
        }
        let owner = Arc::downgrade(&self.0);
        let task = Arc::downgrade(&term);
        let token = id.clone();
        thread::Builder::new()
            .spawn(move || loop {
                thread::sleep(Duration::from_millis(150));
                let Some(t) = task.upgrade() else { break };
                if !t.tick() {
                    t.close();
                    if let Some(reg) = owner.upgrade() {
                        if let Ok(mut guard) = reg.lock() {
                            guard.sessions.remove(&token);
                        }
                    }
                    break;
                }
            })
            .map_err(|_| FAILED)?;
        registry.sessions.insert(id.clone(), term);
        Ok(id)
    }
    fn get(&self, id: &str, grant: &Grant) -> Result<Arc<Session>> {
        self.0
            .lock()
            .map_err(|_| CLOSED)?
            .sessions
            .get(id)
            .filter(|s| &s.grant == grant && s.allowed())
            .cloned()
            .ok_or_else(|| DENIED.into())
    }
    fn stop(&self, id: &str, grant: &Grant) -> Result<()> {
        let mut registry = self.0.lock().map_err(|_| CLOSED)?;
        if registry.sessions.get(id).is_none_or(|s| &s.grant != grant) {
            return Err(DENIED.into());
        }
        let session = registry.sessions.remove(id).ok_or(CLOSED)?;
        drop(registry);
        session.close();
        Ok(())
    }
    pub(crate) fn shutdown(&self) {
        let sessions = {
            let mut r = self.0.lock().unwrap_or_else(|e| e.into_inner());
            r.shutdown = true;
            std::mem::take(&mut r.sessions)
        };
        for s in sessions.into_values() {
            s.close()
        }
    }
}

#[tauri::command]
pub(crate) async fn pty_open(
    app: tauri::AppHandle,
    cwd: String,
    grant: Grant,
    profile: Option<TerminalProfile>,
    cols: u16,
    rows: u16,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        let size = dimensions(cols, rows)?;
        db.check(&cwd)?;
        let scope = Scope {
            cwd,
            grant,
            profile,
        };
        let lease = db.terminal_permissions.lease(&scope)?;
        let cmd = command(&scope);
        let id = app.state::<Terminals>().start(scope, lease, size, cmd)?;
        Ok(json!({"id":id}))
    })
    .await
    .map_err(|_| FAILED)?
}

#[tauri::command]
pub(crate) async fn pty_read(
    terms: State<'_, Terminals>,
    id: String,
    grant: Grant,
    offset: u64,
) -> Result<Value> {
    let s = terms.get(&id, &grant)?;
    tauri::async_runtime::spawn_blocking(move || s.read(offset))
        .await
        .map_err(|_| CLOSED)?
}

#[tauri::command]
pub(crate) async fn pty_write(
    terms: State<'_, Terminals>,
    id: String,
    grant: Grant,
    text: String,
) -> Result<()> {
    terms.get(&id, &grant)?.send(text)
}

#[tauri::command]
pub(crate) async fn pty_resize(
    terms: State<'_, Terminals>,
    id: String,
    grant: Grant,
    cols: u16,
    rows: u16,
) -> Result<()> {
    let s = terms.get(&id, &grant)?;
    let size = dimensions(cols, rows)?;
    tauri::async_runtime::spawn_blocking(move || s.resize(size))
        .await
        .map_err(|_| CLOSED)?
}

#[tauri::command]
pub(crate) async fn pty_stop(app: tauri::AppHandle, id: String, grant: Grant) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Terminals>().stop(&id, &grant))
        .await
        .map_err(|_| CLOSED)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn fixture() -> (Value, Scope) {
        let cwd = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let grant = Grant {
            peer: "a".repeat(64),
            session: "b".repeat(32),
            key: "c".repeat(32),
        };
        let state = json!({"projects":[{"id":"demo","cwd":cwd,"tasks":[],"memo":[],"servers":[
            {"name":"demo","protocol":"ssh","host":"server.example.test","user":"demo","port":22,"dir":"/srv","agents":false}
        ]}],"network":{"enabled":true,"peers":[{"id":grant.peer,"session":grant.session,"grants":[
            {"pid":"demo","key":grant.key,"companion":true,"access":"project","terminal":true,"sshTerminal":true,"servers":true}
        ]}]}});
        (
            state,
            Scope {
                cwd,
                grant,
                profile: None,
            },
        )
    }

    #[test]
    fn only_durable_grants_authorize_and_old_leases_stay_revoked() {
        let (state, scope) = fixture();
        let db = Store::open(Path::new(":memory:")).unwrap();
        assert!(db.check(&scope.cwd).is_err());
        assert!(db.write(state.clone()).is_err());
        assert!(db.terminal_permissions.lease(&scope).is_err());
        db.register(&scope.cwd).unwrap();
        db.write(state.clone()).unwrap();
        let lease = db.terminal_permissions.lease(&scope).unwrap();
        db.write(state.clone()).unwrap();
        db.load().unwrap();
        assert_eq!(lease.strong_count(), 1);
        for path in [
            "/network/enabled",
            "/network/peers/0/session",
            "/network/peers/0/grants/0/access",
            "/network/peers/0/grants/0/terminal",
            "/network/peers/0/grants/0/key",
            "/network/peers/0/grants/0/pid",
        ] {
            let mut denied = state.clone();
            *denied.pointer_mut(path).unwrap() = Value::Null;
            db.write(denied).unwrap();
            assert!(db.terminal_permissions.lease(&scope).is_err(), "{path}");
            db.write(state.clone()).unwrap();
            assert_eq!(lease.strong_count(), 0);
            assert!(db.terminal_permissions.lease(&scope).is_ok());
        }
    }

    #[test]
    fn ssh_command_is_built_only_for_the_saved_visible_profile() {
        let (mut state, mut scope) = fixture();
        let auth = Permissions::default();
        let update =
            |data: &Value| auth.update(&data["network"], data["projects"].as_array().unwrap());
        update(&state);
        let saved = &state["projects"][0]["servers"][0];
        scope.profile = TerminalProfile::saved(saved);
        let lease = auth.lease(&scope).unwrap();
        // Inspect argv only. Never invoke ssh from a test.
        let cmd = command(&scope);
        let args: Vec<_> = cmd
            .get_argv()
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        for arg in [
            "-tt",
            "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes",
            "-oForwardAgent=no",
            "demo@server.example.test",
        ] {
            assert!(args.iter().any(|s| s == arg));
        }
        assert!(cmd.get_env("OPENAI_API_KEY").is_none());
        let mut bad = saved.clone();
        bad["phone"] = json!(false);
        assert!(TerminalProfile::saved(&bad).is_none());
        bad["user"] = json!("root");
        bad.as_object_mut().unwrap().remove("phone");
        assert!(TerminalProfile::saved(&bad).is_none());
        bad["phone"] = json!(true);
        assert!(TerminalProfile::saved(&bad).is_some());
        bad["protocol"] = json!("sftp");
        assert!(TerminalProfile::saved(&bad).is_none());
        state["projects"][0]["servers"][0]["port"] = json!(2222);
        update(&state);
        assert_eq!(lease.strong_count(), 0);
        assert!(auth.lease(&scope).is_err());
        scope.profile = TerminalProfile::saved(&state["projects"][0]["servers"][0]);
        assert!(auth.lease(&scope).is_ok());
        state["network"]["peers"][0]["grants"][0]["servers"] = json!(false);
        update(&state);
        assert!(auth.lease(&scope).is_err());
    }

    #[test]
    fn bounded_unicode_scrollback_handles_offsets_and_loss() {
        assert!(dimensions(9, 24).is_err());
        assert!(dimensions(80, 201).is_err());
        let mut out = Output::new();
        out.push(&"я".repeat(CHUNK / 2 - 1));
        out.push("🦊");
        let page = out.page(0).unwrap();
        assert_eq!(page["next"], CHUNK - 2);
        assert_eq!(page["more"], true);
        assert!(out.page(1).is_err());
        assert_eq!(out.page((CHUNK - 2) as u64).unwrap()["text"], "🦊");
        out.push(&"漢".repeat(BUFFER / 3));
        assert!(out.text.len() <= BUFFER);
        let page = out.page(0).unwrap();
        assert_eq!(page["dropped"], true);
        assert!(page["text"].as_str().unwrap().len() <= CHUNK);
        assert!(out.page(out.end() + 1).is_err());
    }

    #[cfg(unix)]
    fn loopback() -> (Terminals, Arc<()>, String, Grant) {
        let (_, scope) = fixture();
        let grant = scope.grant.clone();
        let registry = Terminals::default();
        let owner = Arc::new(());
        let mut cmd = CommandBuilder::new("/bin/cat");
        cmd.env_clear();
        cmd.cwd(&scope.cwd);
        let id = registry
            .start(
                scope,
                Arc::downgrade(&owner),
                dimensions(80, 24).unwrap(),
                cmd,
            )
            .unwrap();
        (registry, owner, id, grant)
    }

    #[test]
    #[cfg(unix)]
    fn pty_echo_resize_long_poll_and_eof() {
        let (terms, _owner, id, grant) = loopback();
        let s = terms.get(&id, &grant).unwrap();
        let mut other = grant.clone();
        other.key = "d".repeat(32);
        assert!(terms.get(&id, &other).is_err());
        assert!(terms.stop(&id, &other).is_err());
        s.resize(dimensions(110, 40).unwrap()).unwrap();
        let size = s
            .process
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .master
            .get_size()
            .unwrap();
        assert_eq!((size.cols, size.rows), (110, 40));
        let reader = s.clone();
        let first = thread::spawn(move || reader.read(0).unwrap());
        s.send("PTY_DEMO\n".into()).unwrap();
        let mut page = first.join().unwrap();
        let mut text = page["text"].as_str().unwrap().to_string();
        s.send("\x04".into()).unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        while page["done"] != true && Instant::now() < until {
            page = s.read(page["next"].as_u64().unwrap()).unwrap();
            text.push_str(page["text"].as_str().unwrap());
        }
        assert!(text.contains("PTY_DEMO"));
        assert_eq!(page["done"], true);
        assert_eq!(page["exit"], 0);
        terms.stop(&id, &grant).unwrap();
        assert!(terms.get(&id, &grant).is_err());
    }

    #[test]
    #[cfg(unix)]
    fn interactive_shell_preserves_directory_and_variables_between_inputs() {
        let (_, mut scope) = fixture();
        let grant = scope.grant.clone();
        let root = Path::new(&scope.cwd).join(format!(
            "herness-pty-{}-{}",
            std::process::id(),
            OsRng.next_u64()
        ));
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(root.join("first")).unwrap();
        std::fs::create_dir(root.join("second")).unwrap();
        scope.cwd = root.to_string_lossy().to_string();
        let mut shell = CommandBuilder::new("/bin/sh");
        shell.env_clear();
        shell.env("HISTFILE", "/dev/null");
        shell.env("PS1", "");
        shell.arg("-i");
        shell.cwd(&root);
        let terms = Terminals::default();
        let owner = Arc::new(());
        let id = terms
            .start(
                scope,
                Arc::downgrade(&owner),
                dimensions(80, 24).unwrap(),
                shell,
            )
            .unwrap();
        let session = terms.get(&id, &grant).unwrap();
        let mut offset = 0;
        let mut turn = |line: &str, expected: &str| {
            session.send(line.to_owned()).unwrap();
            let mut output = String::new();
            let until = Instant::now() + Duration::from_secs(5);
            while Instant::now() < until {
                let page = session.read(offset).unwrap();
                offset = page["next"].as_u64().unwrap();
                output.push_str(page["text"].as_str().unwrap());
                if output.contains(expected) {
                    return;
                }
                if page["done"] == true {
                    break;
                }
            }
            panic!("Interactive shell did not produce the expected marker");
        };
        turn(
            "cd first && spot=demo && printf '<%s:%s>\\n' \"$spot\" \"${PWD##*/}\"\n",
            "<demo:first>",
        );
        turn("test \"${PWD##*/}\" = first && cd ../second && printf '<%s:%s>\\n' \"$spot\" \"${PWD##*/}\"\n","<demo:second>");
        terms.stop(&id, &grant).unwrap();
        assert!(session.process.lock().unwrap().is_none());
        for dir in ["first", "second"] {
            std::fs::remove_dir(root.join(dir)).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn revocation_idle_and_stop_reap_the_process() {
        for mode in ["stop", "revoke", "idle", "shutdown"] {
            let (terms, owner, id, grant) = loopback();
            let s = terms.get(&id, &grant).unwrap();
            let pid = s
                .process
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .child
                .process_id()
                .unwrap();
            match mode {
                "stop" => terms.stop(&id, &grant).unwrap(),
                "revoke" => drop(owner),
                "idle" => s.output.lock().unwrap().touched = Instant::now() - IDLE,
                _ => terms.shutdown(),
            }
            let until = Instant::now() + Duration::from_secs(4);
            while Instant::now() < until && s.process.lock().unwrap().is_some() {
                thread::sleep(Duration::from_millis(25));
            }
            assert!(s.process.lock().unwrap().is_none(), "{mode}");
            // ECHILD means the terminal already collected the child's status.
            let result = unsafe { libc::waitpid(pid as i32, std::ptr::null_mut(), libc::WNOHANG) };
            let errno = std::io::Error::last_os_error().raw_os_error();
            assert_eq!(result, -1, "{mode}");
            assert_eq!(errno, Some(libc::ECHILD), "{mode}");
            assert!(s.send("closed".into()).is_err());
            assert!(s.read(0).is_err());
        }
    }
}
