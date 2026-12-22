#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod attachments;
mod budget;
mod changes;
mod codex;
mod computer;
mod context;
mod forge;
mod graph;
mod link;
mod notify;
mod phone_access;
mod pty;
mod relay_setup;
mod servers;
mod sudo_store;
// Unit tests substitute all OS input and capture with deterministic fakes.
#[cfg_attr(test, allow(dead_code))]
mod screen;
mod skills;
mod store;
mod workbench;

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use store::{err, Result, Semantic, Store};
use tauri::{ipc::Channel, Manager, State};

type Key = (String, String);
struct Running {
    run_id: String,
    cancel: Arc<AtomicBool>,
    answers: mpsc::SyncSender<Value>,
}

#[derive(Default)]
struct Activity {
    local_prompt: AtomicBool,
    runs: Mutex<HashMap<Key, Running>>,
    grants: Mutex<HashSet<Key>>,
    phone_claims: Mutex<HashSet<Key>>,
    listed: Mutex<HashMap<String, HashSet<String>>>,
}
// A desktop action must never race a native permission prompt from another task.
struct LocalPrompt<'a>(&'a AtomicBool);
impl Drop for LocalPrompt<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
impl Activity {
    fn local_permission(&self) -> Result<LocalPrompt<'_>> {
        self.local_prompt
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| {
                "Сначала завершите управление компьютером или закройте окно разрешения."
            })?;
        Ok(LocalPrompt(&self.local_prompt))
    }
    fn for_run(
        &self,
        key: Key,
        run_id: &str,
        action: impl FnOnce(&Running) -> Result<()>,
    ) -> Result<()> {
        let runs = self.runs.lock().map_err(err)?;
        let running = runs
            .get(&key)
            .filter(|r| r.run_id == run_id)
            .ok_or("Запуск уже завершён или изменился.")?;
        action(running)
    }
}
#[tauri::command]
fn desktop_notify(app: tauri::AppHandle, db: State<Store>, kind: String) -> Result<()> {
    if kind == "test" || db.wants_notification(&kind)? {
        notify::desktop_notify(&app, &kind)?;
    }
    Ok(())
}
#[tauri::command]
fn load_state(app: tauri::AppHandle, db: State<Store>, semantic: State<Semantic>) -> Result<Value> {
    let data = db.load()?;
    semantic.schedule(app, false);
    Ok(data)
}
#[tauri::command]
fn semantic_retry(app: tauri::AppHandle, semantic: State<Semantic>) {
    semantic.schedule(app, true)
}
#[tauri::command]
fn semantic_status(db: State<Store>, semantic: State<Semantic>, cwd: String) -> Result<Value> {
    semantic.status(&db, &cwd)
}
#[tauri::command]
async fn project_outcomes(
    app: tauri::AppHandle,
    cwd: String,
    query: String,
    filter: String,
    offset: usize,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>()
            .outcomes(&cwd, &query, &filter, offset, 40)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn project_timeline(app: tauri::AppHandle, cwd: String, offset: usize) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Store>().timeline(&cwd, offset, 60))
        .await
        .map_err(err)?
}
#[tauri::command]
async fn history_list(
    app: tauri::AppHandle,
    cwd: String,
    cursor: Option<String>,
    archived: bool,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        db.check(&cwd)?;
        let mut response = codex::import::list(&cwd, cursor, archived)?;
        let mut visible = Vec::new();
        let mut ids = HashSet::new();
        if let Some(items) = response["items"].as_array_mut() {
            for item in items.drain(..) {
                if let Some(id) = item["id"].as_str() {
                    if !db.managed(id)? {
                        ids.insert(id.to_owned());
                        visible.push(item);
                    }
                }
            }
        }
        response["items"] = Value::Array(visible);
        app.state::<Activity>()
            .listed
            .lock()
            .map_err(err)?
            .insert(cwd, ids);
        Ok(response)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn history_read(app: tauri::AppHandle, cwd: String, id: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        db.check(&cwd)?;
        let allowed = app
            .state::<Activity>()
            .listed
            .lock()
            .map_err(err)?
            .get(&cwd)
            .is_some_and(|ids| ids.contains(&id));
        if !allowed || db.managed(&id)? {
            return Err("Выбери диалог из списка проекта заново.".into());
        }
        codex::import::read(&cwd, &id)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn estimate_tokens(text: String) -> Result<usize> {
    tauri::async_runtime::spawn_blocking(move || budget::estimate(&text))
        .await
        .map_err(err)?
}
#[tauri::command]
async fn graph_snippet(
    app: tauri::AppHandle,
    cwd: String,
    file: String,
    line: usize,
    label: String,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().check(&cwd)?;
        app.state::<graph::Graphs>()
            .snippet(&cwd, &file, line, &label)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn graph_refresh(app: tauri::AppHandle, cwd: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().check(&cwd)?;
        app.state::<graph::Graphs>().refresh(&cwd)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn memory_find(
    app: tauri::AppHandle,
    cwd: String,
    query: String,
    exclude: Option<String>,
    offset: Option<usize>,
    mode: Option<String>,
) -> Result<Value> {
    if query.len() > 100_000 {
        return Err("Слишком длинный запрос".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        let auto = exclude.is_some();
        let q = query.chars().take(1200).collect::<String>();
        let mut result = app.state::<Semantic>().search(
            &db,
            &app.state::<graph::Graphs>(),
            &cwd,
            &q,
            exclude.as_deref(),
            mode.as_deref().unwrap_or("hybrid"),
            offset.unwrap_or_default(),
            if auto { 6 } else { 60 },
        )?;
        let lower = q.to_lowercase();
        let overview = if auto {
            [
                "структур",
                "архитектур",
                "обзор проекта",
                "как устроен",
                "связи модул",
                "architecture",
            ]
            .iter()
            .any(|key| lower.contains(key))
        } else {
            q.trim().is_empty()
        };
        let mut graph_query = q.clone();
        if auto {
            db.add_outcomes(&cwd, &mut result)?;
            // Link terminology in older answers to the project's current code.
            if let Some(hits) = result["hits"].as_array() {
                for word in hits
                    .iter()
                    .filter_map(|h| h["excerpt"].as_str())
                    .flat_map(|s| s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_'))
                    .filter(|s| {
                        s.len() >= 5
                            && s.len() <= 80
                            && (s.contains('_')
                                || s.chars().skip(1).any(|c| c.is_ascii_uppercase()))
                    })
                    .take(7)
                {
                    graph_query.push(' ');
                    graph_query.push_str(word);
                }
            }
        }
        result["graph"] = app.state::<graph::Graphs>().search(
            &cwd,
            &graph_query,
            if auto { 3 } else { 16 },
            overview,
        );
        Ok(result)
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn agent_history(
    app: tauri::AppHandle,
    cwd: String,
    task: Option<String>,
    run: Option<String>,
    offset: Option<usize>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().agent_history(
            &cwd,
            task.as_deref(),
            run.as_deref(),
            offset.unwrap_or(0),
        )
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn run_log(db: State<'_, Store>, cwd: String, task: String) -> Result<Value> {
    db.run_log(&cwd, &task)
}
#[tauri::command]
async fn save_state(app: tauri::AppHandle, data: Value) -> Result<()> {
    // The WebView serializes snapshots and still awaits the durable write before launch.
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().write(data)?;
        app.state::<Semantic>().schedule(app.clone(), false);
        Ok(())
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn choose_folder(db: State<'_, Store>) -> Result<Option<Value>> {
    let Some(choice) = rfd::AsyncFileDialog::new()
        .set_title("Выберите проект Herness")
        .pick_folder()
        .await
    else {
        return Ok(None);
    };
    let path = choice.path().canonicalize().map_err(err)?;
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or("Выберите папку проекта")?;
    let cwd = path.to_str().ok_or("Путь не поддерживается")?;
    db.register(cwd)?;
    Ok(Some(json!({"name":name,"cwd":cwd})))
}

#[tauri::command]
async fn refresh_limits() -> Result<Value> {
    tauri::async_runtime::spawn_blocking(codex::refresh_limits)
        .await
        .map_err(err)?
}

// Standalone CLI windows are independent of Herness. Only local, explicit
// interactions can launch them, with a registered folder and a fixed argument list.
#[tauri::command]
async fn open_cli(
    db: State<'_, Store>,
    activity: State<'_, Activity>,
    cwd: String,
    read_only: bool,
) -> Result<()> {
    db.check(&cwd)?;
    if activity
        .runs
        .lock()
        .map_err(err)?
        .keys()
        .any(|(path, _)| Path::new(path).starts_with(&cwd) || Path::new(&cwd).starts_with(path))
    {
        return Err("Дождись завершения задач этой папки.".into());
    }
    tauri::async_runtime::spawn_blocking(move || codex::open_cli(&cwd, read_only))
        .await
        .map_err(err)?
}
#[tauri::command]
async fn inspect(app: tauri::AppHandle) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        codex::inspect_for(Some(&app.state::<codex::Prepared>()))
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn access_grant(
    db: State<'_, Store>,
    activity: State<'_, Activity>,
    cwd: String,
    id: String,
    enable: bool,
) -> Result<bool> {
    let key = (cwd.clone(), id.clone());
    if !enable {
        activity.grants.lock().map_err(err)?.remove(&key);
        return Ok(false);
    }
    db.check(&cwd)?;
    let _permission = activity.local_permission()?;
    let answer=rfd::AsyncMessageDialog::new().set_level(rfd::MessageLevel::Warning)
        .set_title("Herness · Полный доступ")
        .set_description(format!("Задача {id}\n{cwd}\n\nРазрешить агенту команды без изоляции Codex и дополнительных запросов? Он сможет менять и удалять файлы вне проекта и обращаться к сети с правами вашего пользователя. Доступ действует на один запуск этой задачи. Его можно отключить до отправки запроса."))
        .set_buttons(rfd::MessageButtons::YesNo).show().await;
    if answer != rfd::MessageDialogResult::Yes {
        return Ok(false);
    }
    activity.grants.lock().map_err(err)?.insert(key);
    Ok(true)
}

fn local_request(state: &Value, cwd: &str, id: &str) -> bool {
    local_agent_request(state, cwd, id, false)
}

fn local_agent_request(state: &Value, cwd: &str, id: &str, sudo: bool) -> bool {
    state["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["cwd"] == cwd)
        .flat_map(|p| p["tasks"].as_array().into_iter().flatten())
        .any(|t| {
            t["id"] == id
                && t["state"] == "active"
                && (sudo || t["access"] == "project")
                && t["remote"].is_null()
                && t["portable"].is_null()
                && t["pending"].is_null()
                && t["phoneRun"].is_null()
                && (sudo || t["team"].is_null())
                && (sudo
                    || t["messages"]
                        .as_array()
                        .and_then(|a| a.last())
                        .is_some_and(|m| m["role"] == "user"))
        })
}

#[tauri::command]
async fn launch(
    app: tauri::AppHandle,
    activity: State<'_, Activity>,
    db: State<'_, Store>,
    id: String,
    run_id: String,
    mut req: codex::Run,
    agent_role: Option<String>,
    phone: Option<Value>,
    events: Channel<Value>,
) -> Result<Value> {
    db.check(&req.cwd)?;
    if id.is_empty()
        || id.len() > 100
        || run_id.is_empty()
        || run_id.len() > 100
        || req.prompt.trim().is_empty()
        || req.prompt.len() > 256_000
    {
        return Err("Проверьте размер запроса и выбранную задачу.".into());
    }
    if !req.images.is_empty() {
        let dir = app.path().app_data_dir().map_err(err)?;
        req.images = attachments::resolve(&dir, &req.images)?;
    }
    if !req.ssh_sudo.is_empty()
        && (req.access != "full"
            || agent_role.as_deref() != Some("work")
            || !local_agent_request(&db.load()?, &req.cwd, &id, true))
    {
        return Err("Для sudo нужен локальный запуск исполнителя с полным доступом.".into());
    }
    let computer = req.computer;
    let _permission = if computer {
        if req.access != "project"
            || req.thread.is_some()
            || !local_request(&db.load()?, &req.cwd, &id)
        {
            return Err("Управление компьютером доступно только для разового локального запуска в рабочей папке.".into());
        }
        Some(activity.local_permission()?)
    } else {
        None
    };
    let key = (req.cwd.clone(), id);
    if let Some(proof) = phone {
        if req.access != "full"
            || agent_role.as_deref() != Some("work")
            || req.computer
            || !req.ssh_sudo.is_empty()
            || !phone_access::claim(&activity, &db.load()?, &key.0, &key.1, &proof)
        {
            return Err("Полный доступ с телефона не подтверждён для этой задачи.".into());
        }
    } else if req.access == "full" && !activity.grants.lock().map_err(err)?.remove(&key) {
        return Err("Подтвердите полный доступ для текущей задачи".into());
    }
    if !matches!(req.access.as_str(), "read" | "project" | "full") {
        return Err("Неизвестный режим доступа".into());
    }
    if let Some(thread) = &req.thread {
        db.verify(thread, &key.0, &key.1)?
    }
    let flag = Arc::new(AtomicBool::new(false));
    let (answers, receiver) = mpsc::sync_channel(16);
    {
        let mut runs = activity.runs.lock().map_err(err)?;
        if (computer && !runs.is_empty())
            || (!computer && activity.local_prompt.load(Ordering::Acquire))
        {
            return Err(
                "Завершите другие запуски и системные запросы перед управлением компьютером."
                    .into(),
            );
        }
        if runs.keys().any(|(cwd, _)| {
            Path::new(cwd).starts_with(&key.0) || Path::new(&key.0).starts_with(cwd)
        }) {
            return Err("В этой папке уже работает агент.".into());
        }
        runs.insert(
            key.clone(),
            Running {
                run_id: run_id.clone(),
                cancel: flag.clone(),
                answers,
            },
        );
    }
    let identity = key.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut issue = None;
        let store = app.state::<Store>();
        let role = agent_role.as_deref().unwrap_or("work");
        // Diagnostics never block recovery of an answer or change permissions.
        let logging = store
            .agent_start(
                &identity.0,
                &identity.1,
                &run_id,
                (&req.model, &req.effort),
                &req.access,
                role,
            )
            .is_ok();
        let mut history_ok = logging;
        let warn = || {
            let _ = events.send(json!({"kind":"historyWarning"}));
        };
        if !logging {
            warn();
        }
        // Channel delivery can lag behind the final IPC response. The final
        // snapshot lets the view include trailing evidence before saving.
        let mut observations = Vec::new();
        let prepared = app.state::<codex::Prepared>();
        let mut output = codex::run_with_sudo(
            req,
            |event| {
                if history_ok
                    && event["kind"] == "activity"
                    && store
                        .agent_event(&identity.0, &identity.1, &run_id, &event)
                        .is_err()
                {
                    history_ok = false;
                    warn();
                }
                if event["kind"] == "observation" {
                    observations.push(event.clone());
                }
                if let Some(thread) = event["thread"].as_str().filter(|_| !computer) {
                    if let Err(e) = app
                        .state::<Store>()
                        .attach(thread, &identity.0, &identity.1)
                    {
                        issue = Some(e);
                        flag.store(true, Ordering::Release);
                        return;
                    }
                }
                if events.send(event).is_err() {
                    flag.store(true, Ordering::Release)
                }
            },
            flag.clone(),
            receiver,
            (role == "work").then_some((&*prepared, identity.1.as_str())),
            |args| {
                context::lookup(
                    &app.state::<Store>(),
                    &app.state::<graph::Graphs>(),
                    &app.state::<Semantic>(),
                    &identity.0,
                    args,
                )
            },
            |id, command, cancel| {
                let _guard = app.state::<Activity>();
                let _permission = _guard.local_permission()?;
                servers::agent_sudo(&store, &identity.0, id, command, cancel)
            },
        );
        if let Some(e) = issue {
            output = Err(e);
        }
        if let Ok(ref mut value) = output {
            store::generated::publish(&store, &identity.0, &identity.1, value);
            value["observations"] = Value::Array(observations);
            if let Some(thread) = value["thread"].as_str().filter(|_| !computer) {
                if let Err(e) = store.attach(thread, &identity.0, &identity.1) {
                    output = Err(e);
                }
            }
        }
        if logging {
            let state = if flag.load(Ordering::Acquire)
                && output
                    .as_ref()
                    .err()
                    .is_none_or(|e| e == "Запрос остановлен")
            {
                "paused"
            } else if output.is_ok() {
                "done"
            } else {
                "error"
            };
            let tokens = output.as_ref().ok().and_then(|v| v["tokens"].as_u64());
            if store
                .agent_finish(&identity.0, &identity.1, &run_id, state, tokens)
                .is_err()
                && history_ok
            {
                warn();
            }
        }
        output
    })
    .await;
    activity.runs.lock().map_err(err)?.remove(&key);
    result.map_err(err)?
}
#[tauri::command]
fn stop(activity: State<Activity>, cwd: String, id: String, run_id: String) -> Result<()> {
    activity.for_run((cwd, id), &run_id, |r| {
        r.cancel.store(true, Ordering::Release);
        Ok(())
    })
}
#[tauri::command]
fn answer_question(
    activity: State<Activity>,
    cwd: String,
    id: String,
    run_id: String,
    answer: Value,
) -> Result<()> {
    if !answer["key"].is_string() || answer.to_string().len() > 131_072 {
        return Err("Проверьте размер ответа и номер вопроса.".into());
    }
    activity.for_run((cwd, id), &run_id, |r| {
        if r.cancel.load(Ordering::Acquire) {
            return Err("Запуск остановлен.".into());
        }
        r.answers
            .try_send(answer)
            .map_err(|_| "Не удалось передать ответ агенту.".into())
    })
}
#[tauri::command]
async fn portable_open() -> Result<Option<String>> {
    let Some(f) = rfd::AsyncFileDialog::new()
        .add_filter("Herness", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let path = f.path();
    if !path.is_file() || path.metadata().map_err(err)?.len() > 131072 {
        return Err("Выберите JSON до 128 КБ".into());
    }
    std::fs::read_to_string(path).map(Some).map_err(err)
}
#[tauri::command]
async fn transcript_save(app: tauri::AppHandle, data: String) -> Result<bool> {
    if data.len() > 16 * 1024 * 1024 {
        return Err("Переписка превышает 16 МБ.".into());
    }
    let Some(f) = rfd::AsyncFileDialog::new()
        .add_filter("Markdown", &["md"])
        .set_file_name("Herness.md")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let activity = app.state::<Activity>();
    let _local = activity.local_permission()?;
    if f.path().extension().and_then(|s| s.to_str()) != Some("md") {
        return Err("Выбери файл .md".into());
    }
    std::fs::write(f.path(), data).map_err(err)?;
    Ok(true)
}
#[tauri::command]
async fn portable_save(name: String, data: String) -> Result<bool> {
    let value: Value = serde_json::from_str(&data).map_err(err)?;
    if data.len() > 131072 || value["format"] != "herness/1" {
        return Err("Неверный формат файла Herness".into());
    }
    let filename = Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Herness.json");
    let Some(f) = rfd::AsyncFileDialog::new()
        .add_filter("Herness", &["json"])
        .set_file_name(filename)
        .save_file()
        .await
    else {
        return Ok(false);
    };
    if f.path().extension().and_then(|s| s.to_str()) != Some("json") {
        return Err("Выберите файл .json".into());
    }
    std::fs::write(f.path(), data).map_err(err)?;
    Ok(true)
}
fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let r = cmd
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-C",
            cwd,
        ])
        .args(args)
        .output()
        .ok()?;
    r.status
        .success()
        .then(|| String::from_utf8_lossy(&r.stdout).trim().to_string())
}
#[tauri::command]
async fn git_info(db: State<'_, Store>, cwd: String) -> Result<Value> {
    db.check(&cwd)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(commit) = git(&cwd, &["rev-parse", "--verify", "HEAD"]) else {
            return Value::Null;
        };
        let branch =
            git(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_else(|| "HEAD".into());
        let dirty = git(&cwd, &["status", "--porcelain", "--untracked-files=normal"])
            .is_none_or(|s| !s.is_empty());
        json!({"branch":branch,"commit":commit,"dirty":dirty})
    })
    .await
    .map_err(err)
}
#[tauri::command]
async fn watch_link(app: tauri::AppHandle, events: tauri::ipc::Channel<String>) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(err)?;
    link::watch(&dir, move |status| events.send(status.to_owned()).is_ok())
}
#[tauri::command]
async fn lan_link(
    app: tauri::AppHandle,
    peers: Value,
    events: tauri::ipc::Channel<Value>,
) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        link::configure_lan(&dir, peers, std::net::Ipv4Addr::UNSPECIFIED, move |event| {
            events.send(event).is_ok()
        })
    })
    .await
    .map_err(err)?
}
#[tauri::command]
async fn device_link(app: tauri::AppHandle, req: Value) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || link::call(&dir, req))
        .await
        .map_err(err)?
}
#[tauri::command]
async fn list_skills(app: tauri::AppHandle, cwd: String) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().check(&cwd)?;
        skills::catalog(&cwd)
    })
    .await
    .map_err(err)?
}

// Only the registered project, a bundled ID and its digest cross the IPC boundary.
// There is no API for an agent to approve the dialog or supply file contents.
#[tauri::command]
async fn install_skill(
    app: tauri::AppHandle,
    cwd: String,
    id: String,
    sha256: String,
) -> Result<bool> {
    let (cwd, id, sha256, path) = {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<_> {
            handle.state::<Store>().check(&cwd)?;
            let path = skills::candidate(&cwd, &id, &sha256)?;
            Ok((cwd, id, sha256, path))
        })
        .await
        .map_err(err)?
    }?;
    let activity = app.state::<Activity>();
    let _permission = activity.local_permission()?;
    let answer=rfd::AsyncMessageDialog::new()
        .set_level(rfd::MessageLevel::Info)
        .set_title("Herness · Установка навыка")
        .set_description(format!(
          "Установить {id} из комплекта Herness {}?\n\nПроект\n{cwd}\n\nНовый файл\n{path}\n\nТолько текст инструкций. Herness создаст недостающие папки. Codex сможет применять навык в этом проекте. Права агента не изменятся.",
          env!("CARGO_PKG_VERSION")
        ))
        .set_buttons(rfd::MessageButtons::YesNo).show().await;
    if answer != rfd::MessageDialogResult::Yes {
        return Ok(false);
    }
    drop(_permission);
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Store>().check(&cwd)?;
        skills::install(&cwd, &id, &sha256).map(|_| true)
    })
    .await
    .map_err(err)?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(Activity::default())
        .manage(pty::Terminals::default())
        .manage(relay_setup::Setup::default())
        .manage(workbench::Shell::default())
        .manage(workbench::DraftGuard::default())
        .manage(codex::Prepared::default())
        .manage(Semantic::default())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            }
            let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).read(true).open(dir.join("workspace.lock"))?;
            if lock.try_lock().is_err() {
                let _ = rfd::MessageDialog::new()
                    .set_title("Herness")
                    .set_description("Рабочее пространство уже открыто. Закройте второй экземпляр Herness перед запуском.")
                    .show();
                app.handle().exit(0);
                return Ok(());
            }
            app.manage(lock);
            attachments::clean(&dir);
            app.manage(graph::Graphs::new(dir.join("graphify")));
            app.manage(Store::open(&dir.join("herness.sqlite3")).map_err(std::io::Error::other)?);
            Ok(())
        })
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if w.state::<relay_setup::Setup>().busy() {
                    api.prevent_close();
                    use tauri::Emitter;
                    let _ = w.emit("relay-setup-busy", ());
                    return;
                }
                if w.state::<workbench::DraftGuard>().0.load(Ordering::Acquire) {
                    api.prevent_close();
                    use tauri::Emitter;
                    let _ = w.emit("editor-close", ());
                    return;
                }
                let state = w.state::<Activity>();
                if let Ok(runs) = state.runs.lock() {
                    if !runs.is_empty() || w.state::<workbench::Shell>().running() {
                        api.prevent_close();
                        use tauri::Emitter;
                        let _ = w.emit("busy-close", ());
                    }
                };
            }
        })
        .invoke_handler(tauri::generate_handler![
            load_state,
            save_state,
            workbench::editor_dirty,
            workbench::workbench_files,
            workbench::workbench_run,
            workbench::workbench_stop,
            pty::pty_open,
            pty::pty_read,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_stop,
            changes::change_repos,
            changes::change_list,
            changes::change_file,
            forge::forge,
            refresh_limits,
            open_cli,
            run_log,
            agent_history,
            memory_find,
            project_outcomes,
            project_timeline,
            semantic_status,
            semantic_retry,
            history_list,
            history_read,
            graph_refresh,
            graph_snippet,
            estimate_tokens,
            choose_folder,
            attachments::choose_attachments,
            attachments::paste_attachment,
            attachments::discard_attachment,
            store::generated::generated_read,
            store::generated::phone_preview,
            store::generated::phone_image,
            store::generated::generated_save,
            store::generated::generated_recover,
            store::generated::generated_links,
            inspect,
            launch,
            stop,
            answer_question,
            desktop_notify,
            access_grant,
            portable_save,
            transcript_save,
            servers::server_io,
            servers::server_password,
            portable_open,
            git_info,
            list_skills,
            device_link,
            relay_setup::relay_setup,
            watch_link,
            lan_link,
            install_skill
        ])
        .build(tauri::generate_context!())
        .expect("Не удалось запустить Herness")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { ref api, .. } = event {
                if app.state::<relay_setup::Setup>().busy() {
                    api.prevent_exit();
                    use tauri::Emitter;
                    let _ = app.emit("relay-setup-busy", ());
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<pty::Terminals>().shutdown();
                let _ = link::stop_lan();
            }
        });
}

#[cfg(test)]
mod integration {
    use super::*;
    #[test]
    fn screen_permission_is_local_and_exclusive() {
        let activity = Activity::default();
        let lease = activity.local_permission().unwrap();
        assert!(activity.local_permission().is_err());
        drop(lease);
        assert!(activity.local_permission().is_ok());
        let local = json!({"projects":[{"cwd":"/work","tasks":[{"id":"T","state":"active","access":"project","messages":[{"role":"user"}]}]}]});
        assert!(local_request(&local, "/work", "T"));
        assert!(!local_request(&local, "/other", "T"));
        for key in [
            "team", "remote", "portable", "pending", "access", "state", "messages",
        ] {
            let mut altered = local.clone();
            altered["projects"][0]["tasks"][0][key] = json!({});
            assert!(!local_request(&altered, "/work", "T"));
        }
    }

    #[test]
    fn answer_and_stop_match_only_the_current_launch() {
        let activity = Activity::default();
        let key = ("/work".into(), "T-1".into());
        let (answers, rx) = mpsc::sync_channel(16);
        activity.runs.lock().unwrap().insert(
            key.clone(),
            Running {
                run_id: "second".into(),
                answers,
                cancel: Arc::new(AtomicBool::new(false)),
            },
        );
        for (target, id) in [
            (key.clone(), "first"),
            (("/other".into(), "T-1".into()), "second"),
            (("/work".into(), "T-2".into()), "second"),
        ] {
            assert!(activity
                .for_run(target, id, |_| panic!("mismatched launch"))
                .is_err());
        }
        activity
            .for_run(key, "second", |r| {
                r.answers.try_send(json!({"key":"q1"})).unwrap();
                Ok(())
            })
            .unwrap();
        assert_eq!(rx.recv().unwrap()["key"], "q1");
    }
    #[test]
    #[ignore = "explicit run only: sends two small requests using the signed-in Codex subscription"]
    fn real_codex_roundtrip() {
        let path = std::env::temp_dir().join(format!("herness-roundtrip-{}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        let cwd = path.canonicalize().unwrap().to_string_lossy().to_string();
        let details = codex::inspect().unwrap();
        assert_eq!(details["auth"], "chatgpt");
        assert!(details["models"]
            .as_array()
            .is_some_and(|a| a.iter().any(|m| m == "gpt-6-luna")));
        println!(
            "ChatGPT connected, rate window: {}",
            details["limits"]["windowDurationMins"]
        );
        let send = |thread: Option<String>, mode: &str, prompt: &str| {
            let req = codex::Run {
                ssh_sudo: vec![],
                computer: false,
                memory: true,
                project_skills: vec![],
                images: vec![],
                cwd: cwd.clone(),
                prompt: prompt.into(),
                model: "gpt-6-luna".into(),
                effort: "low".into(),
                access: mode.into(),
                thread,
            };
            codex::run(
                req,
                |e| {
                    if e["kind"] == "status" {
                        println!("{}", e["text"])
                    }
                },
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap()
        };
        let res=send(None,"project",&format!("Write HERN-7381 as the entire contents of this exact absolute file path: {}. Do not create any subdirectory or any other file. No network or delegation. Reply OK.", Path::new(&cwd).join("proof.txt").display()));
        assert_eq!(
            std::fs::read_to_string(path.join("proof.txt"))
                .unwrap()
                .trim(),
            "HERN-7381"
        );
        let id = res["thread"].as_str().unwrap();
        let res2 = send(
            Some(id.into()),
            "read",
            "Reply with just the code I asked you to write on the previous turn. No tools.",
        );
        assert_eq!(res2["thread"], id);
        assert!(res2["text"].as_str().unwrap().contains("HERN-7381"));
        std::fs::remove_file(path.join("proof.txt")).unwrap();
        std::fs::remove_dir(path).unwrap();
    }
}
