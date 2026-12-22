//! Local read-only inspection. No arbitrary Git arguments, paths or revisions from IPC.
//! A private Git directory isolates status/diff from the checkout's config, hooks,
//! filters, external diff, fsmonitor, remote helpers and partial-clone fetches.
use crate::store::{err, sensitive, Result, Store};
use crypto_box::aead::{rand_core::RngCore, OsRng};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::Manager;

const BAD: &str =
    "Нужен обычный локальный репозиторий внутри проекта, без ссылок и внешнего хранилища Git.";
const FAILED: &str = "Git не смог прочитать репозиторий. Проверь установку Git и обнови список.";
const STALE: &str = "Изменения больше нет. Обнови список файлов.";
const LARGE: &str = "Предпросмотр ограничен 256 КБ и 5 000 строками на файл.";
const PRIVATE: &str = "Содержимое скрыто. В файле могут быть ключи или другие секреты.";
const LIMIT: usize = 256 * 1024;

fn ordinary(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    m.is_dir() || m.is_file()
}

fn relative(p: &str) -> bool {
    !p.contains(['\\', ':', '\0'])
        && !p.chars().any(char::is_control)
        && p.split('/').all(|c| {
            !matches!(c, "" | "." | "..")
                && !c.trim_end_matches(['.', ' ']).eq_ignore_ascii_case(".git")
        })
}

// Check every ancestor independently, including those of a file now deleted.
fn within(root: &Path, p: &str, nested: bool) -> Result<PathBuf> {
    if !relative(p) {
        return Err(BAD.into());
    }
    let mut path = root.to_owned();
    for part in p.split('/') {
        path.push(part);
        match path.symlink_metadata() {
            Ok(m) if ordinary(&m) => {
                if !nested && m.is_dir() && path.join(".git").symlink_metadata().is_ok() {
                    return Err(BAD.into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err(BAD.into()),
        }
    }
    Ok(path)
}

pub(crate) fn checked_repo(db: &Store, cwd: &str, repo: &str) -> Result<PathBuf> {
    db.check(cwd)?;
    let root = Path::new(cwd);
    let path = if repo == "." {
        root.to_owned()
    } else {
        within(root, repo, true)?
    };
    let git = path.join(".git");
    if path.canonicalize().map_err(|_| BAD)? != path
        || !git
            .symlink_metadata()
            .is_ok_and(|m| ordinary(&m) && m.is_dir())
    {
        return Err(BAD.into());
    }
    for file in ["config", "HEAD", "index", "objects", "refs", "packed-refs"] {
        within(&git, file, true)?;
    }
    if !git.join("HEAD").is_file() || !git.join("objects").is_dir() || !git.join("refs").is_dir() {
        return Err(BAD.into());
    }
    Ok(path)
}

fn discover(root: &Path) -> Value {
    let mut dirs = std::collections::VecDeque::from([(root.to_owned(), 0)]);
    let mut repos = Vec::new();
    let mut truncated = false;
    let mut count = 0;
    'scan: while let Some((dir, depth)) = dirs.pop_front() {
        let git = dir.join(".git");
        if git
            .symlink_metadata()
            .is_ok_and(|m| ordinary(&m) && m.is_dir())
        {
            let path = dir.strip_prefix(root).unwrap();
            if let Some(p) = path.to_str() {
                let name = p.replace(std::path::MAIN_SEPARATOR, "/");
                if name.is_empty() {
                    repos.push(".".to_owned())
                } else if relative(&name) {
                    repos.push(name)
                }
            }
        }
        if repos.len() >= 64 {
            truncated = true;
            break;
        }
        if depth >= 6 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            count += 1;
            if count > 50_000 {
                truncated = true;
                break 'scan;
            }
            let name = e.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with('.')
                || matches!(
                    name,
                    "node_modules" | "target" | "vendor" | "dist" | "build" | "__pycache__"
                )
            {
                continue;
            }
            if e.file_type().is_ok_and(|m| m.is_dir())
                && e.path().symlink_metadata().is_ok_and(|m| ordinary(&m))
            {
                dirs.push_back((e.path(), depth + 1))
            }
        }
    }
    repos.sort();
    json!({"repos":repos,"truncated":truncated})
}

fn bounded(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = opts.open(path).map_err(|_| STALE)?;
    let meta = file.metadata().map_err(|_| BAD)?;
    if !ordinary(&meta) || !meta.is_file() {
        return Err(BAD.into());
    }
    if meta.len() > limit as u64 {
        return Err(LARGE.into());
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| STALE)?;
    if bytes.len() > limit {
        return Err(LARGE.into());
    }
    Ok(bytes)
}

fn optional(root: &Path, p: &str, limit: usize) -> Result<String> {
    let path = within(root, p, true)?;
    if !path.exists() {
        return Ok(String::new());
    }
    String::from_utf8(bounded(&path, limit)?).map_err(|_| BAD.into())
}

fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|c| c.is_ascii_hexdigit())
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let mut bytes = [0; 16];
        OsRng.try_fill_bytes(&mut bytes).map_err(err)?;
        let dir =
            std::env::temp_dir().join(format!("herness-diff-{:032x}", u128::from_be_bytes(bytes)));
        let mut build = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            build.mode(0o700);
        }
        build.create(&dir).map_err(err)?;
        Ok(Self(dir))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Object lookup must never follow an alternate database or an object symlink.
fn check_objects(objects: &Path) -> Result<()> {
    let mut dirs = vec![(objects.to_owned(), 0)];
    let mut count = 0;
    while let Some((dir, depth)) = dirs.pop() {
        for e in fs::read_dir(dir).map_err(|_| BAD)? {
            let e = e.map_err(|_| BAD)?;
            count += 1;
            let ty = e.file_type().map_err(|_| BAD)?;
            #[cfg(windows)]
            if !ordinary(&e.metadata().map_err(|_| BAD)?) {
                return Err(BAD.into());
            }
            if count > 200_000
                || (!ty.is_dir() && !ty.is_file())
                || matches!(
                    e.file_name().to_str(),
                    Some("alternates" | "http-alternates")
                )
            {
                return Err(BAD.into());
            }
            if ty.is_dir() {
                if depth >= 3 {
                    return Err(BAD.into());
                }
                dirs.push((e.path(), depth + 1))
            }
        }
    }
    Ok(())
}

struct View {
    root: PathBuf,
    shadow: Scratch,
    branch: String,
    commit: String,
    base: String,
    base_id: String,
}

pub(crate) fn refs(root: &Path) -> Result<(String, String, String, String)> {
    let git = root.join(".git");
    let head = optional(&git, "HEAD", 2048)?;
    let packed = optional(&git, "packed-refs", 8 * 1024 * 1024)?;
    let resolve = |name: &str| -> Result<String> {
        let raw = optional(&git, name, 1024)?;
        let id = if raw.is_empty() {
            packed
                .lines()
                .filter_map(|s| s.split_once(' '))
                .find(|(_, n)| *n == name)
                .map_or("", |(id, _)| id)
        } else {
            raw.trim()
        };
        if !id.is_empty() && !oid(id) {
            return Err(BAD.into());
        }
        Ok(id.to_owned())
    };
    let (branch, commit) = if let Some(name) = head.trim().strip_prefix("ref: refs/heads/") {
        (name.to_owned(), resolve(&format!("refs/heads/{name}"))?)
    } else if oid(head.trim()) {
        (String::new(), head.trim().to_owned())
    } else {
        return Err(BAD.into());
    };
    let remote = optional(&git, "refs/remotes/origin/HEAD", 2048)?;
    let preferred = remote
        .trim()
        .strip_prefix("ref: refs/remotes/origin/")
        .filter(|s| relative(s));
    let (mut base, mut base_id) = (String::new(), String::new());
    for name in preferred
        .map(|s| format!("remotes/origin/{s}"))
        .into_iter()
        .chain(
            [
                "remotes/origin/main",
                "remotes/origin/master",
                "heads/main",
                "heads/master",
            ]
            .map(str::to_owned),
        )
    {
        let sha = resolve(&format!("refs/{name}"))?;
        if !sha.is_empty() {
            base = name.split_once('/').unwrap().1.to_owned();
            base_id = sha;
            break;
        }
    }
    Ok((branch, commit, base, base_id))
}

impl View {
    fn open(root: PathBuf) -> Result<Self> {
        let git = root.join(".git");
        check_objects(&git.join("objects"))?;
        let (branch, commit, base, base_id) = refs(&root)?;
        let shadow = Scratch::new()?;
        fs::create_dir(shadow.0.join("refs")).map_err(err)?;
        fs::write(
            shadow.0.join("HEAD"),
            if commit.is_empty() {
                "ref: refs/heads/unborn\n".into()
            } else {
                format!("{commit}\n")
            },
        )
        .map_err(err)?;
        if commit.len() == 64 {
            fs::write(
                shadow.0.join("config"),
                "[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n",
            )
            .map_err(err)?;
        }
        let exclude = within(&git, "info/exclude", true)?;
        if exclude.is_file() {
            fs::create_dir(shadow.0.join("info")).map_err(err)?;
            fs::write(
                shadow.0.join("info/exclude"),
                bounded(&exclude, 1024 * 1024)?,
            )
            .map_err(err)?;
        }
        Ok(Self {
            root,
            shadow,
            branch,
            commit,
            base,
            base_id,
        })
    }

    fn git(&self, args: &[&str], limit: usize) -> Result<Vec<u8>> {
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
                cmd.env_remove(k);
            }
        }
        let git = self.root.join(".git");
        let empty = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let mut child = cmd
            .current_dir(&self.shadow.0)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", empty)
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_DIR", &self.shadow.0)
            .env("GIT_WORK_TREE", &self.root)
            .env("GIT_OBJECT_DIRECTORY", git.join("objects"))
            .env("GIT_INDEX_FILE", git.join("index"))
            .args([
                "--no-optional-locks",
                "--no-pager",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.untrackedCache=false",
                "-c",
                &format!("core.attributesFile={empty}"),
                "-c",
                &format!("core.excludesFile={empty}"),
            ])
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| FAILED)?;
        let mut bytes = Vec::new();
        let read = child
            .stdout
            .take()
            .unwrap()
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes);
        if read.is_err() || bytes.len() > limit {
            let _ = child.kill();
        }
        let status = child.wait().map_err(|_| FAILED)?;
        if bytes.len() > limit {
            return Err(if limit <= 2 * LIMIT {
                LARGE
            } else {
                "Слишком много изменений для просмотра."
            }
            .into());
        }
        if read.is_err() || !status.success() {
            return Err(FAILED.into());
        }
        Ok(bytes)
    }

    fn ancestor(&self) -> Result<String> {
        if self.base_id.is_empty() || self.commit.is_empty() {
            return Err("Нет базовой ветки или первого коммита.".into());
        }
        let bytes = self
            .git(&["merge-base", &self.base_id, &self.commit], 128)
            .map_err(|_| "Не найден общий коммит. Возможно, история репозитория неполная.")?;
        let id = std::str::from_utf8(&bytes).map_err(|_| BAD)?.trim();
        if !oid(id) {
            return Err(BAD.into());
        }
        Ok(id.to_owned())
    }

    fn rows(&self, from: Option<&str>, only: Option<&str>) -> Result<(Vec<Value>, bool)> {
        let mut args = if let Some(sha) = from {
            vec![
                "diff",
                "--name-status",
                "--no-textconv",
                "--no-ext-diff",
                "--no-renames",
                "--ignore-submodules=all",
                "-z",
                sha,
                "HEAD",
                "--",
            ]
        } else {
            vec![
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignore-submodules=all",
                "--untracked-files=all",
                "--",
            ]
        };
        args.extend(only);
        let bytes = self.git(&args, 8 * 1024 * 1024)?;
        let mut records = bytes.split(|b| *b == 0);
        let mut rows = Vec::new();
        let mut truncated = false;
        while let Some(r) = records.next() {
            if r.is_empty() {
                break;
            }
            if rows.len() >= 1000 {
                truncated = true;
                break;
            }
            let path = if from.is_some() {
                records.next().ok_or(BAD)?
            } else {
                r.get(3..).ok_or(BAD)?
            };
            let Ok(path) = std::str::from_utf8(path) else {
                truncated = true;
                continue;
            };
            if path.ends_with('/') {
                continue;
            } // independent checkout
            if !relative(path) {
                truncated = true;
                continue;
            }
            let mut add = |scope: &str, status: u8| {
                rows.push(json!({"scope":scope,"path":path,"status":(status as char).to_string()}))
            };
            if from.is_some() {
                add("branch", r[0])
            } else if r.starts_with(b"??") {
                add("untracked", b'?')
            } else if r[..2].contains(&b'U') || matches!(&r[..2], b"AA" | b"DD") {
                add("conflict", b'U')
            } else {
                if r[0] != b' ' {
                    add("staged", r[0])
                }
                if r[1] != b' ' {
                    add("unstaged", r[1])
                }
            }
        }
        Ok((rows, truncated))
    }

    fn list(&self, branch: bool) -> Result<Value> {
        let from = branch.then(|| self.ancestor()).transpose()?;
        let (files, truncated) = self.rows(from.as_deref(), None)?;
        Ok(
            json!({"branch":self.branch,"commit":self.commit,"base":self.base,"files":files,"truncated":truncated}),
        )
    }

    fn file(&self, scope: &str, path: &str) -> Result<Value> {
        let target = within(&self.root, path, false)?;
        if path.to_lowercase().split('/').any(|s| {
            s == ".env"
                || s.starts_with(".env.")
                || s.ends_with(".pem")
                || s.ends_with(".key")
                || matches!(
                    s,
                    ".ssh"
                        | ".aws"
                        | ".npmrc"
                        | ".netrc"
                        | "id_rsa"
                        | "id_ed25519"
                        | "credentials.json"
                        | "auth.json"
                )
        }) {
            return Err(PRIVATE.into());
        }
        let from = (scope == "branch").then(|| self.ancestor()).transpose()?;
        let (rows, _) = self.rows(from.as_deref(), Some(path))?;
        let row = rows
            .iter()
            .find(|r| r["path"] == path && r["scope"] == scope)
            .ok_or(STALE)?;
        let status = row["status"].as_str().ok_or(STALE)?;
        if scope == "conflict" {
            return Err("Конфликт слияния. Разреши конфликт в редакторе и обнови список.".into());
        }
        if status == "T" {
            return Err("Тип файла изменён. Просмотр недоступен.".into());
        }
        let blob = |rev: &str| self.git(&["cat-file", "blob", &format!("{rev}:{path}")], LIMIT);
        let old = if status == "A" || scope == "untracked" {
            Vec::new()
        } else if scope == "unstaged" {
            blob(":0")?
        } else {
            blob(from.as_deref().unwrap_or("HEAD"))?
        };
        let new = if status == "D" {
            Vec::new()
        } else {
            match scope {
                "staged" => blob(":0")?,
                "branch" => blob("HEAD")?,
                _ => bounded(&target, LIMIT)?,
            }
        };
        let before = preview(old)?;
        let after = preview(new)?;
        let diff = if scope == "untracked" {
            let mut patch = format!("@@ -0,0 +1,{} @@\n", after.lines().count());
            for line in after.lines() {
                patch.push('+');
                patch.push_str(line);
                patch.push('\n')
            }
            patch
        } else {
            let mut args = vec![
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--ignore-submodules=all",
            ];
            if let Some(sha) = from.as_deref() {
                args.extend([sha, "HEAD"])
            }
            if scope == "staged" {
                args.push("--cached")
            }
            args.extend(["--", path]);
            let bytes = self.git(&args, 2 * LIMIT)?;
            let text = String::from_utf8(bytes).map_err(|_| BAD)?;
            if sensitive(&text) {
                return Err(PRIVATE.into());
            }
            text.lines()
                .skip_while(|line| !line.starts_with("@@ "))
                .collect::<Vec<_>>()
                .join("\n")
        };
        Ok(json!({"diff":diff,"content":if status=="D"{before}else{after},"deleted":status=="D"}))
    }
}

fn preview(data: Vec<u8>) -> Result<String> {
    let text = String::from_utf8(data)
        .ok()
        .filter(|s| !s.contains('\0'))
        .ok_or("Двоичный файл или кодировка отличается от UTF-8.")?;
    if text.lines().count() > 5000 {
        return Err(LARGE.into());
    }
    if sensitive(&text) {
        return Err(PRIVATE.into());
    }
    Ok(text)
}

#[tauri::command]
pub async fn change_repos(app: tauri::AppHandle, cwd: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().check(&cwd)?;
        Ok(discover(Path::new(&cwd)))
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn change_list(
    app: tauri::AppHandle,
    cwd: String,
    repo: String,
    branch: bool,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        View::open(checked_repo(&app.state::<Store>(), &cwd, &repo)?)?.list(branch)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn change_file(
    app: tauri::AppHandle,
    cwd: String,
    repo: String,
    scope: String,
    path: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        View::open(checked_repo(&app.state::<Store>(), &cwd, &repo)?)?.file(&scope, &path)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn git(root: &Path, args: &[&str]) {
        let mut cmd = Command::new("git");
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().to_ascii_uppercase().starts_with("GIT_") {
                cmd.env_remove(k);
            }
        }
        let empty = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let out = cmd
            .current_dir(root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", empty)
            .args([
                "-c",
                "user.name=Demo",
                "-c",
                "user.email=demo@example.invalid",
                "-c",
                "core.autocrlf=false",
                "-c",
                &format!("core.hooksPath={empty}"),
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{:?} {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }
    fn fixture() -> (Scratch, Store, String, PathBuf) {
        let dir = Scratch::new().unwrap();
        let db = Store::open(Path::new(":memory:")).unwrap();
        let root = dir.0.canonicalize().unwrap();
        let repo = root.join("apps/demo");
        fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]);
        let cwd = root.to_str().unwrap().to_string();
        assert!(checked_repo(&db, &cwd, "apps/demo").is_err());
        db.register(&cwd).unwrap();
        assert_eq!(checked_repo(&db, &cwd, "apps/demo").unwrap(), repo);
        (dir, db, cwd, repo)
    }
    #[test]
    fn publish_only_advances_a_reviewed_local_fixture() {
        let (_scratch, _db, _cwd, repo) = fixture();
        let bare = repo.parent().unwrap().join("remote.git");
        git(&repo, &["init", "--bare", bare.to_str().unwrap()]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["commit", "--allow-empty", "-m", "base"]);
        git(&repo, &["checkout", "-b", "work"]);
        git(&repo, &["commit", "--allow-empty", "-m", "first"]);
        let first = refs(&repo).unwrap().1;
        let mut req =
            json!({"confirmed":true,"branch":"work","sha":first,"target":"main","expected":null});
        assert!(crate::forge::publish_args(&repo, &req).is_err());
        git(&repo, &["update-ref", "refs/remotes/origin/main", "main"]);
        let args = crate::forge::publish_args(&repo, &req).unwrap();
        git(&repo, &args.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(
            crate::git(bare.to_str().unwrap(), &["rev-parse", "refs/heads/work"]),
            Some(first.clone())
        );
        git(&repo, &["commit", "--allow-empty", "-m", "second"]);
        assert!(crate::forge::publish_args(&repo, &req).is_err());
        let next = refs(&repo).unwrap().1;
        req["sha"] = json!(next);
        req["expected"] = json!(first);
        let args = crate::forge::publish_args(&repo, &req).unwrap();
        git(&repo, &args.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(
            crate::git(bare.to_str().unwrap(), &["rev-parse", "refs/heads/work"]),
            Some(next.clone())
        );
        git(&repo, &["checkout", "-b", "other", "main"]);
        git(&repo, &["commit", "--allow-empty", "-m", "diverged"]);
        req["branch"] = json!("other");
        req["sha"] = json!(refs(&repo).unwrap().1);
        req["expected"] = json!(next);
        assert!(crate::forge::publish_args(&repo, &req).is_err());
    }
    #[test]
    fn separate_index_worktree_deleted_untracked_and_branch() {
        let (_dir, _db, cwd, repo) = fixture();
        git(Path::new(&cwd), &["init", "-b", "root"]);
        assert_eq!(
            discover(Path::new(&cwd))["repos"],
            json!([".", "apps/demo"])
        );
        fs::write(repo.join("hello world.txt"), "base\n").unwrap();
        fs::write(repo.join("drop.txt"), "old\n").unwrap();
        fs::write(repo.join(".gitignore"), "ignored\n").unwrap();
        git(&repo, &["add", "."]);
        let unborn = View::open(repo.clone()).unwrap();
        assert_eq!(
            unborn.file("staged", "drop.txt").unwrap()["content"],
            "old\n"
        );
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
        git(
            &repo,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/trunk",
            ],
        );
        git(&repo, &["checkout", "-b", "feature/one"]);
        fs::write(repo.join("hello world.txt"), "commit\n").unwrap();
        git(&repo, &["commit", "-am", "next"]);
        git(&repo, &["pack-refs", "--all"]);
        fs::write(repo.join("hello world.txt"), "staged\n").unwrap();
        git(&repo, &["add", "hello world.txt"]);
        fs::write(repo.join("hello world.txt"), "changed\n").unwrap();
        fs::remove_file(repo.join("drop.txt")).unwrap();
        fs::write(repo.join("-next.txt"), "first\nsecond\n").unwrap();
        fs::write(repo.join("ignored"), "ignore\n").unwrap();
        let index = fs::read(repo.join(".git/index")).unwrap();
        let view = View::open(repo.clone()).unwrap();
        let info = view.list(false).unwrap();
        assert_eq!(info["branch"], "feature/one");
        assert_eq!(info["base"], "origin/trunk");
        assert_eq!(info["files"].as_array().unwrap().len(), 4);
        for (scope, before, after) in [
            ("branch", "base", "commit"),
            ("staged", "commit", "staged"),
            ("unstaged", "staged", "changed"),
        ] {
            let item = view.file(scope, "hello world.txt").unwrap();
            assert_eq!(item["content"], format!("{after}\n"));
            assert!(item["diff"]
                .as_str()
                .unwrap()
                .contains(&format!("-{before}\n+{after}")));
        }
        assert_eq!(
            view.list(true).unwrap()["files"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            view.file("unstaged", "drop.txt").unwrap()["content"],
            "old\n"
        );
        assert!(view.file("untracked", "-next.txt").unwrap()["diff"]
            .as_str()
            .unwrap()
            .contains("+second"));
        assert!(view.file("untracked", "ignored").is_err());
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    }

    #[test]
    fn rejects_private_large_binary_files_and_unsafe_paths() {
        let (_dir, db, cwd, repo) = fixture();
        for p in [
            "../other",
            "apps/../demo",
            ".git",
            "/",
            "apps/demo/.git",
            "C:/dir",
        ] {
            assert!(checked_repo(&db, &cwd, p).is_err());
        }
        fs::write(repo.join("private.txt"), "password=example").unwrap();
        fs::write(repo.join(".env"), "X=example").unwrap();
        fs::write(repo.join("binary"), [0, 3, 7]).unwrap();
        fs::write(repo.join("large"), vec![b'a'; LIMIT + 1]).unwrap();
        let view = View::open(repo.clone()).unwrap();
        for path in [
            "private.txt",
            ".env",
            "binary",
            "large",
            "../file",
            ".git/config",
            "*",
        ] {
            assert!(view.file("untracked", path).is_err(), "{path}");
        }
        fs::write(repo.join(".git/objects/info/alternates"), "../other").unwrap();
        assert!(View::open(repo).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_filters_and_repo_config() {
        use std::os::unix::fs::symlink;
        let (_dir, db, cwd, repo) = fixture();
        fs::write(repo.join("data.txt"), "base\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-m", "base"]);
        git(&repo, &["config", "filter.demo.clean", "touch marker; cat"]);
        git(&repo, &["config", "diff.external", "touch marker"]);
        git(&repo, &["config", "core.fsmonitor", "touch marker"]);
        fs::write(repo.join(".gitattributes"), "*.txt filter=demo\n").unwrap();
        fs::write(repo.join("data.txt"), "change\n").unwrap();
        let other = Scratch::new().unwrap();
        symlink(&other.0, repo.join("outside")).unwrap();
        assert!(checked_repo(&db, &cwd, "apps/demo/outside").is_err());
        let view = View::open(repo.clone()).unwrap();
        assert!(view.file("untracked", "outside/test").is_err());
        assert!(view.file("unstaged", "data.txt").unwrap()["diff"]
            .as_str()
            .unwrap()
            .contains("+change"));
        assert!(!repo.join("marker").exists());
        symlink(&other.0, repo.join(".git/objects/example")).unwrap();
        assert!(View::open(repo).is_err());
    }
}
