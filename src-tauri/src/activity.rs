//! Public activity for the active turn. Build new events from selected fields.
//! Never send a raw RPC object, command line, log, patch or tool payload to the UI.
use crate::store::sensitive;
use serde_json::{json, Value};
use std::path::Path;

pub(crate) const MAX_TEXT_BYTES: usize = 8192;
pub(crate) const MAX_FILES: usize = 24;

// An async clarification is already a completed message. Only expose the
// structured questions, never the hidden body or a tool/approval response.
pub(crate) fn clarification(item: &Value) -> Option<String> {
    if item["type"] != "agentMessage"
        || item["delivery"] != "async"
        || item["phase"] == "commentary"
        || item["moderation"]["moderated"] == true
        || matches!(
            item["moderation"]["display"]["mode"].as_str(),
            Some("hide" | "block")
        )
    {
        return None;
    }
    let questions = item["questions"].as_array()?;
    if questions.is_empty() || questions.len() > 16 {
        return None;
    }
    let mut lines = vec![];
    for q in questions {
        lines.push(public_text(q["title"].as_str()?, 500)?);
        if let Some(options) = q["options"].as_array() {
            if options.len() > 40 {
                return None;
            }
            for option in options {
                lines.push(format!("• {}", public_text(option.as_str()?, 200)?))
            }
        }
    }
    let text = lines.join("\n");
    (text.len() <= MAX_TEXT_BYTES).then_some(text)
}

pub(crate) fn visible_message(item: &Value) -> bool {
    let moderation = &item["moderation"];
    (item["phase"].is_null()
        || matches!(
            item["phase"].as_str(),
            Some("commentary" | "partial_answer" | "final_answer")
        ))
        && moderation["moderated"] != true
        && !matches!(
            moderation["display"]["mode"].as_str(),
            Some("hide" | "block")
        )
        && item["delivery"].is_null()
        && !item["questions"].as_array().is_some_and(|q| !q.is_empty())
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
        && !matches!(id, "__proto__" | "constructor" | "prototype")
        && !sensitive(id)
}

fn unsafe_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

// Inspect the whole source before clipping a public message. Never classify
// individual token deltas, which may split a sensitive value across events.
fn public_text(raw: &str, max_chars: usize) -> Option<String> {
    if raw.len() > MAX_TEXT_BYTES
        || raw
            .chars()
            .any(|c| unsafe_char(c) && !matches!(c, '\n' | '\r' | '\t'))
        || raw.contains("```")
        || raw.contains("diff --git")
        || sensitive(raw)
    {
        return None;
    }
    let text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() || sensitive(&text) {
        return None;
    }
    Some(match text.char_indices().nth(max_chars) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text,
    })
}

fn comment_event(id: &str, state: &str, text: &str) -> Value {
    json!({"kind":"activity", "type":"comment", "id":id, "state":state,
        "phase":"commentary", "text":text})
}

/// Called only for a matching, public commentary item. Replace the preview by
/// ID when a complete line arrives. The completed item is authoritative.
pub fn comment(id: &str, text: &str, sink: &mut dyn FnMut(Value)) {
    if text.ends_with('\n') && valid_id(id) {
        if let Some(text) = public_text(text, 1200) {
            sink(comment_event(id, "running", &text));
        }
    }
}

fn plan(p: &Value) -> Option<Value> {
    let plan = p["plan"].as_array()?;
    let steps: Vec<_> = plan
        .iter()
        .take(24)
        .filter_map(|row| {
            let status = row["status"].as_str()?;
            if !matches!(status, "pending" | "inProgress" | "completed") {
                return None;
            }
            let step = public_text(row["step"].as_str()?, 220)?;
            Some(json!({"step":step,"status":status}))
        })
        .collect();
    if steps.is_empty() {
        return None;
    }
    let done = steps.len() == plan.len() && steps.iter().all(|s| s["status"] == "completed");
    Some(
        json!({"kind":"activity","type":"plan","id":"plan","steps":steps,
        "state":if done { "done" } else { "running" }}),
    )
}

// Display names only. Check both separators to reject foreign absolute paths
// and traversal even when the host platform treats a backslash as a filename.
pub(crate) fn relative(raw: &Path, cwd: &Path) -> Option<String> {
    if raw.as_os_str().len() > 4096 {
        return None;
    }
    let path = if raw.is_absolute() {
        raw.strip_prefix(cwd).ok()?
    } else {
        raw
    };
    let file = path.to_str()?.replace('\\', "/");
    let file = file.strip_prefix("./").unwrap_or(&file);
    let lower = file.to_ascii_lowercase();
    if file.len() > 280
        || file.contains([':', ';', '|', '&', '<', '>', '$', '`', '*', '?', '"'])
        || file.chars().any(unsafe_char)
        || file
            .split('/')
            .any(|p| p.trim() != p || matches!(p, "" | "." | "..") || p.starts_with('~'))
        || lower
            .split('/')
            .any(|p| matches!(p, ".git" | ".aws" | ".gnupg" | ".kube"))
        || sensitive(file)
        || [
            ".env",
            ".ssh",
            ".netrc",
            ".npmrc",
            ".pypirc",
            ".docker/config.json",
            ".pem",
            ".key",
            ".p12",
            ".pfx",
            "id_rsa",
            "id_ed25519",
            "id_ecdsa",
            "auth.json",
            "secret",
            "credential",
            "passwd",
            "password",
            "token",
        ]
        .iter()
        .any(|word| lower.contains(word))
    {
        return None;
    }
    Some(file.to_owned())
}

// A patch can refer to a new or removed path. Check existing components without
// following links. Only inferred shell reads require an existing regular file.
fn project_path(raw: &str, base: &Path, cwd: &Path, inferred: bool) -> Option<String> {
    if raw.is_empty() || raw.len() > 4096 || !base.is_absolute() || base.as_os_str().len() > 4096 {
        return None;
    }
    let file = relative(&base.join(raw), cwd)?;
    let mut path = cwd.to_path_buf();
    let mut parts = file.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        match path.symlink_metadata() {
            Ok(meta) => {
                if meta.is_symlink() || (inferred && parts.peek().is_none() && !meta.is_file()) {
                    return None;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                        return None;
                    }
                }
            }
            Err(e) if !inferred && e.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => return None,
        }
    }
    Some(file)
}

struct FileActivity {
    operation: &'static str,
    paths: Vec<String>,
}

impl FileActivity {
    fn collect<'a>(
        operation: &'static str,
        paths: impl Iterator<Item = &'a Value>,
        base: &Path,
        cwd: &Path,
    ) -> Self {
        let mut files = Vec::new();
        for path in paths.take(64).filter_map(Value::as_str) {
            if let Some(file) = project_path(path, base, cwd, false) {
                if !files.contains(&file) {
                    files.push(file);
                    if files.len() == MAX_FILES {
                        break;
                    }
                }
            }
        }
        Self {
            operation,
            paths: files,
        }
    }

    fn summary(&self) -> String {
        self.paths[..self.paths.len().min(6)].join(", ")
    }

    fn attach(self, event: &mut Value) {
        event["operation"] = json!(self.operation);
        event["files"] = json!(self.paths);
    }
}

fn patch_event(id: &str, state: &str, changes: &Value, cwd: &Path) -> Value {
    let paths = changes
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|change| [&change["path"], &change["kind"]["move_path"]]);
    let files = FileActivity::collect("write", paths, cwd, cwd);
    let mut event = json!({"kind":"activity","type":"files","id":id,"state":state,
        "text":"Изменение файлов","detail":files.summary()});
    files.attach(&mut event);
    event
}

// Emit a fixed label for common simple invocations. Shell contents, arguments
// and unrecognised programs stay local even when no secret pattern matches.
fn command_label(command: &str) -> &'static str {
    let generic = "Команда в терминале";
    if command.len() > 2048 || command.contains(['\n', '\r', ';', '|', '&', '<', '>', '$', '`']) {
        return generic;
    }
    let mut words = command
        .split_whitespace()
        .map(|w| w.trim_matches(['\'', '"']));
    let bin = |s: &str| {
        s.rsplit(['/', '\\'])
            .next()
            .unwrap_or_default()
            .trim_end_matches(".exe")
            .trim_end_matches(".cmd")
            .to_ascii_lowercase()
    };
    let mut program = bin(words.next().unwrap_or_default());
    if matches!(
        program.as_str(),
        "zsh" | "bash" | "sh" | "dash" | "pwsh" | "powershell" | "cmd"
    ) {
        if !words.any(|word| {
            matches!(
                word.to_ascii_lowercase().as_str(),
                "-lc" | "-c" | "-command" | "/c"
            )
        }) {
            return generic;
        }
        program = bin(words.next().unwrap_or_default());
    }
    match (program.as_str(), words.next(), words.next()) {
        ("git", Some("status"), _) => "git status",
        ("git", Some("diff"), _) => "git diff",
        ("git", Some("log"), _) => "git log",
        ("git", Some("show"), _) => "git show",
        ("cargo", Some("build"), _) => "cargo build",
        ("cargo", Some("check"), _) => "cargo check",
        ("cargo", Some("clippy"), _) => "cargo clippy",
        ("cargo", Some("fmt"), _) => "cargo fmt",
        ("npm" | "pnpm" | "yarn", Some("run"), Some("build")) => "Сборка проекта",
        ("npm" | "pnpm" | "yarn", Some("run"), Some("lint" | "check")) => "Проверка кода",
        ("npm" | "pnpm" | "yarn", Some("install" | "ci"), _) => "Установка зависимостей",
        ("ls" | "dir" | "find" | "get-childitem", _, _) => "Просмотр файлов",
        ("cat" | "head" | "tail" | "get-content", _, _) => "Чтение файла",
        ("rg" | "grep" | "select-string", _, _) => "Поиск по файлам",
        _ => generic,
    }
}

// Older servers sometimes send no parsed actions. Accept a single literal file
// operand of a known reader. Do not interpret shell syntax, flags or pipelines.
fn simple_read(command: &str) -> Option<&str> {
    if command.len() > 2048 || command.contains(['\n', '\r', ';', '|', '&', '<', '>', '$', '`']) {
        return None;
    }
    let command = command.trim();
    let (program, rest) = command.split_once(' ')?;
    let command = match program.rsplit('/').next()? {
        "sh" | "bash" | "zsh" | "dash" => {
            let (flag, script) = rest.split_once(' ')?;
            if !matches!(flag, "-lc" | "-c") {
                return None;
            }
            script
                .strip_prefix('\'')
                .and_then(|s| s.strip_suffix('\''))
                .or_else(|| script.strip_prefix('"')?.strip_suffix('"'))?
        }
        _ => command,
    };
    let (program, rest) = command.split_once(' ')?;
    let reader = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    let file = match reader.as_str() {
        "cat" | "head" | "tail" | "get-content" => rest.trim(),
        _ => return None,
    };
    if file.is_empty()
        || file.starts_with('-')
        || file.contains(['\'', '"'])
        || file.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(file)
}

fn command_files(item: &Value, cwd: &Path) -> Option<FileActivity> {
    let base = match item.get("cwd") {
        Some(value) => Path::new(value.as_str()?),
        None => cwd,
    };
    let actions = item["commandActions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let actions = &actions[..actions.len().min(64)];
    // A pipeline may contain both search roots and explicit reads. Never
    // report a directory searched as if the agent had opened it as a file.
    let reads = actions.iter().any(|a| a["type"] == "read");
    let searches = |action: &Value| matches!(action["type"].as_str(), Some("search" | "listFiles"));
    if reads || actions.iter().any(searches) {
        let paths = actions
            .iter()
            .filter(|a| {
                if reads {
                    a["type"] == "read"
                } else {
                    searches(a)
                }
            })
            .map(|a| &a["path"]);
        return Some(FileActivity::collect(
            if reads { "read" } else { "search" },
            paths,
            base,
            cwd,
        ));
    }
    let path = simple_read(item["command"].as_str()?)?;
    Some(FileActivity {
        operation: "read",
        paths: vec![project_path(path, base, cwd, true)?],
    })
}

// Local details are kept separate from the public label and metrics. Do not
// clip an untrusted string before checking it, or save shell output / scripts.
fn private_detail(raw: &str) -> bool {
    static PRIVATE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?ix)
           password|passwd|passphrase|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key
           |secret|token|credential|authorization|cookie|bearer|session[\s_-]?id
           |парол|секрет|токен|\.env|\.ssh|\.netrc|\.npmrc|\.pypirc|\.aws|\.kube
           |id_(?:rsa|ed25519|ecdsa)|auth\.json|\.(?:pem|pfx|p12|key)\b
           |[a-z0-9_+-]{36,}|(?:^|[\s'\x22])(?:~|[a-z]:[/\\]|/|\.\.[/\\])
           |(?:^|\s)(?:-u|-p|-h|--user|--header|--auth|--key|--data)\s
           |[\x{200b}-\x{200f}\x{feff}]",
        )
        .expect("constant inspection filter")
    });
    raw.chars().any(unsafe_char) || raw.contains('@') || sensitive(raw) || PRIVATE.is_match(raw)
}

// Only display a bounded, single invocation of a known utility. Reject complex
// shell expressions as a whole. A partial replacement can leak adjacent words.
fn local_command(raw: &str) -> Option<String> {
    if raw.len() > 1536 || raw.chars().any(unsafe_char) {
        return None;
    }
    let raw = raw.trim();
    let mut command = raw;
    if let Some((exe, args)) = raw.split_once(' ') {
        let name = exe.rsplit(['/', '\\']).next()?.trim_end_matches(".exe");
        if matches!(
            name,
            "bash" | "sh" | "dash" | "zsh" | "pwsh" | "powershell" | "cmd"
        ) {
            let mut args = args.trim();
            loop {
                let (flag, rest) = args.split_once(' ')?;
                args = rest.trim();
                match flag.to_ascii_lowercase().as_str() {
                    "-lc" | "-c" | "-command" | "/c" => break,
                    "-noprofile" | "-nologo" | "-noninteractive" | "/d" | "/s" => continue,
                    _ => return None,
                }
            }
            command = args
                .strip_prefix('\'')
                .and_then(|s| s.strip_suffix('\''))
                .or_else(|| args.strip_prefix('"')?.strip_suffix('"'))
                .unwrap_or(args);
        }
    }
    let command = command
        .strip_prefix("/usr/bin/")
        .or_else(|| command.strip_prefix("/bin/"))
        .unwrap_or(command);
    let mut words = command.split_whitespace();
    let exe = words
        .next()?
        .trim_end_matches(".exe")
        .trim_end_matches(".cmd");
    if !matches!(
        exe,
        "git"
            | "cargo"
            | "npm"
            | "npx"
            | "pnpm"
            | "yarn"
            | "bun"
            | "node"
            | "tsc"
            | "eslint"
            | "prettier"
            | "go"
            | "dotnet"
            | "flutter"
            | "make"
            | "cmake"
            | "pytest"
            | "jest"
            | "vitest"
            | "playwright"
            | "python"
            | "python3"
            | "ruff"
            | "rg"
            | "grep"
            | "find"
            | "ls"
            | "dir"
            | "pwd"
            | "wc"
            | "cat"
            | "head"
            | "tail"
            | "sed"
            | "get-content"
            | "get-childitem"
            | "select-string"
            | "rustfmt"
            | "rustc"
    ) || command.contains([
        ';', '|', '&', '<', '>', '$', '`', '#', '=', '\\', '%', '{', '}',
    ]) || command.contains("://")
        || command.contains("../")
        || private_detail(command)
        || words.any(|w| {
            matches!(
                w.trim_matches(['\'', '"']),
                "-e" | "-c" | "--eval" | "--print" | "--exec" | "-exec"
            )
        })
    {
        return None;
    }
    Some(command.to_owned())
}

// The URL is displayed as selectable text, never loaded in the WebView. Drop
// query strings and fragments, including signed download and tracking data.
fn public_url(raw: &str) -> Option<String> {
    if raw.len() > 2048 || raw.chars().any(unsafe_char) || raw.contains('\\') {
        return None;
    }
    let mut url = url::Url::parse(raw).ok()?;
    let domain = url.domain()?;
    if !matches!(url.scheme(), "https" | "http")
        || !domain.contains('.')
        || domain.ends_with('.')
        || domain.split('.').any(|p| p.is_empty())
        || matches!(
            domain.rsplit('.').next()?,
            "localhost" | "local" | "lan" | "internal" | "home" | "corp"
        )
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    let clean = url.as_str();
    if clean.len() > 512 || clean.contains(['%', '=', ';']) || private_detail(clean) {
        return None;
    }
    Some(clean.to_owned())
}

fn search_text(raw: &str) -> Option<String> {
    if raw.len() > 640
        || raw.contains("://")
        || raw.contains(['=', '\\', '<', '>', '%'])
        || private_detail(raw)
    {
        return None;
    }
    public_text(raw, 240)
}

// Also used at the SQLite boundary. Rebuild the object from individual fields,
// so callers cannot accidentally persist opaque RPC properties.
pub(crate) fn inspection(kind: &str, data: &Value) -> Option<Value> {
    if !data.is_object() {
        return None;
    }
    let mut clean = json!({});
    let mut masked = data["masked"] == true;
    match kind {
        "command" => {
            if let Some(raw) = data["command"].as_str() {
                if let Some(text) = local_command(raw) {
                    clean["command"] = json!(text);
                } else {
                    masked = true;
                }
            }
        }
        "search" => {
            for (key, limit, filter) in [
                ("queries", 4, search_text as fn(&str) -> Option<String>),
                ("urls", 6, public_url as fn(&str) -> Option<String>),
            ] {
                let mut values = Vec::new();
                for raw in data[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .take(32)
                    .filter_map(Value::as_str)
                {
                    if raw.trim().is_empty() {
                        continue;
                    }
                    if let Some(value) = filter(raw) {
                        if !values.contains(&value) {
                            values.push(value);
                        }
                        if values.len() == limit {
                            break;
                        }
                    } else {
                        masked = true;
                    }
                }
                if !values.is_empty() {
                    clean[key] = json!(values);
                }
            }
            if let Some(raw) = data["pattern"].as_str() {
                if let Some(text) = search_text(raw) {
                    clean["pattern"] = json!(text);
                } else {
                    masked = true;
                }
            }
        }
        _ => return None,
    }
    if masked {
        clean["masked"] = json!(true);
    }
    (!clean.as_object()?.is_empty()).then_some(clean)
}

fn web_inspection(item: &Value) -> Option<Value> {
    let action = &item["action"];
    let mut queries = Vec::new();
    let mut urls = Vec::new();
    let mut pattern = None;
    match action["type"].as_str() {
        Some("openPage" | "open_page") => urls.push(&action["url"]),
        Some("findInPage" | "find_in_page") => {
            urls.push(&action["url"]);
            pattern = action["pattern"].as_str().filter(|s| s.len() <= 640);
        }
        _ => {
            queries.push(&action["query"]);
            queries.extend(action["queries"].as_array().into_iter().flatten().take(8));
            if !queries
                .iter()
                .any(|q| q.as_str().is_some_and(|s| !s.trim().is_empty()))
            {
                queries.push(&item["query"]);
            }
        }
    }
    // Standalone search results are opaque. Only inspect explicit URL fields,
    // never titles, page content, snippets, or arbitrary nested properties.
    for result in item["results"].as_array().into_iter().flatten().take(16) {
        urls.push(&result["url"]);
        for source in result["sources"].as_array().into_iter().flatten().take(6) {
            urls.push(&source["url"]);
        }
    }
    let strings = |items: Vec<&Value>| {
        items
            .into_iter()
            .filter_map(Value::as_str)
            .filter(|s| s.len() <= 2048)
            .take(32)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    inspection(
        "search",
        &json!({"queries":strings(queries),"urls":strings(urls),"pattern":pattern}),
    )
}

// Exit 127 is sometimes intentional. Recognize only shell diagnostics for
// known tools. Never save output, arguments or names taken from stderr.
fn missing_tool(item: &Value) -> Option<&'static str> {
    let output = item["aggregatedOutput"].as_str().unwrap_or_default();
    let stderr = item["stderr"].as_str().unwrap_or_default();
    for line in output.lines().chain(stderr.lines()).take(16) {
        let line = line.trim();
        if line.len() > 256 {
            continue;
        }
        let name = line
            .rsplit_once("command not found: ")
            .map(|(_, tool)| tool)
            .or_else(|| {
                line.strip_suffix(": command not found")
                    .or_else(|| line.strip_suffix(": not found"))?
                    .rsplit(": ")
                    .next()
            });
        if let Some(tool) = [
            "rg", "python", "python3", "sqlite3", "git", "node", "npm", "cargo", "flutter", "gh",
            "glab",
        ]
        .into_iter()
        .find(|tool| Some(*tool) == name)
        {
            return Some(tool);
        }
    }
    None
}

fn command(item: &Value, files: Option<&FileActivity>, detail: &mut Vec<String>) -> String {
    let cmd = item["command"].as_str().unwrap_or_default();
    let runner = crate::codex::test_command(cmd, true);
    let label = match (runner, files.map(|f| f.operation)) {
        (Some((name, true)), _) => name.to_owned(),
        (Some((name, false)), _) => format!("Команда с {name}"),
        (_, Some("read")) => "Чтение файла".into(),
        (_, Some("search")) if item["commandActions"][0]["type"] == "listFiles" => {
            "Просмотр файлов".into()
        }
        (_, Some("search")) => "Поиск по файлам".into(),
        _ => command_label(cmd).to_owned(),
    };
    if let Some(code) = item["exitCode"].as_i64() {
        let scope = if matches!(runner, Some((_, false))) {
            " команды"
        } else {
            ""
        };
        if code == 127 {
            if let Some(tool) = missing_tool(item) {
                detail.push(format!("Не найдена команда {tool}"));
            }
        }
        detail.push(format!("Код выхода{scope} {code}"));
    }
    label
}

fn tool_files(item: &Value, cwd: &Path) -> Option<FileActivity> {
    let args = &item["arguments"];
    let operation = match item["tool"].as_str()? {
        "read_file" | "read_text_file" | "read_media_file" | "view_image" => "read",
        "list_directory" | "search_files" => "search",
        "read_multiple_files" => {
            let paths = args["paths"].as_array().into_iter().flatten();
            return Some(FileActivity::collect("read", paths, cwd, cwd));
        }
        _ => return None,
    };
    let path = args
        .get("path")
        .or_else(|| args.get("file_path"))
        .or_else(|| args.get("filePath"));
    Some(FileActivity::collect(operation, path.into_iter(), cwd, cwd))
}

pub(crate) fn agent_path(path: &str) -> Option<&str> {
    if path.len() > 128 {
        return None;
    }
    let name = path.strip_prefix("/root/")?;
    relative(Path::new(name), Path::new(""))?;
    name.split('/')
        .all(|segment| valid_id(segment) && segment != "." && !segment.contains(".."))
        .then_some(path)
}

fn notification(method: &str, p: &Value, cwd: &Path) -> Option<Value> {
    match method {
        "turn/plan/updated" => plan(p),
        "item/fileChange/patchUpdated" => {
            let id = p["itemId"].as_str().filter(|id| valid_id(id))?;
            Some(patch_event(id, "running", &p["changes"], cwd))
        }
        "item/mcpToolCall/progress" => {
            let id = p["itemId"].as_str().filter(|id| valid_id(id))?;
            // Progress messages are free-form connector output. Only a
            // standalone percentage is useful without echoing that output.
            let pct = p["message"]
                .as_str()?
                .strip_suffix('%')
                .filter(|s| s.len() <= 3)
                .and_then(|s| s.parse::<u8>().ok())
                .filter(|n| *n <= 100);
            let detail = pct.map_or_else(|| "Выполняется".into(), |n| format!("{n}%"));
            Some(json!({"kind":"activity","type":"tool","id":id,"state":"running","detail":detail}))
        }
        "item/started" | "item/completed" => item_event(&p["item"], cwd, method == "item/started"),
        _ => None,
    }
}

fn item_event(item: &Value, cwd: &Path, started: bool) -> Option<Value> {
    let id = item["id"].as_str().filter(|id| valid_id(id))?;
    let state = if started {
        "running"
    } else if matches!(
        item["status"].as_str(),
        Some("failed" | "declined" | "interrupted")
    ) || item["exitCode"].as_i64().is_some_and(|code| code != 0)
        || item["success"] == false
        || (item["type"] == "imageGeneration" && !item["failure"].is_null())
    {
        "error"
    } else {
        "done"
    };
    let mut detail = Vec::new();
    let item_type = item["type"].as_str()?;
    let files = match item_type {
        "commandExecution" => command_files(item, cwd),
        "imageView" => Some(FileActivity::collect(
            "read",
            std::iter::once(&item["path"]),
            cwd,
            cwd,
        )),
        "mcpToolCall" | "dynamicToolCall" => tool_files(item, cwd),
        _ => None,
    };
    if let Some(files) = &files {
        if !files.paths.is_empty() {
            detail.push(files.summary());
        }
    }
    let (kind, text): (&str, String) = match item_type {
        "agentMessage" if item["phase"] == "commentary" => {
            if !visible_message(item) && started {
                return None;
            }
            // An empty completion clears a preview that is no longer available.
            let text = item["text"]
                .as_str()
                .filter(|_| visible_message(item))
                .and_then(|s| public_text(s, 1200))
                .unwrap_or_default();
            return Some(comment_event(id, state, &text));
        }
        "commandExecution" => ("command", command(item, files.as_ref(), &mut detail)),
        "fileChange" => return Some(patch_event(id, state, &item["changes"], cwd)),
        "imageView" => ("tool", "Просмотр изображения".into()),
        "imageGeneration" => ("tool", "Создание изображения".into()),
        "webSearch" => (
            "search",
            match item["action"]["type"].as_str() {
                Some("openPage" | "open_page") => "Открытие страницы",
                Some("findInPage" | "find_in_page") => "Поиск на странице",
                _ => "Поиск в интернете",
            }
            .into(),
        ),
        // The local computer handler already reports each confirmed step.
        "dynamicToolCall" if item["tool"] == "herness_computer" => return None,
        "mcpToolCall" | "dynamicToolCall" => (
            "tool",
            match item["tool"].as_str() {
                Some("herness_sudo") => "SSH · sudo",
                Some("herness_memory") => "Поиск в памяти проекта",
                Some(
                    "read_file" | "read_text_file" | "read_media_file" | "read_multiple_files",
                ) => "Чтение файла",
                Some("view_image") => "Просмотр изображения",
                Some("list_directory") => "Просмотр файлов",
                Some("search_files") => "Поиск по файлам",
                _ => "Вызов инструмента",
            }
            .into(),
        ),
        "subAgentActivity" => {
            if let Some(path) = item["agentPath"].as_str().and_then(agent_path) {
                detail.push(path.into());
            }
            (
                "agent",
                match item["kind"].as_str()? {
                    "started" => "Агент начал работу",
                    "interacted" => "Агент получил сообщение",
                    "interrupted" => "Агент остановлен",
                    "completed" => "Агент завершил работу",
                    _ => return None,
                }
                .into(),
            )
        }
        "collabAgentToolCall" => {
            let count = item["receiverThreadIds"].as_array().map_or(0, Vec::len);
            if count > 0 {
                detail.push(format!("Агентов · {count}"));
            }
            (
                "agent",
                match item["tool"].as_str() {
                    Some("spawnAgent") => "Запуск агента",
                    Some("wait") => "Ожидание агента",
                    Some("sendInput" | "sendMessage" | "followupTask") => "Сообщение агенту",
                    Some("resumeAgent") => "Возобновление работы агента",
                    Some("interruptAgent" | "closeAgent") => "Остановка агента",
                    Some("listAgents") => "Список агентов",
                    _ => "Работа с агентом",
                }
                .into(),
            )
        }
        _ => return None,
    };
    if let Some(ms) = item["durationMs"].as_u64().filter(|ms| *ms > 0) {
        detail.push(if ms < 1000 {
            format!("{ms} мс")
        } else {
            format!("{},{} с", ms / 1000, ms / 100 % 10)
        });
    }
    let mut event = json!({"kind":"activity","type":kind,"id":id,"state":state,"text":text,"detail":detail.join(" · ")});
    let local = match kind {
        "command" => item["command"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|cmd| {
                let reader = command_label(cmd) == "Чтение файла";
                if reader && files.as_ref().is_none_or(|f| f.paths.is_empty()) {
                    return json!({"masked":true});
                }
                local_command(cmd).map_or_else(|| json!({"masked":true}), |s| json!({"command":s}))
            }),
        "search" => web_inspection(item),
        _ => None,
    };
    if let Some(local) = local {
        event["inspection"] = local;
    }
    if let Some(files) = files {
        files.attach(&mut event);
    }
    Some(event)
}

/// Some server versions only include an action in the final turn snapshot.
/// Use the same ID and filters as the live completion, without replaying text.
pub fn completed_action(item: &Value, cwd: &Path) -> Option<Value> {
    if item["type"] == "agentMessage" {
        return None;
    }
    item_event(item, cwd, false)
}

pub fn feed(msg: &Value, thread: &str, turn: &str, cwd: &Path, sink: &mut dyn FnMut(Value)) {
    let p = &msg["params"];
    if thread.is_empty()
        || turn.is_empty()
        || p["threadId"] != thread
        || p["turnId"] != turn
        || msg.get("id").is_some()
    {
        return;
    }
    if let Some(event) = msg["method"].as_str().and_then(|m| notification(m, p, cwd)) {
        sink(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(method: &str, mut params: Value) -> Option<Value> {
        params["threadId"] = json!("t");
        params["turnId"] = json!("n");
        let msg = json!({"method":method, "params":params});
        let mut result = None;
        feed(
            &msg,
            "t",
            "n",
            &std::env::current_dir().unwrap(),
            &mut |v| {
                assert_eq!(v["kind"], "activity");
                assert!(result.replace(v).is_none());
            },
        );
        result
    }

    #[test]
    fn only_known_notifications_for_the_active_turn() {
        let item = json!({"type":"commandExecution","id":"c"});
        let mut msg =
            json!({"method":"item/started","params":{"threadId":"t","turnId":"n","item":item}});
        for (thread, turn) in [("child", "n"), ("t", "old"), ("", "n"), ("t", "")] {
            feed(&msg, thread, turn, Path::new("."), &mut |_| panic!());
        }
        msg["id"] = json!(7);
        feed(&msg, "t", "n", Path::new("."), &mut |_| panic!());
        assert!(event(
            "item/commandExecution/outputDelta",
            json!({"itemId":"x","delta":"ignored"})
        )
        .is_none());
        assert!(event("item/completed", json!({"item":{"id":"a","type":"future"}})).is_none());
        for id in ["", "bad\nname", "__proto__", &"x".repeat(129)] {
            assert!(event(
                "item/completed",
                json!({"item":{"id":id,"type":"fileChange"}})
            )
            .is_none());
        }
    }

    #[test]
    fn plan_contains_only_bounded_public_steps() {
        let mut p = json!({"plan":[
            {"step":"Собрать   проект","status":"inProgress","extra":"ignored"},
            {"step":"Проверить сборку","status":"pending"},
            {"step":"ignored","status":"unknown"},
            {"step":"token=0","status":"pending"}
        ],"explanation":"ignored"});
        assert_eq!(
            event("turn/plan/updated", p.clone()).unwrap(),
            json!({
            "kind":"activity", "type":"plan","id":"plan","state":"running","steps":[
                {"step":"Собрать проект","status":"inProgress"},
                {"step":"Проверить сборку","status":"pending"}]})
        );
        p["plan"] = json!([{"step":"Готово","status":"completed"}]);
        assert_eq!(
            event("turn/plan/updated", p.clone()).unwrap()["state"],
            "done"
        );
        p["plan"] = json!(vec![
            json!({"step":"Я".repeat(800),"status":"pending"});
            64
        ]);
        let result = event("turn/plan/updated", p).unwrap();
        assert_eq!(result["steps"].as_array().unwrap().len(), 24);
        assert_eq!(
            result["steps"][0]["step"].as_str().unwrap().chars().count(),
            221
        );
    }

    #[test]
    fn only_commentary_produces_preview_and_replacement() {
        let mut events = Vec::new();
        comment("a", "Перв", &mut |e| events.push(e));
        comment("a", "Первая строка\n", &mut |e| events.push(e));
        comment("a", "Первая строка\ntoken=0\n", &mut |e| {
            events.push(e)
        });
        assert_eq!(
            events,
            vec![json!({"kind":"activity","type":"comment","id":"a",
            "state":"running","phase":"commentary","text":"Первая строка"})]
        );
        let mut p = json!({"item":{"type":"agentMessage","id":"a","text":"Первая строка\nВторая","phase":"commentary"}});
        assert_eq!(
            event("item/completed", p.clone()).unwrap(),
            json!({
            "kind":"activity","type":"comment","id":"a","state":"done",
            "phase":"commentary","text":"Первая строка Вторая"})
        );
        for phase in [Value::Null, json!("partial_answer"), json!("final_answer")] {
            p["item"]["phase"] = phase;
            assert!(event("item/completed", p.clone()).is_none());
        }
        p["item"]["phase"] = json!("commentary");
        p["item"]["moderation"] = json!({"display":{"mode":"hide"}});
        assert!(event("item/started", p.clone()).is_none());
        assert_eq!(event("item/completed", p).unwrap()["text"], "");
        assert!(event(
            "item/agentMessage/delta",
            json!({"itemId":"a","delta":"ignored"})
        )
        .is_none());
        assert!(public_text(&("a".repeat(2000) + " token=0"), 1200).is_none());
        assert!(public_text(&"x".repeat(8193), 1200).is_none());
    }

    #[test]
    fn commands_keep_fixed_labels_with_separate_local_details() {
        let mut p = json!({"item":{"id":"c","type":"commandExecution",
            "command":"/bin/zsh -lc 'cargo test --lib'","aggregatedOutput":"ignored"}});
        let start = event("item/started", p.clone()).unwrap();
        assert_eq!(start["state"], "running");
        assert_eq!(start["text"], "cargo test");
        p["item"]["exitCode"] = json!(1);
        p["item"]["durationMs"] = json!(2165);
        assert_eq!(
            event("item/completed", p.clone()).unwrap(),
            json!({
            "kind":"activity","type":"command","id":"c","state":"error",
            "text":"cargo test","detail":"Код выхода 1 · 2,1 с", "inspection":{"command":"cargo test --lib"}})
        );
        p["item"]["command"] = json!("npm test && echo ignored");
        assert_eq!(
            event("item/completed", p.clone()).unwrap()["text"],
            "Команда с npm test"
        );
        p["item"]["command"] = json!("echo ignored");
        p["item"]["commandActions"] = json!([{"type":"search","path":"src","query":"ignored"}]);
        let result = event("item/completed", p).unwrap();
        assert_eq!(result["operation"], "search");
        assert_eq!(result["files"], json!(["src"]));
        assert!(result["detail"].as_str().unwrap().starts_with("src · "));
        assert!(!result.to_string().contains("ignored"));
        assert_eq!(
            command_label(r#"pwsh.exe -NoProfile -Command "git status --short""#),
            "git status"
        );
        assert_eq!(command_label("/bin/zsh -lc 'git diff --stat'"), "git diff");
        assert_eq!(
            command_label("python3 - <<EOF\nignored\nEOF"),
            "Команда в терминале"
        );
    }

    #[test]
    fn shell_errors_report_only_known_missing_tools_and_nonzero_timings() {
        for (msg, tool) in [
            ("zsh:1: command not found: rg", Some("rg")),
            ("/bin/sh: 1: python: not found", Some("python")),
            ("bash: line 1: sqlite3: command not found", Some("sqlite3")),
            ("zsh:1: command not found: ignored", None),
            ("zsh:1: command not found: rg ignored", None),
            ("", None),
        ] {
            let item = json!({"type":"commandExecution","id":"c","exitCode":127,"durationMs":0,
                "command":"ls && rg ignored","aggregatedOutput":format!("ignored\n{msg}")});
            let result = completed_action(&item, Path::new(".")).unwrap();
            let prefix = tool
                .map(|t| format!("Не найдена команда {t} · "))
                .unwrap_or_default();
            assert_eq!(result["detail"], format!("{prefix}Код выхода 127"));
            assert!(!result.to_string().contains("ignored"));
        }
    }

    #[test]
    fn local_execution_details_are_allowlisted_and_never_include_output() {
        let run = |command: &str| {
            completed_action(
                &json!({"type":"commandExecution","id":"c",
            "command":command,"aggregatedOutput":"ignored","stderr":"ignored",
            "commandActions":[{"type":"unknown","command":"ignored"}]}),
                Path::new("."),
            )
            .unwrap()
        };
        for (raw, expected) in [
            ("git status --short", "git status --short"),
            (
                "/bin/zsh -lc 'rg -n status src/orders.ts'",
                "rg -n status src/orders.ts",
            ),
            (
                "pwsh.exe -NoProfile -Command \"cargo test --lib\"",
                "cargo test --lib",
            ),
            ("npm run build", "npm run build"),
        ] {
            let item = run(raw);
            assert_eq!(item["inspection"], json!({"command":expected}));
            assert!(!item.to_string().contains("ignored"));
        }
        for cmd in [
            "npm test --token ignored",
            "git push https://me:ignored@example.org",
            "npm run build && echo ignored",
            "npm test --password='ignored'",
            "rg -n ignored .env",
            "rg 'Bearer ignored' src",
            "node -e 'ignored'",
            "git status -- /Users/ignored/private",
            "python3 - <<EOF\nignored\nEOF",
            "git log --author ignored@example.org",
            "echo ignored",
            "rg ignored .ssh/known_hosts",
            "git log | head; echo ignored",
            "npm run build --header ignored",
        ] {
            let item = run(cmd);
            assert_eq!(item["inspection"], json!({"masked":true}), "{cmd}");
            assert!(!item.to_string().contains("ignored"));
        }
    }

    #[test]
    fn web_actions_have_bounded_local_queries_and_public_addresses_only() {
        let item = json!({"id":"w","type":"webSearch","query":"raw ignored",
            "action":{"type":"search","queries":["Rust tests","Cargo flags","Rust tests","token=ignored"]},
            "results":[{"title":"ignored","snippet":"ignored","url":"https://docs.example.org/book?a=ignored#section"},
              {"sources":[{"url":"https://docs.example.org/book#ignored"},{"url":"https://api.example.org/spec"}]},
              {"url":"file:///ignored"}]});
        let e = completed_action(&item, Path::new(".")).unwrap();
        assert_eq!(
            e["inspection"],
            json!({"queries":["Rust tests","Cargo flags"],
            "urls":["https://docs.example.org/book","https://api.example.org/spec"],"masked":true})
        );
        assert!(!e.to_string().contains("ignored"));
        for (action, expected) in [
            (Value::Null, json!({"queries":["Cargo doc"]})),
            (
                json!({"type":"search","query":"Cargo flags"}),
                json!({"queries":["Cargo flags"]}),
            ),
            (
                json!({"type":"openPage","url":"https://docs.example.org/a?auth=ignored"}),
                json!({"urls":["https://docs.example.org/a"]}),
            ),
            (
                json!({"type":"findInPage","url":"https://docs.example.org/a","pattern":"cargo test"}),
                json!({"pattern":"cargo test","urls":["https://docs.example.org/a"]}),
            ),
        ] {
            let item = json!({"type":"webSearch","id":"w","query":"Cargo doc","action":action});
            for method in ["item/started", "item/completed"] {
                let event = event(method, json!({"item":item})).unwrap();
                assert_eq!(event["inspection"], expected);
            }
        }
        for address in [
            "javascript:alert(1)",
            "data:text/html,test",
            "file:///etc/hosts",
            "https://127.0.0.1/x",
            "http://localhost/path",
            "http://router.local/",
            "https://login:pass@docs.example.org/",
            "https://docs.example.org/api/token",
            "https://docs.example.org/a%20b",
            "https://docs.example.org:8080/path",
        ] {
            assert!(public_url(address).is_none(), "{address}");
        }
        let many = json!({"queries":(0..70).map(|i|format!("query {i}")).collect::<Vec<_>>(),
             "urls":(0..70).map(|i|format!("https://example.org/{i}")).collect::<Vec<_>>()});
        let bounded = inspection("search", &many).unwrap();
        assert_eq!(bounded["queries"].as_array().unwrap().len(), 4);
        assert_eq!(bounded["urls"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn commands_report_explicit_reads_relative_to_the_project() {
        let cwd = std::env::current_dir().unwrap();
        let item = json!({"id":"read","type":"commandExecution","cwd":cwd.join("src"),
        "command":"ignored","aggregatedOutput":"ignored","commandActions":[
            {"type":"listFiles","path":"folder"},
            {"type":"search","path":"folder","query":"ignored"},
            {"type":"read","name":"ignored","path":"activity.rs","command":"ignored"},
            {"type":"unknown","path":"ignored"},
            {"type":"read","path":cwd.join("src/activity.rs")},
            {"type":"read","path":cwd.join("Cargo.toml")},
            {"type":"read","path":"../../ignored"},
            {"type":"read","path":".env"},
            {"type":"read","path":"ignored; echo ignored"},
            {"type":"read","path":"ignored && echo ignored"},
            {"type":"read","name":"ignored"}
        ]});
        for method in ["item/started", "item/completed"] {
            let result = event(method, json!({"item":item})).unwrap();
            assert_eq!(result["id"], "read");
            assert_eq!(result["text"], "Чтение файла");
            assert_eq!(result["operation"], "read");
            assert_eq!(result["files"], json!(["src/activity.rs", "Cargo.toml"]));
            assert_eq!(result["detail"], "src/activity.rs, Cargo.toml");
            assert!(!result.to_string().contains("ignored"));
        }
    }

    #[test]
    fn snapshot_uses_the_same_action_without_replaying_messages() {
        let cwd = std::env::current_dir().unwrap();
        let item = json!({"id":"read","type":"dynamicToolCall","tool":"read_file",
            "arguments":{"path":"src/activity.rs"},"contentItems":["ignored"]});
        assert_eq!(
            completed_action(&item, &cwd),
            event("item/completed", json!({"item": item}))
        );
        for kind in ["agentMessage", "userMessage", "reasoning", "plan"] {
            let item = json!({"id":"m","type":kind,"phase":"commentary","text":"ignored"});
            assert!(completed_action(&item, &cwd).is_none());
        }
    }

    #[test]
    fn unparsed_commands_require_one_real_file_and_no_shell_expressions() {
        let cwd = Path::new(env!("CARGO_MANIFEST_DIR"));
        let command = |cmd: &str| {
            item_event(
                &json!({"id":"r","type":"commandExecution",
            "command":cmd,"commandActions":[{"type":"unknown","path":"ignored"}]}),
                cwd,
                false,
            )
            .unwrap()
        };
        for cmd in [
            "cat Cargo.toml",
            "/bin/zsh -lc 'cat Cargo.toml'",
            r#"sh -c "head Cargo.toml""#,
        ] {
            assert_eq!(command(cmd)["files"], json!(["Cargo.toml"]));
        }
        for cmd in [
            "cat src",
            "cat ../README.md",
            "cat ignored",
            "echo Cargo.toml",
            "cat $path",
            "cat Cargo.toml | head",
            "cat Cargo.toml; echo ignored",
            "cat Cargo.toml --ignored",
        ] {
            let result = command(cmd);
            assert!(result.get("files").is_none(), "{cmd}");
            assert!(!result.to_string().contains("ignored"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn structured_paths_do_not_follow_project_links() {
        let cwd = std::env::temp_dir().join(format!("herness-activity-{}", std::process::id()));
        std::fs::create_dir(&cwd).unwrap();
        std::os::unix::fs::symlink("../outside", cwd.join("link")).unwrap();
        let paths = json!([{"path":"link/outside.rs"},{"path":"new/file.rs"}]);
        let result = patch_event("p", "done", &paths, &cwd);
        std::fs::remove_file(cwd.join("link")).unwrap();
        std::fs::remove_dir(&cwd).unwrap();
        assert_eq!(result["files"], json!(["new/file.rs"]));
    }

    #[test]
    fn files_are_project_relative_on_both_platforms() {
        let cwd = std::env::current_dir().unwrap();
        let changes = json!([
            {"path":cwd.join("src").join("main.rs"),"diff":"ignored","kind":{"move_path":"src/lib.rs"}},
            {"path":r"ui\app.js"}, {"path":"../other"}, {"path":r"..\other"},
            {"path":"/outside/file.txt"}, {"path":r"C:\outside\file.txt"},
            {"path":r"\\server\share\outside"}, {"path":".env.local"},
            {"path":"src/private.key"}, {"path":"bad\nname"}, {"path":"\u{202e}bad"}
        ]);
        let item = json!({"type":"fileChange","id":"p","changes":changes,"status":"declined"});
        let done = event("item/completed", json!({"item": item})).unwrap();
        let update = event(
            "item/fileChange/patchUpdated",
            json!({"itemId":"p","changes":changes}),
        )
        .unwrap();
        assert_eq!(done["id"], update["id"]);
        assert_eq!(done["state"], "error");
        assert_eq!(update["state"], "running");
        assert_eq!(done["operation"], "write");
        assert_eq!(update["operation"], "write");
        assert_eq!(
            done["files"],
            json!(["src/main.rs", "src/lib.rs", "ui/app.js"])
        );
        assert_eq!(done["files"], update["files"]);
        assert!(!done.to_string().contains("ignored"));
        assert_eq!(done["detail"], "src/main.rs, src/lib.rs, ui/app.js");
        assert_eq!(done["detail"], update["detail"]);
    }

    #[test]
    fn write_history_keeps_more_paths_than_the_live_summary() {
        let changes: Vec<_> = (0..40)
            .map(|i| json!({"path":format!("s/{i}.rs")}))
            .collect();
        let done = event(
            "item/completed",
            json!({"item":{"id":"p","type":"fileChange",
            "status":"completed","changes":changes}}),
        )
        .unwrap();
        assert_eq!(done["state"], "done");
        assert_eq!(done["files"].as_array().unwrap().len(), MAX_FILES);
        assert_eq!(done["files"][23], "s/23.rs");
        assert_eq!(
            done["detail"],
            "s/0.rs, s/1.rs, s/2.rs, s/3.rs, s/4.rs, s/5.rs"
        );
    }

    #[test]
    fn only_known_file_tools_expose_paths() {
        for (kind, tool, args, op, paths) in [
            (
                "mcpToolCall",
                "read_file",
                json!({"path":"doc.txt","extra":"ignored"}),
                "read",
                json!(["doc.txt"]),
            ),
            (
                "dynamicToolCall",
                "read_text_file",
                json!({"file_path":"doc.txt"}),
                "read",
                json!(["doc.txt"]),
            ),
            (
                "mcpToolCall",
                "read_multiple_files",
                json!({"paths":["doc.txt","doc.txt","data.csv","../ignored",".env"]}),
                "read",
                json!(["doc.txt", "data.csv"]),
            ),
            (
                "mcpToolCall",
                "search_files",
                json!({"path":"src","pattern":"ignored"}),
                "search",
                json!(["src"]),
            ),
            ("imageView", "", Value::Null, "read", json!(["test.png"])),
        ] {
            let item = json!({"type":kind,"id":"t","tool":tool,"arguments":args,
                "path":"test.png","result":"ignored","contentItems":["ignored"]});
            let result = event("item/completed", json!({"item":item})).unwrap();
            assert_eq!(result["operation"], op);
            assert_eq!(result["files"], paths);
            assert!(!result.to_string().contains("ignored"));
        }
        let item =
            json!({"type":"mcpToolCall","id":"t","tool":"other","arguments":{"path":"ignored"}});
        let result = event("item/completed", json!({"item":item})).unwrap();
        assert!(result.get("files").is_none());
        assert!(!result.to_string().contains("ignored"));
    }

    #[test]
    fn agents_show_counts_and_safe_task_names_only() {
        let agents = json!({"type":"collabAgentToolCall","id":"a","tool":"wait",
            "receiverThreadIds":["ignored-a","ignored-b"], "prompt":"ignored",
            "agentsStates":{"ignored-a":{"message":"ignored"}}});
        let result = event("item/completed", json!({"item":agents})).unwrap();
        assert_eq!(result["detail"], "Агентов · 2");
        assert!(!result.to_string().contains("ignored"));
        for path in [
            "/root/ui/tests",
            "/root/../ignored",
            "/root/secret",
            "/root/ignored test",
            "ignored",
        ] {
            let item = json!({"type":"subAgentActivity","id":"a","agentPath":path,
                "agentThreadId":"ignored","kind":"completed","model":"ignored"});
            let result = event("item/completed", json!({"item":item})).unwrap();
            assert_eq!(result["type"], "agent");
            assert_eq!(
                result["detail"],
                if path == "/root/ui/tests" { path } else { "" }
            );
            assert!(!result.to_string().contains("ignored"));
        }
    }

    #[test]
    fn tool_progress_and_web_and_agent_calls_do_not_copy_payloads() {
        assert!(event(
            "item/started",
            json!({"item":{"type":"dynamicToolCall","id":"x",
            "tool":"herness_computer"}})
        )
        .is_none());
        for (source, target) in [
            ("mcpToolCall", "tool"),
            ("dynamicToolCall", "tool"),
            ("collabAgentToolCall", "agent"),
            ("webSearch", "search"),
        ] {
            let item = json!({"id":"x","type":source,"tool":"ignored","query":"token=ignored",
                "server":"ignored","arguments":{"extra":"ignored"},"result":"ignored","prompt":"ignored"});
            let result = event("item/completed", json!({"item":item})).unwrap();
            assert_eq!(result["type"], target);
            assert!(!result.to_string().contains("ignored"));
        }
        for (msg, label) in [
            ("40%", "40%"),
            ("101%", "Выполняется"),
            ("ignored", "Выполняется"),
        ] {
            let progress = event(
                "item/mcpToolCall/progress",
                json!({"itemId":"x","message":msg}),
            )
            .unwrap();
            assert_eq!(
                progress,
                json!({"kind":"activity","type":"tool","id":"x","state":"running","detail":label})
            );
        }
    }
}
