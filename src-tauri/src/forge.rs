//! Operations on the selected repository's origin. No local commits, fetch,
//! arbitrary endpoints, credentials or command lines from the UI.
use crate::store::{err, Result, Store};
use serde_json::{json, Value};
use std::env;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Manager;

const CHANGED: &str = "Репозиторий, ветка или ревизия изменились. Обнови список изменений.";
const UNAVAILABLE: &str = "Не удалось сверить ответ сервера. Обнови список запросов.";
const UNCERTAIN: &str =
    "Сервер не подтвердил операцию. Проверь запрос в браузере или обнови список перед повтором.";

#[derive(Debug, PartialEq)]
struct Origin {
    host: String,
    path: String,
}

fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 512
        && !s.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn hash(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Origin {
    fn parse(remote: &str) -> Option<Self> {
        // Accept literal host/path forms only. Never return the raw remote
        // (which may contain embedded passwords) in errors or UI state.
        let (host, path) = if let Some(s) = remote.strip_prefix("git@") {
            s.split_once(':')?
        } else if let Some(s) = remote.strip_prefix("ssh://git@") {
            let (host, path) = s.split_once('/')?;
            let host = if let Some((host, port)) = host.split_once(':') {
                if port.parse::<u16>().ok()? == 0 {
                    return None;
                }
                host
            } else {
                host
            };
            (host, path)
        } else {
            remote.strip_prefix("https://")?.split_once('/')?
        };
        let name = host.split_once(':').map_or(host, |(h, _)| h);
        if let Some((_, port)) = host.split_once(':') {
            if port.parse::<u16>().ok()? == 0 {
                return None;
            }
        }
        if host.len() > 255
            || !name.contains('.')
            || name.split('.').any(|s| {
                s.is_empty()
                    || s.starts_with('-')
                    || s.ends_with('-')
                    || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            })
        {
            return None;
        }
        let path = path.trim_end_matches('/');
        let path = path.strip_suffix(".git").unwrap_or(path);
        if path.len() > 500
            || !path.contains('/')
            || path.split('/').any(|s| {
                s.is_empty()
                    || matches!(s, "." | "..")
                    || !s
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
            })
        {
            return None;
        }
        let host = host.to_ascii_lowercase();
        if host == "github.com" && path.split('/').count() != 2 {
            return None;
        }
        Some(Self {
            host,
            path: path.to_owned(),
        })
    }

    fn github(&self) -> bool {
        self.host == "github.com"
    }
    fn cli(&self) -> &'static str {
        if self.github() {
            "gh"
        } else {
            "glab"
        }
    }
    fn name(&self) -> String {
        format!("{}/{}", self.host, self.path)
    }
    fn project(&self) -> String {
        if self.github() {
            format!("repos/{}", self.path)
        } else {
            format!("projects/{}", encode(&self.path))
        }
    }

    fn command(&self) -> Result<Command> {
        let tool = self.cli();
        let executable = format!("{tool}{}", env::consts::EXE_SUFFIX);
        let mut dirs: Vec<PathBuf> = env::var_os("PATH")
            .map(|v| env::split_paths(&v).filter(|p| p.is_absolute()).collect())
            .unwrap_or_default();
        #[cfg(target_os = "macos")]
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        #[cfg(windows)]
        if let Some(dir) = env::var_os("ProgramFiles") {
            dirs.push(PathBuf::from(dir).join(if self.github() { "GitHub CLI" } else { "glab" }));
        }
        let binary = dirs
            .into_iter()
            .map(|d| d.join(&executable))
            .find(|p| p.is_file())
            .ok_or_else(|| {
                format!(
                    "Установи {tool} и выполни «{tool} auth login --hostname {}».",
                    self.host
                )
            })?;
        let mut cmd = Command::new(binary);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        // Keep project-local configuration and unscoped environment tokens
        // out of the CLI. Let it resolve only its own host-specific login.
        cmd.current_dir(
            env::current_exe()
                .map_err(|_| UNAVAILABLE)?
                .parent()
                .ok_or(UNAVAILABLE)?,
        )
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GLAB_CHECK_UPDATE", "false")
        .env("GLAB_SHOW_WHATS_NEW", "false")
        .env("GLAB_NO_PROMPT", "1")
        .env("GLAB_NOTIFY_SKILL_UPDATES", "false")
        .env("GLAB_SKIP_TLS_VERIFY", "false")
        .env("GLAB_API_PROTOCOL", "https")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NO_COLOR", "1");
        for key in [
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "GITLAB_TOKEN",
            "GITLAB_ACCESS_TOKEN",
            "OAUTH_TOKEN",
            "CI_JOB_TOKEN",
            "GITLAB_API_HOST",
            "GITLAB_HOST",
            "GITLAB_URI",
            "GL_HOST",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GH_REPO",
            "GH_HOST",
            "CI",
            "GITLAB_CI",
            "GLAB_ENABLE_CI_AUTOLOGIN",
            "GH_DEBUG",
            "GLAB_DEBUG",
        ] {
            cmd.env_remove(key);
        }
        Ok(cmd)
    }

    fn check_host(&self) -> Result<()> {
        if !self.github() && self.host != "gitlab.com" {
            let mut cmd = self.command()?;
            cmd.args(["config", "get", "user", "--global", "--host", &self.host]);
            if run(cmd, None).is_none_or(|s| s.iter().all(u8::is_ascii_whitespace)) {
                return Err(format!("Для этого сервера нужен вход в GitLab. В терминале выполни «glab auth login --hostname {}».",self.host));
            }
        }
        Ok(())
    }

    fn api(&self, method: &str, endpoint: &str, body: Option<Value>) -> Result<Value> {
        let mut cmd = self.command()?;
        cmd.args([
            "api",
            "--hostname",
            &self.host,
            "--method",
            method,
            endpoint,
        ]);
        if body.is_some() {
            cmd.args(["--input", "-", "--header", "Content-Type: application/json"]);
        }
        let bytes =
            run(cmd, body).ok_or_else(|| match method {
                "POST" | "PUT" => UNCERTAIN.to_string(),
                _ => format!(
                "Нет доступа к {}. Проверь сеть, права и вход через «{} auth login --hostname {}».",
                self.name(), self.cli(), self.host
            ),
            })?;
        serde_json::from_slice(&bytes).map_err(|_| {
            if method == "GET" {
                UNAVAILABLE
            } else {
                UNCERTAIN
            }
            .to_owned()
        })
    }
}

// Read stdout concurrently to avoid pipe deadlock. Discard stderr completely,
// including CLI diagnostics that can contain confidential remote details.
fn run(mut cmd: Command, body: Option<Value>) -> Option<Vec<u8>> {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        const LIMIT: u64 = 8 * 1024 * 1024;
        stdout.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() <= LIMIT as usize).then_some(bytes)
    });
    let mut stdin = child.stdin.take()?;
    let sent = body.is_none_or(|b| stdin.write_all(b.to_string().as_bytes()).is_ok());
    drop(stdin);
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(s)) if s.success() && sent => return reader.join().ok()?,
            Ok(Some(_)) => return None,
            Ok(None) if start.elapsed() < Duration::from_secs(22) => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn local(dir: &Path, req: &Value) -> Result<Origin> {
    let cwd = dir.to_str().ok_or(CHANGED)?;
    let origin = crate::git(
        cwd,
        &[
            "config",
            "--file",
            ".git/config",
            "--no-includes",
            "--get-all",
            "remote.origin.url",
        ],
    )
    .and_then(|s| Origin::parse(&s))
    .ok_or("Укажи для origin адрес GitHub или GitLab по SSH или HTTPS без встроенных паролей.")?;
    let (branch, sha, _, _) = crate::changes::refs(dir)?;
    if !hash(&sha)
        || req["sha"] != sha
        || !label(&branch)
        || req["branch"] != branch
        || (req["action"] != "list" && req["origin"] != origin.name())
    {
        return Err(CHANGED.into());
    }
    Ok(origin)
}

// Normalize only requests from this exact repository, never a fork that
// happens to have a branch with the same name.
fn item(v: &Value, github: bool, project_id: u64, branch: &str) -> Option<Value> {
    let (number, source, target, sha) = if github {
        if v["state"] != "open"
            || v["head"]["repo"]["id"] != project_id
            || v["base"]["repo"]["id"] != project_id
        {
            return None;
        }
        (
            &v["number"],
            &v["head"]["ref"],
            &v["base"]["ref"],
            &v["head"]["sha"],
        )
    } else {
        if v["state"] != "opened"
            || v["source_project_id"] != project_id
            || v["target_project_id"] != project_id
        {
            return None;
        }
        (
            &v["iid"],
            &v["source_branch"],
            &v["target_branch"],
            &v["sha"],
        )
    };
    let number = number.as_u64()?;
    let target = target.as_str()?;
    let sha = sha.as_str()?;
    if number == 0 || source != branch || !hash(sha) || !label(target) || target == branch {
        return None;
    }
    let draft = v["draft"] == true || v["work_in_progress"] == true;
    Some(
        json!({"number":number,"target":target,"sha":sha,"draft":draft,"title":v["title"].as_str()?.chars().take(256).collect::<String>()}),
    )
}

// Only ever publish an existing commit on the selected non-default branch.
// A lease also protects a new branch if a lookup failed or raced another push.
// Existing branches require verified ancestry as well as that exact lease.
pub(crate) fn publish_args(dir: &Path, req: &Value) -> Result<Vec<String>> {
    let cwd = dir.to_str().ok_or(CHANGED)?;
    let (branch, sha, base, _) = crate::changes::refs(dir)?;
    let target = req["target"].as_str().filter(|s| label(s)).ok_or(CHANGED)?;
    if branch == target
        || branch.is_empty()
        || req["branch"] != branch
        || req["sha"] != sha
        || !hash(&sha)
        || req["confirmed"] != true
        || base != format!("origin/{target}")
    {
        return Err(CHANGED.into());
    }
    let reference = format!("refs/heads/{branch}");
    crate::git(cwd, &["check-ref-format", &reference]).ok_or(CHANGED)?;
    let previous = match req.get("expected") {
        Some(Value::Null) => "",
        Some(Value::String(old)) if hash(old) && old != &sha => {
            crate::git(cwd,&["--no-replace-objects","merge-base","--is-ancestor",old,&sha])
               .ok_or("Ветку нельзя продвинуть без перезаписи истории. Обнови локальную копию и проверь изменения.")?;
            old.as_str()
        }
        _ => return Err(CHANGED.into()),
    };
    Ok(vec![
        "--no-replace-objects".into(),
        "-c".into(),
        "remote.origin.mirror=false".into(),
        "push".into(),
        "--porcelain".into(),
        "--no-follow-tags".into(),
        "--recurse-submodules=no".into(),
        format!("--force-with-lease={reference}:{previous}"),
        "origin".into(),
        format!("{sha}:{reference}"),
    ])
}
fn publish(dir: &Path, req: &Value, origin: &Origin) -> Result<Value> {
    let cwd = dir.to_str().ok_or(CHANGED)?;
    let args = publish_args(dir, req)?;
    // Reject multiple destinations, URL rewriting and separate push URLs.
    let url = crate::git(
        cwd,
        &[
            "config",
            "--file",
            ".git/config",
            "--no-includes",
            "--get-all",
            "remote.origin.url",
        ],
    )
    .ok_or(CHANGED)?;
    if Origin::parse(&url).as_ref() != Some(origin)
        || crate::git(cwd, &["remote", "get-url", "--push", "--all", "origin"]).as_deref()
            != Some(url.as_str())
        || crate::git(cwd, &["remote", "get-url", "--all", "origin"]).as_deref()
            != Some(url.as_str())
    {
        return Err(
            "Для публикации требуется один совпадающий адрес чтения и записи origin.".into(),
        );
    }
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.current_dir(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never");
    run(cmd,None).ok_or("Git не подтвердил публикацию. Обнови список, проверь ветку, доступ к origin и локальные проверки перед повтором.")?;
    Ok(json!({"published":req["sha"]}))
}

fn perform(
    origin: &Origin,
    req: &Value,
    mut api: impl FnMut(&str, &str, Option<Value>) -> Result<Value>,
) -> Result<Value> {
    let github = origin.github();
    let project = origin.project();
    let branch = req["branch"].as_str().filter(|s| label(s)).ok_or(CHANGED)?;
    let sha = req["sha"].as_str().filter(|s| hash(s)).ok_or(CHANGED)?;
    let action = req["action"].as_str().ok_or(CHANGED)?;
    let requests = format!(
        "{project}/{}",
        if github { "pulls" } else { "merge_requests" }
    );
    let info = api("GET", &project, None)?;
    let slug = if github {
        "full_name"
    } else {
        "path_with_namespace"
    };
    if !info[slug]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(&origin.path))
    {
        return Err(CHANGED.into());
    }
    let id = info["id"].as_u64().ok_or(UNAVAILABLE)?;
    let default = info["default_branch"]
        .as_str()
        .filter(|s| label(s))
        .ok_or(UNAVAILABLE)?;
    if action == "merge" {
        let n = req["number"].as_u64().filter(|n| *n > 0).ok_or(CHANGED)?;
        if req["confirmed"] != true || req["projectId"] != id {
            return Err(CHANGED.into());
        }
        let endpoint = format!("{requests}/{n}");
        let raw = api("GET", &endpoint, None)?;
        let current = item(&raw, github, id, branch).ok_or(CHANGED)?;
        if current["number"] != n
            || current["sha"] != sha
            || current["target"] != req["target"]
            || current["draft"] != false
        {
            return Err(CHANGED.into());
        }
        let ready = if github {
            raw["mergeable"] == true
                && matches!(raw["mergeable_state"].as_str(), Some("clean" | "has_hooks"))
        } else {
            raw["detailed_merge_status"] == "mergeable" && raw["has_conflicts"] != true
        };
        if !ready {
            return Err("Сервер пока не разрешает слияние. Открой запрос и проверь согласования, тесты и конфликты.".into());
        }
        let body = if github {
            json!({"sha":sha})
        } else {
            json!({"sha":sha,"should_remove_source_branch":false})
        };
        let response = api("PUT", &format!("{endpoint}/merge"), Some(body))?;
        let merged = if github {
            response["merged"] == true
        } else {
            response["state"] == "merged" && response["iid"] == n
        };
        if !merged {
            return Err(UNCERTAIN.into());
        }
        return Ok(json!({"merged":true}));
    }
    let branch_path = if github {
        "branches"
    } else {
        "repository/branches"
    };
    let field = if github { "sha" } else { "id" };
    let published = api(
        "GET",
        &format!("{project}/{branch_path}/{}", encode(branch)),
        None,
    )
    .ok()
    .and_then(|v| {
        if v["name"] != branch {
            return None;
        }
        v["commit"][field]
            .as_str()
            .filter(|s| hash(s))
            .map(str::to_owned)
    });
    if action == "publish" {
        if req["confirmed"] != true
            || req["projectId"] != id
            || branch == default
            || req["target"] != default
            || req.get("expected") != Some(&json!(published))
            || published.as_deref() == Some(sha)
        {
            return Err(CHANGED.into());
        }
        return api("PUBLISH", "", None);
    }
    if action == "create" {
        if req["projectId"] != id
            || branch == default
            || req["target"] != default
            || published.as_deref() != Some(sha)
        {
            return Err(CHANGED.into());
        }
        let title = req["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| label(s) && s.chars().count() <= 180)
            .ok_or("Укажи заголовок запроса до 180 символов.")?;
        let body = if github {
            json!({"title":title,"head":branch,"base":default})
        } else {
            json!({"title":title,"source_branch":branch,"target_branch":default,"remove_source_branch":false})
        };
        let raw = api("POST", &requests, Some(body))?;
        let result = item(&raw, github, id, branch).ok_or(UNCERTAIN)?;
        if result["target"] != default || result["sha"] != sha {
            return Err(UNCERTAIN.into());
        }
        return Ok(result);
    }
    if action != "list" {
        return Err(CHANGED.into());
    }
    let query = if github {
        let owner = origin.path.split('/').next().ok_or(CHANGED)?;
        format!("state=open&head={}", encode(&format!("{owner}:{branch}")))
    } else {
        format!("state=opened&scope=all&source_branch={}", encode(branch))
    };
    let raw = api("GET", &format!("{requests}?{query}&per_page=100"), None)?;
    let rows = raw.as_array().ok_or(UNAVAILABLE)?;
    let items: Vec<_> = rows
        .iter()
        .filter_map(|row| item(row, github, id, branch))
        .collect();
    Ok(
        json!({"origin":origin.name(),"projectId":id,"kind":if github{"PR"}else{"MR"},"target":default,"published":published,"items":items,"truncated":rows.len()>=100}),
    )
}

fn open_request(origin: &Origin, number: u64) -> Result<Value> {
    let path = if origin.github() {
        "pull"
    } else {
        "-/merge_requests"
    };
    let url = format!("https://{}/{path}/{number}", origin.name());
    open_in_browser(&url)
}

pub(crate) fn open_in_browser(url: &str) -> Result<Value> {
    #[cfg(windows)]
    let opened = {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let address: Vec<_> = url.encode_utf16().chain([0]).collect();
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                windows_sys::w!("open"),
                address.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            ) as isize
                > 32
        }
    };
    #[cfg(not(windows))]
    let opened = Command::new(if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "xdg-open"
    })
    .arg(url)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .status()
    .is_ok_and(|s| s.success());
    opened
        .then_some(Value::Null)
        .ok_or_else(|| "Не удалось открыть ссылку в браузере.".into())
}

#[tauri::command]
pub async fn forge(
    app: tauri::AppHandle,
    cwd: String,
    repo: String,
    request: Value,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        let dir = crate::changes::checked_repo(&db, &cwd, &repo)?;
        let origin = local(&dir, &request)?;
        origin.check_host()?;
        if request["action"] == "open" {
            return open_request(
                &origin,
                request["number"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or(CHANGED)?,
            );
        }
        perform(&origin, &request, |method, path, body| {
            if matches!(method, "POST" | "PUT" | "PUBLISH") {
                if crate::changes::checked_repo(&db, &cwd, &repo)? != dir
                    || local(&dir, &request)? != origin
                {
                    return Err(CHANGED.into());
                }
                // A task could have started while waiting for the host. Never
                // hold the run lock across an external process or network I/O.
                let active = app.state::<crate::Activity>();
                let runs = active.runs.lock().map_err(err)?;
                let project = Path::new(&cwd);
                if runs.keys().any(|(path, _)| {
                    let other = Path::new(path);
                    project.starts_with(other) || other.starts_with(project)
                }) {
                    return Err("Дождись завершения задач в этой папке.".into());
                }
            }
            if method == "PUBLISH" {
                return publish(&dir, &request, &origin);
            }
            origin.api(method, path, body)
        })
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn fixtures(github: bool) -> (Origin, Value, Value, Value) {
        let origin = Origin::parse(if github {
            "https://github.com/acme/orders.git"
        } else {
            "git@gitlab.example.test:acme/web/orders.git"
        })
        .unwrap();
        let data = json!({"id":7,"full_name":origin.path,"path_with_namespace":origin.path,"default_branch":"stable"});
        let request = json!({"origin":origin.name(),"projectId":7,"branch":"fix/tax","target":"stable","sha":SHA,"number":53,"title":"Fix tax","confirmed":true});
        let item = if github {
            json!({"title":"Fix tax","number":53,"state":"open","head":{"repo":{"id":7},"ref":"fix/tax","sha":SHA},"base":{"repo":{"id":7},"ref":"stable"},"mergeable":true,"mergeable_state":"clean"})
        } else {
            json!({"title":"Fix tax","iid":53,"state":"opened","source_branch":"fix/tax","target_branch":"stable","source_project_id":7,"target_project_id":7,"sha":SHA,"detailed_merge_status":"mergeable"})
        };
        (origin, request, data, item)
    }

    #[test]
    fn first_publication_requires_a_bound_explicit_confirmation() {
        for github in [false, true] {
            let (origin, mut req, data, _) = fixtures(github);
            req["action"] = json!("publish");
            req["expected"] = Value::Null;
            for k in ["confirmed", "projectId", "target", "expected", "branch"] {
                let mut stale = req.clone();
                stale[k] = if k == "branch" {
                    json!("stable")
                } else {
                    json!("wrong")
                };
                assert!(perform(&origin, &stale, |verb, path, _| {
                    assert_eq!(verb, "GET");
                    if path == origin.project() {
                        Ok(data.clone())
                    } else {
                        Err("not found".into())
                    }
                })
                .is_err());
            }
            let mut count = 0;
            perform(&origin, &req, |verb, path, _| {
                if verb == "PUBLISH" {
                    count += 1;
                    return Ok(Value::Null);
                }
                if path == origin.project() {
                    Ok(data.clone())
                } else {
                    Err("not found".into())
                }
            })
            .unwrap();
            assert_eq!(count, 1);
            // Someone already created this branch.
            assert!(perform(&origin, &req, |verb, path, _| {
                assert_eq!(verb, "GET");
                if path == origin.project() {
                    Ok(data.clone())
                } else {
                    Ok(json!({"name":"fix/tax","commit":{"sha":SHA,"id":SHA}}))
                }
            })
            .is_err());
        }
    }
    #[test]
    fn only_literal_remotes_without_embedded_secrets() {
        let origin =
            Origin::parse("ssh://git@gitlab.example.test:2222/acme/web/orders.git").unwrap();
        assert_eq!(origin.project(), "projects/acme%2Fweb%2Forders");
        assert_eq!(origin.cli(), "glab");
        assert_eq!(Origin::parse("git@GitHub.com:a/b.git").unwrap().cli(), "gh");
        for bad in [
            "https://login:password@github.com/org/repo",
            "file:///tmp/git",
            "git@-bad.test:a/repo",
            "https://gitlab.example.test/a/../../b",
            "https://github.com/a/b#page",
            "https://github.com/a/b?query",
            "git@github.com:a/b/c",
            "https://gitlab.test/.../%2F",
            "https://gitlab.test/a/repo\nother",
        ] {
            assert!(Origin::parse(bad).is_none());
        }
    }

    #[test]
    fn lists_only_same_repository_and_branch_without_writing() {
        for github in [true, false] {
            let (origin, mut request, project, row) = fixtures(github);
            request["action"] = json!("list");
            let mut fork = row.clone();
            if github {
                fork["head"]["repo"]["id"] = json!(9);
            } else {
                fork["source_project_id"] = json!(9);
            }
            let result = perform(&origin, &request, |method, path, body| {
                assert_eq!(method, "GET");
                assert!(body.is_none());
                if path == origin.project() {
                    return Ok(project.clone());
                }
                if path.ends_with("branches/fix%2Ftax") {
                    return Ok(json!({"name":"fix/tax","commit":{"sha":SHA,"id":SHA}}));
                }
                assert!(path.contains(if github {
                    "head=acme%3Afix%2Ftax"
                } else {
                    "source_branch=fix%2Ftax"
                }));
                Ok(json!([fork, row]))
            })
            .unwrap();
            assert_eq!(result["items"].as_array().unwrap().len(), 1);
            assert_eq!(result["published"], SHA);
        }
    }

    #[test]
    fn creates_only_from_the_published_commit_to_the_default_branch() {
        for github in [true, false] {
            let (origin, mut request, project, row) = fixtures(github);
            request["action"] = json!("create");
            for (target, published, allowed) in [
                ("main", SHA, false),
                ("stable", "", false),
                ("stable", SHA, true),
            ] {
                request["target"] = json!(target);
                let mut writes = 0;
                let result = perform(&origin, &request, |method, path, body| {
                    if method == "GET" {
                        if path == origin.project() {
                            return Ok(project.clone());
                        }
                        return Ok(
                            json!({"name":"fix/tax","commit":{"sha":published,"id":published}}),
                        );
                    }
                    assert_eq!(method, "POST");
                    writes += 1;
                    let expected = if github {
                        json!({"title":"Fix tax","head":"fix/tax","base":"stable"})
                    } else {
                        json!({"title":"Fix tax","source_branch":"fix/tax","target_branch":"stable","remove_source_branch":false})
                    };
                    assert_eq!(body, Some(expected));
                    Ok(row.clone())
                });
                assert_eq!(result.is_ok(), allowed);
                assert_eq!(writes, i32::from(allowed));
            }
        }
    }

    #[test]
    fn rejects_changed_or_blocked_requests_and_always_binds_merge_to_sha() {
        for github in [true, false] {
            let (origin, mut request, project, row) = fixtures(github);
            request["action"] = json!("merge");
            for case in [
                "confirmation",
                "sha",
                "target",
                "draft",
                "checks",
                "project",
                "ok",
            ] {
                let mut req = request.clone();
                let mut latest = row.clone();
                match case {
                    "confirmation" => req["confirmed"] = json!(false),
                    "sha" => req["sha"] = json!("a".repeat(40)),
                    "target" => req["target"] = json!("different"),
                    "draft" => latest["draft"] = json!(true),
                    "checks" => {
                        latest["mergeable_state"] = json!("blocked");
                        latest["detailed_merge_status"] = json!("not_approved");
                    }
                    "project" => req["projectId"] = json!(12),
                    _ => {}
                }
                let mut writes = 0;
                let result = perform(&origin, &req, |method, path, body| {
                    if method == "GET" {
                        if path == origin.project() {
                            return Ok(project.clone());
                        }
                        assert!(path.ends_with("/53"));
                        return Ok(latest.clone());
                    }
                    assert_eq!(method, "PUT");
                    assert!(path.ends_with("/53/merge"));
                    let expected = if github {
                        json!({"sha":SHA})
                    } else {
                        json!({"sha":SHA,"should_remove_source_branch":false})
                    };
                    assert_eq!(body, Some(expected));
                    writes += 1;
                    Ok(json!({"iid":53,"state":"merged","merged":true}))
                });
                assert_eq!(result.is_ok(), case == "ok");
                assert_eq!(writes, i32::from(case == "ok"));
            }
        }
    }
}
