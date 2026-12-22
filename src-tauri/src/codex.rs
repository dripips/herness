//! Each launch owns a process exclusively. Only an idle, compatible session
//! may be reused, with new permissions, questions and tools on every turn.
//! The webview never gets the raw RPC stream, account object or command output.
#[path = "connection.rs"]
mod connection;
pub use connection::Prepared;
#[cfg(all(test, unix))]
#[path = "fake_test.rs"]
mod fake_test;
#[path = "import.rs"]
pub mod import;
#[path = "questions.rs"]
mod questions;
#[path = "skill_input.rs"]
mod skill_input;
#[path = "codex/ssh.rs"]
mod ssh;

use questions::Questions;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

#[derive(serde::Deserialize)]
pub struct Run {
    #[serde(default)]
    pub computer: bool,
    #[serde(default)]
    pub memory: bool,
    #[serde(default, rename = "projectSkills")]
    pub project_skills: Vec<String>,
    #[serde(default, rename = "sshSudo")]
    pub ssh_sudo: Vec<String>,
    #[serde(default)]
    pub images: Vec<String>,
    pub cwd: String,
    pub prompt: String,
    pub model: String,
    pub effort: String,
    pub access: String,
    pub thread: Option<String>,
}

const CANCELLED: &str = "Запрос остановлен";
const RPC_TIMEOUT: Duration = Duration::from_secs(40);
const POLL: Duration = Duration::from_millis(100);

fn executable(p: &Path) -> bool {
    if !p.is_absolute() || !p.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(p).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(windows)]
    {
        p.extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    }
}

// Finder and the Windows desktop typically don't inherit a terminal's PATH.
fn binary() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("HERNESS_CODEX") {
        let path = PathBuf::from(path);
        return executable(&path)
            .then_some(path)
            .ok_or_else(|| "HERNESS_CODEX должен указывать на исполняемый файл Codex".into());
    }
    let exe = if cfg!(windows) { "codex.exe" } else { "codex" };
    let mut dirs: Vec<_> = env::var_os("PATH")
        .map(|path| {
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    #[cfg(target_os = "macos")]
    for path in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/Applications/Codex.app/Contents/Resources",
        "/Applications/ChatGPT.app/Contents/Resources",
    ] {
        dirs.push(path.into());
    }
    let home = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    if let Some(base) = &home {
        dirs.push(base.join(".local/bin"));
        dirs.push(base.join(".cargo/bin"));
    }
    #[cfg(windows)]
    if let Some(base) = env::var_os("APPDATA") {
        dirs.push(PathBuf::from(base).join("npm"));
    }
    for dir in dirs {
        let path = dir.join(exe);
        if executable(&path) {
            return Ok(path);
        }
        #[cfg(windows)]
        {
            // npm creates a .cmd shim. Start the native binary, avoiding cmd.exe.
            let (arch, pkg) = if cfg!(target_arch = "aarch64") {
                ("aarch64", "arm64")
            } else {
                ("x86_64", "x64")
            };
            let modules = dir.join("node_modules/@openai");
            let codex = modules.join("codex");
            let vendor = format!("vendor/{arch}-pc-windows-msvc/codex/codex.exe");
            let platform = format!("codex-win32-{pkg}");
            for root in [
                codex.join("node_modules/@openai").join(&platform),
                modules.join(&platform),
                codex,
            ] {
                let path = root.join(&vendor);
                if executable(&path) {
                    return Ok(path);
                }
            }
        }
    }
    if let Some(home) = home {
        let os = if cfg!(target_os = "macos") {
            "macos"
        } else {
            env::consts::OS
        };
        let platform = format!("{os}-{}", env::consts::ARCH);
        let mut versions = Vec::new();
        for host in [".vscode", ".vscode-insiders", ".cursor"] {
            if let Ok(entries) = fs::read_dir(home.join(host).join("extensions")) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let Some(version) = name
                        .to_str()
                        .and_then(|n| n.strip_prefix("openai.chatgpt-"))
                    else {
                        continue;
                    };
                    let path = entry.path().join("bin").join(&platform).join(exe);
                    if executable(&path) {
                        let number: Vec<u64> = version
                            .split(['.', '-'])
                            .map_while(|n| n.parse().ok())
                            .collect();
                        versions.push((number, path));
                    }
                }
            }
        }
        if let Some((_, path)) = versions.into_iter().max() {
            return Ok(path);
        }
    }
    Err("Codex CLI не найден. Установите Codex или задайте полный путь в HERNESS_CODEX.".into())
}

// GUI launches often receive only the system PATH. Let the CLI and its
// children find bundled ripgrep without changing the app or the user's shell.
fn codex_command(program: PathBuf) -> Command {
    let mut command = Command::new(&program);
    if let Some(path) = search_path(&program, env::var_os("PATH").as_deref()) {
        command.env("PATH", path);
    }
    command
}

fn search_path(program: &Path, current: Option<&std::ffi::OsStr>) -> Option<std::ffi::OsString> {
    let bin = program.parent().filter(|p| p.is_absolute())?;
    let name = if cfg!(windows) { "rg.exe" } else { "rg" };
    let mut paths: Vec<_> = current
        .map(|p| env::split_paths(p).collect())
        .unwrap_or_default();
    if paths.iter().any(|dir| executable(&dir.join(name))) {
        return None;
    }
    let mut candidates = vec![bin.to_owned()];
    if bin.ends_with("codex") {
        if let Some(root) = bin.parent() {
            candidates.push(root.join("path"));
        }
    }
    #[cfg(target_os = "macos")]
    candidates.extend(
        [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Applications/Codex.app/Contents/Resources",
            "/Applications/ChatGPT.app/Contents/Resources",
        ]
        .map(PathBuf::from),
    );
    let dir = candidates
        .into_iter()
        .find(|dir| executable(&dir.join(name)))?;
    paths.push(dir);
    env::join_paths(paths).ok()
}

fn denial(id: &Value, method: &str) -> Value {
    let result = match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            json!({"decision":"decline"})
        }
        "item/permissions/requestApproval" => json!({"permissions":{}, "scope":"turn"}),
        "applyPatchApproval" | "execCommandApproval" => json!({"decision":"abort"}),
        "mcpServer/elicitation/request" => json!({"action":"decline"}),
        "item/tool/requestUserInput" => json!({"answers":{}}),
        _ => {
            return json!({"id":id, "error":{"code":-32601,"message":"Unsupported client request"}})
        }
    };
    json!({"id":id,"result":result})
}

// No session grants. Only the current project's foreground turn can prompt.
struct Review {
    cwd: String,
    thread: String,
    turn: String,
    files: std::collections::HashMap<String, String>,
}

fn presentable(s: &str) -> bool {
    !s.trim().is_empty()
        && !s.chars().any(|c| {
            (c.is_control() && c != '\n' && c != '\t')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
}

impl Review {
    fn matches(&self, p: &Value) -> bool {
        p["threadId"] == self.thread && p["turnId"] == self.turn
    }
    fn observe(&mut self, msg: &Value) {
        let p = &msg["params"];
        if !self.matches(p) {
            return;
        }
        let item = &p["item"];
        if item["type"] != "fileChange" {
            return;
        }
        let Some(id) = item["id"].as_str() else {
            return;
        };
        self.files.remove(id);
        if msg["method"] != "item/started" {
            return;
        }
        let Some(changes) = item["changes"].as_array() else {
            return;
        };
        let mut paths = String::new();
        for change in changes {
            let Some(path) = change["path"].as_str().filter(|s| presentable(s)) else {
                return;
            };
            let verb = match change["kind"]["type"].as_str() {
                Some("update") => "Изменить",
                Some("delete") => "Удалить",
                Some("add") => "Создать",
                _ => return,
            };
            paths.push_str(&format!("{verb}  {path}\n"));
            if let Some(target) = change["kind"]["move_path"].as_str() {
                if !presentable(target) {
                    return;
                }
                paths.push_str(&format!("Переместить в  {target}\n"))
            }
        }
        if !paths.is_empty() {
            self.files.insert(id.into(), paths);
        }
    }

    fn details(&mut self, method: &str, p: &Value) -> Option<String> {
        if !self.matches(p) || !p["grantRoot"].is_null() {
            return None;
        }
        let id = p["itemId"].as_str().filter(|s| !s.is_empty())?;
        let reason = p["reason"].as_str().unwrap_or("Причина не указана.");
        let content = match method {
            "item/commandExecution/requestApproval" => {
                if !p["kind"].is_null() && p["kind"] != "command" {
                    return None;
                }
                let cmd = p["command"].as_str().filter(|s| presentable(s))?;
                let cwd = p["cwd"].as_str().filter(|s| presentable(s))?;
                if !Path::new(cwd).is_absolute() {
                    return None;
                }
                let mut text = format!("Каталог\n{cwd}\n\nКоманда\n{cmd}");
                if !p["networkApprovalContext"].is_null() {
                    text.push_str(&format!(
                        "\n\nСеть\n{}",
                        p["networkApprovalContext"]["host"].as_str()?
                    ));
                }
                text
            }
            "item/fileChange/requestApproval" => {
                format!("Проект\n{}\n\nФайлы\n{}", self.cwd, self.files.remove(id)?)
            }
            _ => return None,
        };
        let details=format!("{content}\n\nОбоснование от агента\n{reason}\n\nРазрешить однократно за пределами ограничений проекта?");
        // A truncated command would make the user's decision ambiguous.
        (presentable(&details) && details.chars().count() <= 1800 && details.lines().count() <= 28)
            .then_some(details)
    }
}

#[cfg(not(test))]
fn confirm(details: String) -> bool {
    rfd::MessageDialog::new()
        .set_title("Herness · Запрос Codex")
        .set_level(rfd::MessageLevel::Warning)
        .set_description(details)
        .set_buttons(rfd::MessageButtons::YesNo)
        .show()
        == rfd::MessageDialogResult::Yes
}

#[cfg(test)]
fn confirm(_: String) -> bool {
    false
}

struct Wire {
    child: Child,
    messages: mpsc::Receiver<Result<Value, String>>,
    next_id: u64,
    // These optional identifiers stay in native memory only.
    owner: Option<[String; 2]>,
}

struct Server<'a> {
    reusable: bool,
    updated_limits: serde_json::Map<String, Value>,
    wire: Option<Wire>,
    sink: &'a mut dyn FnMut(Value),
    cancel: &'a AtomicBool,
    computer: Option<crate::computer::Session>,
    review: Option<Review>,
    questions: Option<Questions>,
    early_events: std::collections::VecDeque<Value>,
}

impl Drop for Server<'_> {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            if let Some(q) = &mut self.questions {
                q.close(self.sink)
            }
        }
    }
}

impl Drop for Wire {
    fn drop(&mut self) {
        // EOF asks the server to flush thread history. Always reap it, even on an RPC error.
        drop(self.child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl<'a> Server<'a> {
    fn attach(wire: Wire, cancel: &'a AtomicBool, sink: &'a mut dyn FnMut(Value)) -> Self {
        Self {
            reusable: true,
            updated_limits: Default::default(),
            wire: Some(wire),
            sink,
            cancel,
            computer: None,
            review: None,
            questions: None,
            early_events: Default::default(),
        }
    }
    fn io(&mut self) -> &mut Wire {
        self.wire.as_mut().expect("connected before handoff")
    }
    fn open(cancel: &'a AtomicBool, sink: &'a mut dyn FnMut(Value)) -> Result<Self, String> {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        #[cfg(all(test, unix))]
        let mut cmd = fake_test::command().map_or_else(|| binary().map(codex_command), Ok)?;
        #[cfg(not(all(test, unix)))]
        let mut cmd = codex_command(binary()?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let child = cmd
            .args(["app-server", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Не удалось запустить Codex CLI: {e}"))?;
        let (tx, messages) = mpsc::sync_channel(64);
        // Own the process before any more fallible setup, so failed pipe
        // or reader initialization also closes and reaps it.
        let mut wire = Wire {
            child,
            messages,
            next_id: 0,
            owner: None,
        };
        let stdout = wire.child.stdout.take().ok_or("Недоступен вывод Codex")?;
        std::thread::Builder::new()
            .name("herness-codex".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let parsed = line
                        .map_err(|_| "Поток Codex прерван".to_string())
                        .and_then(|s| {
                            serde_json::from_str::<Value>(&s)
                                .map_err(|_| "Некорректный ответ Codex".to_string())
                        });
                    if tx.send(parsed).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        let mut server = Self::attach(wire, cancel, sink);
        server.call(
            "initialize",
            json!({
                "clientInfo":{"name":"herness","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{"experimentalApi":true}
            }),
        )?;
        server.send(json!({"method":"initialized"}))?;
        Ok(server)
    }

    fn send(&mut self, value: Value) -> Result<(), String> {
        let stdin = self.io().child.stdin.as_mut().ok_or("Канал Codex закрыт")?;
        writeln!(stdin, "{value}")
            .and_then(|_| stdin.flush())
            .map_err(|_| "Не удалось отправить запрос Codex".into())
    }

    fn receive(&mut self, deadline: Option<Instant>) -> Result<Value, String> {
        let msg = self.read_message(deadline)?;
        let p = &msg["params"];
        match msg["method"].as_str() {
            // Account notifications have no turnId and can precede the
            // turn/start reply. Keep only the numeric, potentially sparse delta.
            Some("account/rateLimits/updated") => {
                let updates = quota_fields(&p["rateLimits"]);
                if !updates.is_empty() {
                    (self.sink)(json!({"kind":"limits","update":updates}));
                    self.updated_limits.extend(updates);
                }
            }
            Some("thread/closed") => self.reusable = false,
            Some("thread/status/changed")
                if matches!(
                    p["status"]["type"].as_str(),
                    Some("notLoaded" | "systemError")
                ) =>
            {
                self.reusable = false
            }
            Some("item/started" | "item/completed") if delegated(&p["item"]) => {
                self.reusable = false
            }
            _ => {}
        }
        Ok(msg)
    }

    fn read_message(&mut self, deadline: Option<Instant>) -> Result<Value, String> {
        loop {
            if self.cancel.load(Ordering::Acquire) {
                return Err(CANCELLED.into());
            }
            if deadline.is_some_and(|at| Instant::now() >= at) {
                return Err("Истекло время ожидания Codex".into());
            }
            if deadline.is_none() {
                // Prioritize queued server notifications such as serverRequest/resolved.
                if let Some(early) = self.early_events.pop_front() {
                    return Ok(early);
                }
                if let Ok(incoming) = self.io().messages.try_recv() {
                    return incoming;
                }
                if let Some(q) = &mut self.questions {
                    if let Some(response) = q.poll(self.sink) {
                        if self.cancel.load(Ordering::Acquire) {
                            return Err(CANCELLED.into());
                        }
                        self.send(response)?;
                        continue;
                    }
                }
            }
            match self.io().messages.recv_timeout(POLL) {
                Ok(value) => return value,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("Codex завершился до ответа".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
            }
        }
    }

    fn next_turn_event<F: FnMut(&Value) -> Result<Value, String>>(
        &mut self,
        thread: &str,
        turn: &str,
        tool: &mut crate::context::Tool<F>,
        sudo: &mut ssh::Tool<'_>,
    ) -> Result<Value, String> {
        loop {
            let msg = self.receive(None)?;
            if let (Some(id), Some(method)) = (msg.get("id"), msg["method"].as_str()) {
                if method == "item/tool/call" {
                    if msg["params"]["tool"] == ssh::NAME {
                        let reply = sudo.respond(&msg["params"], self.cancel, self.sink);
                        if self.cancel.load(Ordering::Acquire) {
                            return Err(CANCELLED.into());
                        }
                        self.send(json!({"id":id,"result":reply}))?;
                        continue;
                    }
                    if msg["params"]["tool"] == "herness_computer" {
                        let reply = crate::computer::respond(
                            self.computer.as_mut(),
                            &msg["params"],
                            thread,
                            turn,
                            self.cancel,
                            self.sink,
                        );
                        if self.cancel.load(Ordering::Acquire) {
                            return Err(CANCELLED.into());
                        }
                        self.send(json!({"id":id,"result":reply}))?;
                        continue;
                    }
                    let reply = tool.respond(&msg["params"], thread, turn);
                    if reply["success"] == true {
                        (self.sink)(json!({"kind":"status","text":"Поиск в памяти проекта"}));
                    }
                    self.send(json!({"id":id,"result":reply}))?;
                    continue;
                }
                if method == questions::METHOD {
                    if self
                        .questions
                        .as_mut()
                        .is_some_and(|q| q.register(&msg, self.sink))
                    {
                        continue;
                    }
                    self.send(denial(id, method))?;
                    (self.sink)(
                        json!({"kind":"status","text":"Этот запрос нельзя передать в чат. Ответ не отправлен."}),
                    );
                    continue;
                }
                let details = self
                    .review
                    .as_mut()
                    .and_then(|r| r.details(method, &msg["params"]));
                if details.is_some() {
                    (self.sink)(
                        json!({"kind":"approval","text":"Требуется локальное подтверждение"}),
                    );
                }
                if !self.cancel.load(Ordering::Acquire)
                    && details.is_some_and(confirm)
                    && !self.cancel.load(Ordering::Acquire)
                {
                    self.send(json!({"id":id,"result":{"decision":"accept"}}))?;
                    (self.sink)(json!({"kind":"status","text":"Действие разрешено один раз."}));
                } else {
                    self.send(denial(id, method))?;
                    (self.sink)(
                        json!({"kind":"status","text":"Дополнительный запрос Codex отклонён. Права не изменены."}),
                    );
                }
                continue;
            }
            if let Some(q) = &mut self.questions {
                q.observe(&msg, self.sink)
            }
            if let Some(review) = &mut self.review {
                review.observe(&msg)
            }
            return Ok(msg);
        }
    }

    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.call_for(method, params, RPC_TIMEOUT)
    }

    fn call_for(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        self.io().next_id += 1;
        let id = self.io().next_id;
        self.send(json!({"id":id,"method":method,"params":params}))?;
        let deadline = Instant::now() + timeout;
        loop {
            let msg = self.receive(Some(deadline))?;
            // Incoming requests and responses can have the same ID. Don't expose a
            // question until turn/start has established the turn it belongs to.
            if let Some(request) = msg["method"].as_str() {
                if method == "turn/start" && msg["params"]["threadId"].is_string() {
                    self.early_events.push_back(msg);
                } else if let Some(id) = msg.get("id") {
                    self.send(denial(id, request))?;
                }
                continue;
            }
            if msg["id"].as_u64() == Some(id) {
                if let Some(result) = msg.get("result") {
                    return Ok(result.clone());
                }
                let detail = match method {
                    "thread/start" | "thread/resume" | "turn/start" => msg["error"]["message"]
                        .as_str()
                        .unwrap_or("ошибка протокола"),
                    _ => "проверьте версию Codex и вход через ChatGPT",
                };
                return Err(format!(
                    "Codex {method}: {}",
                    detail.chars().take(500).collect::<String>()
                ));
            }
        }
    }

    // A fileId is a durable Codex attachment, never a pathname. Read it
    // through the existing session and only for a generated item it reported.
    fn hydrate_images(&mut self, thread: &str, turn: &str, items: &mut [Value]) {
        let deadline = Instant::now() + Duration::from_secs(12);
        for item in items {
            if item["failed"] == true || item["result"].as_str().is_some_and(|s| !s.is_empty()) {
                continue;
            }
            let Some(timeout) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let params = json!({"threadId":thread,"turnId":turn,"itemId":item["id"],"index":0});
            if let Ok(mut reply) = self.call_for("thread/images/read", params, timeout) {
                if reply["result"]
                    .as_str()
                    .is_some_and(|data| data.len() <= crate::store::generated::MAX_ENCODED)
                {
                    item["result"] = reply["result"].take();
                }
            }
        }
    }

    fn auth(&mut self) -> Result<String, String> {
        let timeout = if self.io().owner.is_some() {
            Duration::from_secs(2)
        } else {
            RPC_TIMEOUT
        };
        let account = self.call_for("account/read", json!({"refreshToken":false}), timeout)?;
        let auth = account["account"]["type"].as_str().unwrap_or("none");
        if auth == "chatgpt" {
            let owner = [
                &account["userId"],
                &account["workspaceRouting"]["chatgptAccountId"],
            ]
            .map(|v| v.as_str().unwrap_or_default().to_owned());
            if self.io().owner.as_ref().is_some_and(|old| *old != owner) {
                return Ok("changed".into());
            }
            self.io().owner = Some(owner);
        }
        Ok(auth.into())
    }

    fn interrupt(&mut self, thread: &str, turn: &str) {
        self.io().next_id += 1;
        let id = self.io().next_id;
        if self
            .send(json!({"method":"turn/interrupt","id":id,
            "params":{"threadId":thread,"turnId":turn}}))
            .is_err()
        {
            return;
        }
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until {
            match self.io().messages.recv_timeout(POLL) {
                Ok(Ok(msg))
                    if msg["method"] == "turn/completed"
                        && msg["params"]["threadId"] == thread
                        && msg["params"]["turn"]["id"] == turn =>
                {
                    break
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                _ => {}
            }
        }
    }
}

fn delegated(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("collabAgentToolCall" | "subAgentActivity")
    )
}

fn quota_fields(rate: &Value) -> serde_json::Map<String, Value> {
    let mut update = serde_json::Map::new();
    for (field, second) in [
        ("usedPercent", "secondaryUsedPercent"),
        ("resetsAt", "secondaryResetsAt"),
        ("windowDurationMins", "secondaryWindowDurationMins"),
    ] {
        for (window, key) in [("primary", field), ("secondary", second)] {
            if rate[window][field].is_number() {
                update.insert(key.into(), rate[window][field].clone());
            }
        }
    }
    update
}

fn limits(result: &Value) -> Value {
    let update = quota_fields(&result["rateLimits"]);
    if update.contains_key("usedPercent") {
        Value::Object(update)
    } else {
        Value::Null
    }
}

// This short-lived read never checks out or invalidates any running or parked session.
pub fn refresh_limits() -> Result<Value, String> {
    let cancel = AtomicBool::new(false);
    let mut ignore = |_| {};
    let mut server = Server::open(&cancel, &mut ignore)?;
    if server.auth()? != "chatgpt" {
        return Err("Проверь вход в Codex.".into());
    }
    let r = server.call_for(
        "account/rateLimits/read",
        Value::Null,
        Duration::from_secs(8),
    )?;
    Ok(limits(&r))
}

pub fn open_cli(cwd: &str, read_only: bool) -> Result<(), String> {
    let program = binary()?;
    let mode = if read_only {
        "read-only"
    } else {
        "workspace-write"
    };
    let approval = if read_only { "never" } else { "on-request" };
    let fail =
        "Не удалось открыть терминал с Codex. Проверь разрешения и установку CLI.".to_string();
    #[cfg(target_os = "macos")]
    {
        let script = r#"on run args
            set folder to quoted form of (item 1 of args)
            set cli to quoted form of (item 2 of args)
            set flags to " --sandbox " & (item 3 of args) & " --ask-for-approval " & (item 4 of args)
            tell application "Terminal"
                activate
                do script "cd -- " & folder & " && " & cli & flags
            end tell
        end run"#;
        let result = Command::new("/usr/bin/osascript")
            .args(["-e", script, "--", cwd])
            .arg(program)
            .args([mode, approval])
            .output()
            .map_err(|_| fail.clone())?;
        if result.status.success() {
            return Ok(());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if program
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            let mut child = Command::new(program)
                .args(["--sandbox", mode, "--ask-for-approval", approval])
                .current_dir(cwd)
                .creation_flags(0x10)
                .spawn()
                .map_err(|_| fail.clone())?;
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(());
        }
    }
    Err(fail)
}

// Export only the fields used for routing. Catalog notices, upgrade copy,
// provider access metadata and pagination tokens stay outside the webview.
fn model_info(entry: &Value) -> Option<Value> {
    let id = entry["id"].as_str().filter(|s| !s.trim().is_empty())?;
    if entry.get("hidden").is_some_and(|hidden| hidden != false) {
        return None;
    }
    let mut efforts = Vec::new();
    for option in entry["supportedReasoningEfforts"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let Some(value) = option["reasoningEffort"]
            .as_str()
            .or_else(|| option.as_str())
        {
            if !value.trim().is_empty() && !efforts.contains(&value) {
                efforts.push(value);
            }
        }
    }
    // The v2 Model schema defaults to text and image when this field is absent.
    // Respect an explicitly empty list and models advertising text alone.
    let mut modalities = Vec::new();
    if let Some(values) = entry.get("inputModalities") {
        for value in values
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if matches!(value, "text" | "image" | "audio") && !modalities.contains(&value) {
                modalities.push(value);
            }
        }
    } else {
        modalities.extend(["text", "image"]);
    }
    Some(json!({
        "id":id,
        "model":entry["model"].as_str().unwrap_or(id),
        "displayName":entry["displayName"].as_str().unwrap_or(id),
        "description":entry["description"].as_str().unwrap_or_default(),
        "modelSpecialty":entry["modelSpecialty"].as_str(),
        "isDefault":entry["isDefault"].as_bool().unwrap_or(false),
        "defaultReasoningEffort":entry["defaultReasoningEffort"].as_str(),
        "supportedReasoningEfforts":efforts,
        "inputModalities":modalities
    }))
}

fn model_list(server: &mut Server<'_>) -> Result<Vec<Value>, String> {
    let mut info = Vec::new();
    let mut ids = HashSet::new();
    let mut cursors = HashSet::new();
    let mut params = json!({"includeHidden":false});
    loop {
        let page = server.call("model/list", params.clone())?;
        let rows = page["data"]
            .as_array()
            .ok_or("Codex не вернул список моделей.")?;
        for item in rows.iter().filter_map(model_info) {
            if ids.insert(item["id"].clone()) {
                info.push(item);
            }
        }
        let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(info);
        };
        if !cursors.insert(cursor.to_owned()) {
            return Err("Codex повторил страницу списка моделей.".into());
        }
        params["cursor"] = json!(cursor);
    }
}

#[cfg(test)]
pub fn inspect() -> Result<Value, String> {
    inspect_for(None)
}
pub fn inspect_for(ready: Option<&Prepared>) -> Result<Value, String> {
    let generation = ready.map_or(0, Prepared::clear);
    let cancel = AtomicBool::new(false);
    let mut ignore = |_| {};
    let mut server = Server::open(&cancel, &mut ignore)?;
    let auth = server.auth()?;
    let info = model_list(&mut server)?;
    let models: Vec<_> = info.iter().map(|m| &m["id"]).collect();
    let rate = if auth == "chatgpt" {
        server
            .call("account/rateLimits/read", Value::Null)
            .map(|r| limits(&r))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    if let Some(slot) = ready.filter(|_| auth == "chatgpt" && !models.is_empty()) {
        if let Some(wire) = server.wire.take() {
            slot.prime(wire, generation);
        }
    }
    Ok(json!({"auth":auth,"models":models,"modelInfo":info,"limits":rate,"quotaPolling":true}))
}

struct Access {
    sandbox: &'static str,
    approval: &'static str,
    policy: Value,
}

impl Access {
    fn parse(name: &str) -> Result<Self, String> {
        let (sandbox, approval, policy) = match name {
            "read" => (
                "read-only",
                "never",
                json!({"type":"readOnly","networkAccess":false}),
            ),
            "project" => (
                "workspace-write",
                "on-request",
                json!({"type":"workspaceWrite","networkAccess":false,"writableRoots":[]}),
            ),
            "full" => (
                "danger-full-access",
                "never",
                json!({"type":"dangerFullAccess"}),
            ),
            _ => return Err("Неизвестный режим доступа".into()),
        };
        Ok(Self {
            sandbox,
            approval,
            policy,
        })
    }

    fn check(&self, reply: &Value) -> Result<(), String> {
        let sandbox = &reply["sandbox"];
        if reply["approvalPolicy"] != self.approval
            || (self.approval == "on-request" && reply["approvalsReviewer"] != "user")
            || sandbox["type"] != self.policy["type"]
            || (self.sandbox != "danger-full-access"
                && (sandbox["networkAccess"] == true
                    || sandbox["writableRoots"]
                        .as_array()
                        .is_some_and(|roots| !roots.is_empty())))
        {
            return Err("Codex не подтвердил запрошенные ограничения. Запрос не запущен.".into());
        }
        Ok(())
    }
}

fn at_capacity(error: &Value) -> bool {
    // CLI versions can put the reason in the details of a generic retry.
    // Do not forward those details to the webview or conflate quota with load.
    if error["codexErrorInfo"] == "serverOverloaded" {
        return true;
    }
    [&error["message"], &error["additionalDetails"]]
        .iter()
        .any(|v| {
            v.as_str()
                .is_some_and(|s| s.to_ascii_lowercase().contains("model is at capacity"))
        })
}

fn turn_error(error: &Value, fallback: &str) -> String {
    if at_capacity(error) {
        return "Выбранная модель Codex сейчас перегружена. Проверь уже внесённые изменения и повтори запрос позже.".into();
    }
    error["message"]
        .as_str()
        .unwrap_or(fallback)
        .chars()
        .take(500)
        .collect()
}

#[derive(Default)]
struct Output {
    generated: Vec<Value>,
    clarification: Option<String>,
    final_text: String,
    last_text: String,
    streamed: String,
    item: String,
    // Delta notifications identify the item but carry no phase. Only active
    // public comments have a buffer. Closed or hidden items stay excluded.
    comments: std::collections::HashMap<String, Option<String>>,
    tokens: u64,
    observed: std::collections::HashSet<String>,
    anonymous: std::collections::HashMap<String, usize>,
}

impl Output {
    // The final snapshot can replay streamed items, or contain the only copy.
    // Without an ID match by occurrence, so repeated test runs are still visible.
    fn observe(&mut self, item: &Value, cwd: &Path, snapshot: bool, sink: &mut dyn FnMut(Value)) {
        if let Some(image) = crate::store::generated::source(item) {
            // A final snapshot may add a savedPath missing from the streamed item.
            if let Some(old) = self.generated.iter_mut().find(|i| i["id"] == image["id"]) {
                for k in ["result", "savedPath", "fileId", "generationId"] {
                    if image[k].as_str().is_some_and(|s| !s.is_empty()) {
                        old[k] = image[k].clone()
                    }
                }
            } else if self.generated.len() < 8 {
                self.generated.push(image);
            }
        }
        let id = item["id"].as_str().filter(|id| !id.is_empty());
        if let Some(id) = id {
            if !self.observed.insert(id.to_owned()) {
                return;
            }
            if snapshot {
                if let Some(action) = crate::activity::completed_action(item, cwd) {
                    sink(action);
                }
            }
        }
        let Some(record) = evidence(item, cwd) else {
            return;
        };
        if id.is_none() {
            let count = self.anonymous.entry(record.to_string()).or_default();
            if !snapshot {
                *count += 1;
            } else if *count > 0 {
                *count -= 1;
                return;
            }
        }
        sink(record);
    }

    fn separate_message(&mut self, item: &Value, started: bool) -> bool {
        let visible = crate::activity::visible_message(item);
        let id = item["id"].as_str();
        if visible
            && item["phase"] != "commentary"
            && !id.is_some_and(|id| self.comments.contains_key(id))
        {
            return false;
        }
        if let Some(id) = id {
            self.comments
                .insert(id.into(), (started && visible).then(String::new));
            // Some servers only classify the message at completion. Never
            // use its earlier tokens as a fallback terminal answer.
            if self.item == id {
                self.streamed.clear();
                self.item.clear();
            }
        }
        true
    }

    fn accept_item(&mut self, item: &Value) {
        if let Some(text) = crate::activity::clarification(item) {
            self.clarification = Some(text);
        }
        if item["type"] != "agentMessage" || self.separate_message(item, false) {
            return;
        }
        let Some(text) = item["text"].as_str().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        if item["phase"] == "final_answer" {
            self.final_text = text.to_owned();
        } else {
            self.last_text = text.to_owned();
        }
    }

    fn message_delta(&mut self, p: &Value, sink: &mut dyn FnMut(Value)) {
        let Some(text) = p["delta"].as_str() else {
            return;
        };
        if let Some(id) = p["itemId"].as_str() {
            if let Some(comment) = self.comments.get_mut(id) {
                let Some(buffer) = comment else { return };
                if buffer.len() + text.len() <= crate::activity::MAX_TEXT_BYTES {
                    buffer.push_str(text);
                    crate::activity::comment(id, buffer, sink);
                } else {
                    *comment = None;
                }
                return;
            }
            if id != self.item {
                if !self.item.is_empty() {
                    sink(json!({"kind":"delta","text":"\n\n"}));
                }
                self.streamed.clear();
                self.item = id.into();
            }
        } else if !self.comments.is_empty() {
            // Legacy deltas without an ID are ambiguous in a mixed stream.
            return;
        }
        self.streamed.push_str(text);
        sink(json!({"kind":"delta","text":text}));
    }

    fn finish(
        mut self,
        thread: &str,
        turn: &Value,
        cwd: &Path,
        sink: &mut dyn FnMut(Value),
    ) -> Result<Value, String> {
        for item in turn["items"].as_array().into_iter().flatten() {
            self.observe(item, cwd, true, sink);
            self.accept_item(item);
        }
        match turn["status"].as_str() {
            Some("completed") => {}
            Some("interrupted") => return Err(CANCELLED.into()),
            _ => return Err(turn_error(&turn["error"], "Codex не завершил задачу")),
        }
        let text = [self.final_text, self.last_text, self.streamed]
            .into_iter()
            .find(|s| !s.trim().is_empty())
            .or(self.clarification)
            .or_else(|| (!self.generated.is_empty()).then(String::new))
            .ok_or("Codex завершил ход без текстового ответа")?;
        let mut result = json!({"text":text,"thread":thread,"tokens":self.tokens});
        if !self.generated.is_empty() {
            // Consumed by the native launch handler before returning to the UI.
            result["_generated"] = Value::Array(self.generated);
        }
        Ok(result)
    }

    fn event(&mut self, msg: &Value, thread: &str, turn: &str, sink: &mut dyn FnMut(Value)) {
        let p = &msg["params"];
        if p["threadId"] != thread || p["turnId"] != turn {
            return;
        }
        match msg["method"].as_str() {
            Some("item/agentMessage/delta") => self.message_delta(p, sink),
            Some("item/completed") => self.accept_item(&p["item"]),
            Some("item/started") => {
                let item = &p["item"];
                let text = match item["type"].as_str() {
                    Some("agentMessage") => {
                        if self.separate_message(item, true) || item["phase"] != "final_answer" {
                            return;
                        }
                        "Пишу ответ"
                    }
                    Some("commandExecution") => "Выполняется команда",
                    Some("fileChange") => "Изменяются файлы",
                    Some("collabAgentToolCall") => "К работе подключается агент",
                    Some("mcpToolCall") => "Вызов инструмента",
                    Some("webSearch") => "Поиск информации",
                    Some("imageGeneration") => "Создаю изображение",
                    _ => return,
                };
                sink(json!({"kind":"status","text":text}));
            }
            Some("thread/tokenUsage/updated") => {
                if let Some(n) = p["tokenUsage"]["total"]["totalTokens"].as_u64() {
                    self.tokens = n
                }
            }
            Some("error") if p["willRetry"] == true => {
                let (retry, status) = if at_capacity(&p["error"]) {
                    ("capacity", "Модель перегружена · Codex ждёт повтора")
                } else {
                    ("connection", "Повторное подключение Codex")
                };
                sink(json!({"kind":"status","text":status,"retry":retry}))
            }
            _ => {}
        }
    }
}

// Inspect command positions only. Never run the shell, expand variables or store its arguments.
pub(crate) fn test_command(command: &str, allow_shell: bool) -> Option<(&'static str, bool)> {
    let command = command.trim();
    // Skip scripts with substitutions or here-documents rather than interpreting their contents.
    if command.len() > 32768
        || command.contains("<<")
        || command.contains("$(")
        || command.contains('\x60')
    {
        return None;
    }
    let mut chars = command.chars().peekable();
    let mut quote = None;
    let mut word = None::<String>;
    let mut words = Vec::new();
    let mut compound = false;
    let mut found = None;
    while let Some(c) = chars.next() {
        if c == '\\'
            && quote != Some('\'')
            && chars.peek().is_some_and(|c| " \t\\'\"|&;#".contains(*c))
        {
            word.get_or_insert_default().push(chars.next()?);
        } else if quote == Some(c) {
            quote = None;
        } else if quote.is_some() {
            word.get_or_insert_default().push(c);
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
            word.get_or_insert_default();
        } else if c == '#' && word.is_none() {
            while chars.peek().is_some_and(|c| *c != '\n') {
                chars.next();
            }
        } else if c.is_whitespace() || matches!(c, ';' | '&' | '|') {
            words.extend(word.take());
            if matches!(c, ';' | '&' | '|' | '\n') {
                compound = true;
                found = found.or_else(|| test_runner(&words, allow_shell));
                words.clear();
            }
        } else {
            word.get_or_insert_default().push(c);
        }
    }
    if quote.is_some() {
        return None;
    }
    words.extend(word);
    let (runner, direct) = found.or_else(|| test_runner(&words, allow_shell))?;
    Some((runner, direct && !compound))
}

fn test_runner(mut words: &[String], allow_shell: bool) -> Option<(&'static str, bool)> {
    if words.first().is_some_and(|s| s == "env") {
        words = &words[1..];
    }
    while let Some((key, _)) = words.first()?.split_once('=') {
        if key.is_empty() || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
        words = &words[1..];
    }
    let (program, args) = words.split_first()?;
    let bin = program.rsplit(['/', '\\']).next()?;
    let bin = bin
        .strip_suffix(".exe")
        .or_else(|| bin.strip_suffix(".cmd"))
        .unwrap_or(bin);
    let arg = |i: usize| args.get(i).map_or("", String::as_str);
    if allow_shell {
        match bin {
            "sh" | "bash" | "zsh" | "dash" if matches!(arg(0), "-c" | "-lc") => {
                return test_command(arg(1), false);
            }
            "powershell" | "pwsh" | "cmd" => {
                let i = args.iter().position(|a| {
                    !matches!(
                        a.to_ascii_lowercase().as_str(),
                        "-nologo" | "-noprofile" | "-noninteractive" | "/d" | "/s"
                    )
                })?;
                if !matches!(
                    args[i].to_ascii_lowercase().as_str(),
                    "-command" | "/c" | "-c"
                ) {
                    return None;
                }
                return match &args[i + 1..] {
                    [script] => test_command(script, false),
                    rest => test_runner(rest, false),
                };
            }
            _ => {}
        }
    }
    let runner = match (bin, arg(0), arg(1)) {
        ("cargo", "test", _) => "cargo test",
        ("npm", "test", _) => "npm test",
        ("npm", "run", "test") => "npm run test",
        ("pnpm", "test", _) => "pnpm test",
        ("pnpm", "run", "test") => "pnpm run test",
        ("yarn", "test", _) => "yarn test",
        ("yarn", "run", "test") => "yarn run test",
        ("go", "test", _) => "go test",
        ("dotnet", "test", _) => "dotnet test",
        ("flutter", "test", _) => "flutter test",
        ("node", "--test", _) => "node --test",
        ("pytest", _, _) | ("python" | "python3" | "py", "-m", "pytest") => "pytest",
        ("jest", _, _) | ("npx" | "pnpm" | "yarn", "jest", _) => "jest",
        ("vitest", _, _) | ("npx" | "pnpm" | "yarn", "vitest", _) => "vitest",
        ("playwright", "test", _) | ("npx" | "pnpm" | "yarn", "playwright", "test") => {
            "playwright test"
        }
        _ => return None,
    };
    if args.iter().any(|a| {
        matches!(
            a.as_str(),
            "--help"
                | "--version"
                | "--no-run"
                | "--collect-only"
                | "--list"
                | "--listTests"
                | "--list-tests"
                | "--dry-run"
        )
    }) {
        return None;
    }
    Some((runner, true))
}

// Store only relative filenames and test exit status. Never record CLI arguments, output or diffs.
fn evidence(item: &Value, cwd: &Path) -> Option<Value> {
    match item["type"].as_str()? {
        "fileChange" if item["status"] == "completed" => {
            let files: Vec<_> = item["changes"]
                .as_array()?
                .iter()
                .filter_map(|change| {
                    let raw = Path::new(change["path"].as_str()?);
                    let rel = if raw.is_absolute() {
                        raw.strip_prefix(cwd).ok()?
                    } else {
                        raw
                    };
                    if rel
                        .components()
                        .any(|c| !matches!(c, std::path::Component::Normal(_)))
                    {
                        return None;
                    }
                    let file = rel.to_str()?;
                    let name = file.to_lowercase();
                    if file.is_empty()
                        || file.len() > 280
                        || file.chars().any(char::is_control)
                        || crate::store::sensitive(file)
                        || [".env", "secret", "credential", ".pem", ".key", "id_rsa"]
                            .iter()
                            .any(|s| name.contains(s))
                    {
                        return None;
                    }
                    Some(file)
                })
                .take(24)
                .collect();
            if files.is_empty() {
                return None;
            }
            Some(
                json!({"kind":"observation","activity":"files","text":format!("Изменены файлы · {}", files.join(", ")),"files":files}),
            )
        }
        "commandExecution"
            if matches!(item["status"].as_str(), None | Some("completed" | "failed")) =>
        {
            let code = item["exitCode"].as_i64()?;
            let (test, direct) = test_command(item["command"].as_str()?, true)?;
            Some(
                json!({"kind":"observation","activity":"tests","text":format!("Команда с {test} · код выхода {code}"),
                    "test":{"runner":test,"exit":code,"direct":direct}}),
            )
        }
        _ => None,
    }
}

fn thread_settings(cwd: &str, model: &str, access: &Access) -> Value {
    json!({
        "cwd":cwd, "model":model, "modelProvider":"openai",
        "config":{"features":{"default_mode_request_user_input":true}},
        "sandbox":access.sandbox, "approvalPolicy":access.approval, "approvalsReviewer":"user"
    })
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn run(req: Run, sink: impl FnMut(Value), cancel: Arc<AtomicBool>) -> Result<Value, String> {
    let (sender, answers) = mpsc::channel();
    drop(sender);
    run_interactive(req, sink, cancel, answers, None, |_| {
        Err("Недоступно".into())
    })
}

// Explicit recovery for an already bound task, without starting or resuming a turn.
pub(crate) fn past_images(thread: &str) -> Result<Vec<(String, Vec<Value>)>, String> {
    let flag = AtomicBool::new(false);
    let mut sink = |_: Value| {};
    let mut server = Server::open(&flag, &mut sink)?;
    let unavailable = "Не удалось загрузить историю изображений Codex.";
    let meta = server
        .call(
            "thread/read",
            json!({"threadId":thread,"includeTurns":false}),
        )
        .map_err(|_| unavailable)?;
    if meta["thread"]["id"] != thread {
        return Err(unavailable.into());
    }
    let mut found = Vec::new();
    let mut count = 0;
    let paged = meta["thread"]["historyMode"] == "paginated";
    let mut cursor = Value::Null;
    for _ in 0..10 {
        let reply=if paged{
            server.call("thread/turns/list",json!({"threadId":thread,"limit":5,"cursor":cursor,"itemsView":"full","sortDirection":"desc"}))
        }else{
            server.call("thread/read",json!({"threadId":thread,"includeTurns":true}))
        }.map_err(|_|unavailable)?;
        if !paged && reply["thread"]["id"] != thread {
            return Err(unavailable.into());
        }
        let turns = if paged {
            &reply["data"]
        } else {
            &reply["thread"]["turns"]
        };
        let all = turns.as_array().ok_or(unavailable)?;
        for n in 0..all.len().min(50) {
            let t = &all[if paged { n } else { all.len() - 1 - n }];
            if t["status"] != "completed" {
                continue;
            }
            let mut out = Output::default();
            for item in t["items"].as_array().into_iter().flatten() {
                out.accept_item(item);
                if let Some(image) =
                    crate::store::generated::source(item).filter(|i| i["failed"] != true)
                {
                    out.generated.push(image);
                    count += 1;
                    if count >= 8 {
                        break;
                    }
                }
            }
            if !out.generated.is_empty() {
                let text = if out.final_text.is_empty() {
                    out.last_text
                } else {
                    out.final_text
                };
                if let Some(turn_id) = t["id"].as_str() {
                    server.hydrate_images(thread, turn_id, &mut out.generated);
                }
                found.push((text, out.generated));
            }
            if count >= 8 {
                return Ok(found);
            }
        }
        if !paged || !reply["nextCursor"].is_string() || cursor == reply["nextCursor"] {
            break;
        }
        cursor = reply["nextCursor"].clone();
    }
    Ok(found)
}

fn turn_input(text: &str, skills: Vec<Value>, images: &[String]) -> Vec<Value> {
    let mut input = Vec::with_capacity(1 + skills.len() + images.len());
    input.push(json!({"type":"text","text":text}));
    input.extend(skills);
    input.extend(
        images
            .iter()
            .map(|path| json!({"type":"localImage","path":path})),
    );
    input
}

pub fn run_interactive(
    req: Run,
    sink: impl FnMut(Value),
    cancel: Arc<AtomicBool>,
    answers: mpsc::Receiver<Value>,
    ready: Option<(&Prepared, &str)>,
    lookup: impl FnMut(&Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !req.ssh_sudo.is_empty() {
        return Err("Для sudo требуется локальное разрешение на сервер.".into());
    }
    run_with_sudo(req, sink, cancel, answers, ready, lookup, |_, _, _| {
        unreachable!("no SSH profiles were granted")
    })
}

pub fn run_with_sudo(
    req: Run,
    mut sink: impl FnMut(Value),
    cancel: Arc<AtomicBool>,
    answers: mpsc::Receiver<Value>,
    ready: Option<(&Prepared, &str)>,
    lookup: impl FnMut(&Value) -> Result<Value, String>,
    mut execute: impl FnMut(&str, &str, &AtomicBool) -> Result<String, String>,
) -> Result<Value, String> {
    ssh::validate(&req)?;
    if req.computer && (req.thread.is_some() || req.access != "project") {
        return Err(
            "Для управления компьютером требуется отдельная сессия с доступом к рабочей папке."
                .into(),
        );
    }
    let access = Access::parse(&req.access)?;
    let cwd = Path::new(&req.cwd);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("Папка проекта недоступна".into());
    }
    if req.prompt.trim().is_empty() || req.model.trim().is_empty() || req.effort.trim().is_empty() {
        return Err("Не заданы запрос, модель или уровень рассуждений".into());
    }
    if req.images.iter().any(|path| !Path::new(path).is_absolute()) {
        return Err("Изображение не подготовлено для отправки.".into());
    }

    if cancel.load(Ordering::Acquire) {
        return Err(CANCELLED.into());
    }
    let generation = ready.map_or(0, |(pool, _)| pool.generation());
    let cached = ready.and_then(|(slot, task)| slot.take(Some((task, &req))));
    let mut resumed = cached.as_ref().is_some_and(|(_, bound)| *bound);
    let warm = cached.is_some();
    let mut server = match cached {
        Some((wire, _)) => Server::attach(wire, &cancel, &mut sink),
        None => Server::open(&cancel, &mut sink)?,
    };
    let mut auth = server.auth();
    let unloaded = resumed
        && auth.as_deref() == Ok("chatgpt")
        && !req
            .thread
            .as_deref()
            .is_some_and(|id| server.still_loaded(id));
    if warm && (auth.is_err() || unloaded) && !cancel.load(Ordering::Acquire) {
        // Only retry bootstrap. No user prompt has been submitted.
        drop(server);
        resumed = false;
        server = Server::open(&cancel, &mut sink)?;
        auth = server.auth();
    }
    match auth?.as_str() {
        "chatgpt" => (),
        "changed" => {
            return Err("Аккаунт Codex изменился. Обнови подключение перед отправкой.".into())
        }
        _ => {
            return Err(
                "Для работы по подписке войдите в Codex через ChatGPT (codex login).".into(),
            )
        }
    }
    let skills = if req.project_skills.is_empty() {
        Vec::new()
    } else {
        skill_input::resolve(&mut server, &req.cwd, &req.project_skills)?
    };
    let input = turn_input(&req.prompt, skills, &req.images);
    let thread = if resumed {
        req.thread.clone().ok_or("Недоступна сессия Codex")?
    } else {
        let mut params = thread_settings(&req.cwd, &req.model, &access);
        let method = if let Some(id) = &req.thread {
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            "thread/resume"
        } else {
            let mut tools = Vec::new();
            if req.memory {
                tools.push(crate::context::spec());
            }
            if !req.ssh_sudo.is_empty() {
                tools.push(ssh::spec());
            }
            if req.computer {
                params["ephemeral"] = json!(true);
                server.computer = Some(crate::computer::Session::default());
                tools.push(crate::computer::spec());
            }
            if !tools.is_empty() {
                params["dynamicTools"] = Value::Array(tools);
            }
            "thread/start"
        };
        let reply = server.call(method, params)?;
        access.check(&reply)?;
        if reply["modelProvider"] != "openai" {
            return Err("Провайдер Codex не соответствует выбранной подписке".into());
        }
        let thread = reply["thread"]["id"]
            .as_str()
            .ok_or("Codex не вернул идентификатор сессии")?;
        if req.thread.as_deref().is_some_and(|id| id != thread) {
            return Err("Codex вернул другую сессию".into());
        }
        thread.to_owned()
    };
    let thread = thread.as_str();
    let mut event = json!({"kind":"thread","thread":thread});
    if resumed {
        event["reused"] = json!(true);
    }
    (server.sink)(event);

    // Repeat the restrictions on every turn, especially when resuming an old full-access thread.
    let turn_params = json!({
        "threadId":thread, "input":input,
        "cwd":req.cwd, "model":req.model, "effort":req.effort, "serviceTierForTurn":"default",
        "sandboxPolicy":access.policy, "approvalPolicy":access.approval, "approvalsReviewer":"user"
    });
    let response = server.call("turn/start", turn_params)?;
    let turn = response["turn"]["id"]
        .as_str()
        .ok_or("Codex не вернул идентификатор хода")?;
    server.questions = Some(Questions::new(thread, turn, answers));
    if req.access == "project" {
        server.review = Some(Review {
            cwd: req.cwd.clone(),
            thread: thread.into(),
            turn: turn.into(),
            files: Default::default(),
        });
    }
    let mut output = Output::default();
    let completion;
    let completed = if response["turn"]["status"] != "inProgress" {
        &response["turn"]
    } else {
        let mut tool = crate::context::Tool {
            run: lookup,
            remaining: if req.memory { 12 } else { 0 },
        };
        // Codex persists the tool schema at thread/start. Never retain the
        // profile grants or callback across turns, including resumed threads.
        let mut sudo = ssh::Tool::new(&req.ssh_sudo, thread, turn, &mut execute);
        loop {
            let message = match server.next_turn_event(thread, turn, &mut tool, &mut sudo) {
                Ok(m) => m,
                Err(e) => {
                    server.interrupt(thread, turn);
                    return Err(e);
                }
            };
            let p = &message["params"];
            if message["method"] == "turn/completed"
                && p["threadId"] == thread
                && p["turn"]["id"] == turn
            {
                completion = message;
                break &completion["params"]["turn"];
            }
            if message["method"] == "error"
                && p["threadId"] == thread
                && p["turnId"] == turn
                && p["willRetry"] == false
            {
                return Err(turn_error(&p["error"], "Ошибка Codex"));
            }
            crate::activity::feed(&message, thread, turn, cwd, server.sink);
            if message["method"] == "item/completed"
                && p["threadId"] == thread
                && p["turnId"] == turn
            {
                output.observe(&p["item"], cwd, false, server.sink);
            }
            output.event(&message, thread, turn, server.sink);
        }
    };
    let mut result = output.finish(thread, completed, cwd, server.sink)?;
    if let Some(images) = result.get_mut("_generated").and_then(Value::as_array_mut) {
        (server.sink)(json!({"kind":"status","text":"Загружаю изображение"}));
        server.hydrate_images(thread, turn, images);
    }
    if let Some((pool, task)) = ready {
        if !completed["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(delegated))
        {
            pool.park(&mut server, task, &req, thread, cancel.clone(), generation);
        }
    }
    if !server.updated_limits.is_empty() {
        result["limitUpdate"] = Value::Object(std::mem::take(&mut server.updated_limits));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn capacity_is_distinguished_from_usage_limits() {
        let warning = json!("Selected model is at capacity. Please try a different model.");
        let event = json!({"method":"error","params":{"threadId":"t","turnId":"u","willRetry":true,"error":{"message":warning}}});
        let mut output = Output::default();
        let mut events = vec![];
        output.event(&event, "t", "u", &mut |v| events.push(v));
        assert!(events[0]["text"].as_str().unwrap().contains("перегружена"));
        assert_eq!(events[0]["retry"], "capacity");
        for (detail, kind) in [
            (
                json!({"message":"Reconnecting 1/5","codexErrorInfo":"serverOverloaded"}),
                "capacity",
            ),
            (
                json!({"message":"Reconnecting 1/5","additionalDetails":"private: Selected model is at capacity."}),
                "capacity",
            ),
            (
                json!({"message":"Reconnecting 1/5","codexErrorInfo":"rateLimitExceeded"}),
                "connection",
            ),
        ] {
            let mut retry = event.clone();
            retry["params"]["error"] = detail;
            output.event(&retry, "t", "u", &mut |v| {
                assert_eq!(v["retry"], kind);
                assert!(!v.to_string().contains("private"));
            });
            assert_eq!(
                turn_error(&retry["params"]["error"], "").contains("перегружена"),
                kind == "capacity"
            );
        }
        let error = output
            .finish(
                "t",
                &json!({"status":"failed","error":{"message":warning}}),
                Path::new("/work"),
                &mut |_| {},
            )
            .unwrap_err();
        assert!(error.contains("перегружена"));
        assert_eq!(
            turn_error(&json!({"message":"Usage limit reached"}), ""),
            "Usage limit reached"
        );
    }
    #[test]
    fn observations_exclude_raw_output_and_paths_outside_root() {
        let files = json!({"type":"fileChange","status":"completed","changes":[{"path":"src/lib.rs","diff":"ignored"},{"path":"../other"},{"path":".env.production"},{"path":"src/secret.key"},{"path":"bad\nname"}]});
        assert_eq!(
            evidence(&files, Path::new("/work")).unwrap(),
            json!({"kind":"observation","activity":"files","text":"Изменены файлы · src/lib.rs","files":["src/lib.rs"]})
        );
        let test = json!({"type":"commandExecution","command":"npm test --sensitive","exitCode":1,"aggregatedOutput":"ignored"});
        assert_eq!(
            evidence(&test, Path::new("/work")).unwrap(),
            json!({"kind":"observation","activity":"tests","text":"Команда с npm test · код выхода 1",
                "test":{"runner":"npm test","exit":1,"direct":true}})
        );
    }

    #[test]
    fn test_commands_require_a_real_invocation_and_distinguish_compound_status() {
        for (command, runner, direct) in [
            ("cargo test --lib", "cargo test", true),
            ("/bin/zsh -lc 'cargo test --lib'", "cargo test", true),
            ("env CI=1 python3 -m pytest -k 'a && b'", "pytest", true),
            (
                "pwsh.exe -NoProfile -Command \"npm run test\"",
                "npm run test",
                true,
            ),
            (
                r"C:\Windows\System32\cmd.exe /c npm.cmd test",
                "npm test",
                true,
            ),
            ("npx playwright test", "playwright test", true),
            ("./node_modules/.bin/vitest run", "vitest", true),
            ("cd src && cargo test", "cargo test", false),
            ("sh -c 'npm test || true'", "npm test", false),
            ("pytest; echo OK", "pytest", false),
            ("go test ./... | tee log", "go test", false),
            ("echo setup\nyarn test", "yarn test", false),
        ] {
            assert_eq!(
                test_command(command, true),
                Some((runner, direct)),
                "{command}"
            );
        }
        for command in [
            "echo cargo test",
            "printf 'run pytest; cargo test'",
            "/bin/zsh -lc 'echo \"cargo test\"'",
            "bash -lc 'echo hello # npm test; jest'",
            "rg jest src/",
            "git show fixtures/pytest",
            "npm run testing",
            "cargo test-runner",
            "myjest",
            "cat <<EOF\npytest\nEOF",
            "cargo test --no-run",
            "pytest --version",
        ] {
            assert_eq!(test_command(command, true), None, "{command}");
        }
    }

    #[test]
    fn final_items_fill_missing_observations_without_replaying_streamed_ones() {
        let mut output = Output::default();
        let root = Path::new("/work");
        let test =
            json!({"id":"first","type":"commandExecution","command":"npm test","exitCode":0});
        let anonymous = json!({"type":"commandExecution","command":"go test","exitCode":1});
        let mut events = Vec::new();
        let mut sink = |event| events.push(event);
        output.observe(&test, root, false, &mut sink);
        output.observe(&anonymous, root, false, &mut sink);
        let turn = json!({"status":"completed","items":[test,anonymous,anonymous,
            {"id":"second","type":"commandExecution","command":"npm test","exitCode":0},
            {"id":"files","type":"fileChange","status":"completed","changes":[{"path":"src/lib.rs"}]},
            {"type":"agentMessage","phase":"final_answer","text":"done"}]});
        output.finish("t", &turn, root, &mut sink).unwrap();
        let actions: Vec<_> = events.iter().filter(|e| e["kind"] == "activity").collect();
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0]["id"], "second");
        assert_eq!(actions[1]["operation"], "write");
        events.retain(|e| e["kind"] == "observation");
        assert_eq!(events.len(), 5);
        assert_eq!(events[0], events[3]);
        assert_eq!(events[1], events[2]);
        assert_eq!(events[4]["files"], json!(["src/lib.rs"]));
    }
    #[test]
    fn async_question_without_final_text_remains_answerable() {
        let mut item = json!({"id":"q","type":"agentMessage","delivery":"async","text":"hidden payload","questions":[{"title":"Which platform?","options":["Mac","Windows"]}]});
        let finish = |item: &Value| {
            Output::default().finish(
                "thread",
                &json!({"status":"completed","items":[item]}),
                Path::new("/demo"),
                &mut |_| {},
            )
        };
        assert_eq!(
            finish(&item).unwrap()["text"],
            "Which platform?\n• Mac\n• Windows"
        );
        item["moderation"] = json!({"display":{"mode":"hide"}});
        assert!(finish(&item).is_err());
    }

    #[test]
    fn exact_permissions_only() {
        let mut reply = json!({"approvalPolicy":"on-request","approvalsReviewer":"user","sandbox":{"type":"workspaceWrite","networkAccess":false,"writableRoots":[]}});
        let project = Access::parse("project").unwrap();
        assert!(project.check(&reply).is_ok());
        assert!(Access::parse("other").is_err());
        assert!(Access::parse("read").unwrap().check(&reply).is_err());
        assert!(Access::parse("full").unwrap().check(&reply).is_err());
        reply["approvalsReviewer"] = json!("auto_review");
        assert!(project.check(&reply).is_err());
        reply["approvalsReviewer"] = json!("user");
        reply["sandbox"]["networkAccess"] = json!(true);
        assert!(project.check(&reply).is_err());
        reply["sandbox"]["networkAccess"] = json!(false);
        reply["sandbox"]["writableRoots"] = json!(["/outside"]);
        assert!(project.check(&reply).is_err());
    }

    #[test]
    fn never_grant_missing_or_persistent_permissions() {
        let id = json!(42);
        assert_eq!(
            denial(&id, "item/commandExecution/requestApproval")["result"]["decision"],
            "decline"
        );
        assert_eq!(
            denial(&id, "item/permissions/requestApproval")["result"]["permissions"],
            json!({})
        );
        assert_eq!(denial(&id, "future")["error"]["code"], -32601);
        let mut review = Review {
            cwd: "project".into(),
            thread: "t".into(),
            turn: "n".into(),
            files: Default::default(),
        };
        let mut params = json!({"threadId":"t","turnId":"n","itemId":"x"});
        let file = "item/fileChange/requestApproval";
        assert!(review.details(file, &params).is_none());
        review.observe(&json!({"method":"item/started","params":{"threadId":"t","turnId":"n","item":{"type":"fileChange","id":"x","changes":[{"kind":{"type":"update"},"path":"a.rs"}]}}}));
        assert!(review.details(file, &params).unwrap().contains("a.rs"));
        assert!(review.details(file, &params).is_none());
        let command = "item/commandExecution/requestApproval";
        params["cwd"] = json!(env::current_dir().unwrap());
        assert!(review.details(command, &params).is_none());
        params["command"] = json!("cargo test");
        assert!(review
            .details(command, &params)
            .unwrap()
            .contains("cargo test"));
        params["grantRoot"] = json!("workspace");
        assert!(review.details(command, &params).is_none());
        params["grantRoot"] = Value::Null;
        params["threadId"] = json!("unrelated");
        assert!(review.details(command, &params).is_none());
    }

    #[test]
    fn commentary_is_never_an_answer_fallback() {
        let mut output = Output::default();
        let mut unexpected = |_| panic!("unexpected output");
        let note = json!({"type":"agentMessage","id":"n","phase":"commentary","text":""});
        let start =
            json!({"method":"item/started","params":{"threadId":"t","turnId":"u","item":note}});
        output.event(&start, "t", "u", &mut unexpected);
        for delta in [
            json!({"itemId":"n","delta":"x".repeat(crate::activity::MAX_TEXT_BYTES + 1)}),
            json!({"itemId":"n","delta":"ignored\n"}),
            json!({"delta":"ignored"}),
        ] {
            output.message_delta(&delta, &mut unexpected);
        }
        assert!(output
            .finish(
                "t",
                &json!({"status":"completed","items":[note]}),
                Path::new("."),
                &mut unexpected
            )
            .is_err());
    }

    #[test]
    fn filters_stream_and_returns_final_message_and_cumulative_tokens() {
        let mut output = Output::default();
        let mut stream = Vec::new();
        for msg in [
            json!({"method":"item/agentMessage/delta","params":{"threadId":"child","turnId":"1","delta":"ignore"}}),
            json!({"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"2","delta":"ignore"}}),
            json!({"method":"item/agentMessage/delta","params":{"threadId":"t","turnId":"1","delta":"progress"}}),
            json!({"method":"item/completed","params":{"threadId":"t","turnId":"1","item":{"type":"agentMessage","phase":"final_answer","text":"done"}}}),
            json!({"method":"thread/tokenUsage/updated","params":{"threadId":"t","turnId":"1","tokenUsage":{"total":{"totalTokens":122},"last":{"totalTokens":20}}}}),
        ] {
            output.event(&msg, "t", "1", &mut |v| stream.push(v));
        }
        assert_eq!(stream, vec![json!({"kind":"delta","text":"progress"})]);
        assert_eq!(
            output
                .finish(
                    "t",
                    &json!({"status":"completed","items":[]}),
                    Path::new("/work"),
                    &mut |_| {}
                )
                .unwrap(),
            json!({"text":"done","thread":"t","tokens":122})
        );
        assert_eq!(
            Output::default()
                .finish(
                    "t",
                    &json!({"status":"interrupted"}),
                    Path::new("/work"),
                    &mut |_| {}
                )
                .unwrap_err(),
            CANCELLED
        );
        assert!(Output::default()
            .finish(
                "t",
                &json!({"status":"failed"}),
                Path::new("/work"),
                &mut |_| {}
            )
            .is_err());
    }

    #[test]
    fn preserves_text_and_explicit_skills_when_adding_local_images() {
        let run: Run = serde_json::from_value(json!({
            "cwd":env::current_dir().unwrap(),"prompt":"Проверь макет",
            "access":"read","effort":"low","model":"fake"
        }))
        .unwrap();
        assert!(run.images.is_empty());
        let skill = json!({"type":"skill","name":"herness-ui-layout","path":"local/SKILL.md"});
        let image = env::current_dir()
            .unwrap()
            .join("mockup.png")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            turn_input(
                &run.prompt,
                vec![skill.clone()],
                std::slice::from_ref(&image)
            ),
            vec![
                json!({"type":"text","text":"Проверь макет"}),
                skill,
                json!({"type":"localImage","path":image})
            ]
        );
    }

    #[test]
    fn capabilities_are_typed_and_deduplicated() {
        let info = model_info(&json!({
            "id":"test","inputModalities":["image","image","audio","unknown",null],
            "supportedReasoningEfforts":[{"reasoningEffort":"xhigh"},"xhigh","low",{},null],
            "description":{"private":"not a string"},"upgradeInfo":{"model":"hidden"}
        }))
        .unwrap();
        assert_eq!(info["inputModalities"], json!(["image", "audio"]));
        assert_eq!(info["supportedReasoningEfforts"], json!(["xhigh", "low"]));
        assert_eq!(info["description"], "");
        assert!(info.get("upgradeInfo").is_none());
        assert!(model_info(&json!({"hidden":true,"id":"invisible"})).is_none());
        assert!(model_info(&json!({"id":"  "})).is_none());
    }

    #[test]
    #[cfg(unix)]
    fn gui_command_finds_bundled_search_without_replacing_user_tools() {
        let dir = env::temp_dir().join(format!("herness gui path {}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        std::os::unix::fs::symlink("/bin/echo", dir.join("rg")).unwrap();
        let program = dir.join("codex");
        let system = std::ffi::OsStr::new("/usr/bin:/bin");
        let path = search_path(&program, Some(system)).unwrap();
        let parts: Vec<_> = env::split_paths(&path).collect();
        assert_eq!(parts.last(), Some(&dir));
        assert_eq!(parts[0], Path::new("/usr/bin"));
        let out = Command::new("rg")
            .env("PATH", &path)
            .arg("fixture")
            .output()
            .unwrap();
        assert_eq!(out.stdout, b"fixture\n");
        assert!(search_path(&program, Some(&path)).is_none());
        assert!(search_path(Path::new("relative/codex"), Some(system)).is_none());
        fs::remove_file(dir.join("rg")).unwrap();
        fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn inspect_redacts_account_metadata() {
        let data = json!({"accountId":"private","rateLimits":{"primary":{"usedPercent":12,"resetsAt":42,"windowDurationMins":10080,"accountId":"private"}}});
        assert_eq!(
            limits(&data),
            json!({"usedPercent":12,"resetsAt":42,"windowDurationMins":10080})
        );
        assert!(limits(&Value::Null).is_null());
    }

    #[test]
    fn cancellation_before_spawn() {
        let flag = AtomicBool::new(true);
        assert_eq!(Server::open(&flag, &mut |_| {}).err().unwrap(), CANCELLED);
    }

    #[test]
    #[ignore = "requires local Codex CLI, no turn is started"]
    fn inspect_installed_codex() {
        let ready = Prepared::default();
        let r = inspect_for(Some(&ready)).unwrap();
        assert!(r["models"].as_array().is_some_and(|m| !m.is_empty()));
        assert!(r["auth"].is_string());
        assert!(r["limits"].is_object() || r["limits"].is_null());
        let cancel = AtomicBool::new(false);
        let mut sink = |_: Value| {};
        let mut server = if r["auth"] == "chatgpt" {
            let at = Instant::now();
            let (wire, bound) = ready.take(None).expect("pre-initialized CLI is available");
            assert!(!bound);
            let mut active = Server::attach(wire, &cancel, &mut sink);
            assert_eq!(active.auth().unwrap(), "chatgpt");
            println!(
                "Codex handoff + account recheck: {} ms",
                at.elapsed().as_millis()
            );
            active
        } else {
            Server::open(&cancel, &mut sink).unwrap()
        };
        let access = Access::parse("read").unwrap();
        let cwd = env::current_dir().unwrap();
        let mut params = thread_settings(
            cwd.to_str().unwrap(),
            r["models"][0].as_str().unwrap(),
            &access,
        );
        params["ephemeral"] = json!(true);
        params["dynamicTools"] = json!([crate::context::spec(), crate::computer::spec()]);
        let reply = server.call("thread/start", params).unwrap();
        access.check(&reply).unwrap();
        let thread = reply["thread"]["id"].as_str().unwrap();
        assert!(server.still_loaded(thread));
        let terminals = server
            .call(
                "thread/backgroundTerminals/list",
                json!({"threadId":thread,"limit":1}),
            )
            .unwrap();
        assert_eq!(terminals["data"], json!([]));
        // Check the installed server's list protocol only for a new empty directory.
        let temp = env::temp_dir().join(format!(
            "herness-empty-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&temp).unwrap();
        let listing = import::list(temp.canonicalize().unwrap().to_str().unwrap(), None, false);
        fs::remove_dir(&temp).unwrap();
        assert_eq!(listing.unwrap()["items"], json!([]));
    }
}
