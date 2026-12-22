//! Generated images are independent of transient upload attachments. Only small,
//! project- and task-scoped references belong to the chat snapshot.
use super::{err, Result, Store};
use crate::attachments;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::{Manager, State};

const UNAVAILABLE: &str = "Не удалось открыть изображение. Проверь историю Codex.";
pub(crate) const MAX_ENCODED: usize = 14 * 1024 * 1024;

pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS generated_images(
        root TEXT NOT NULL REFERENCES roots(path), task TEXT NOT NULL,
        id TEXT NOT NULL, preview BLOB NOT NULL, png BLOB NOT NULL,
        PRIMARY KEY(root,task,id));",
    )
    .map_err(err)
}

// Never copy prompts, failures with server diagnostics, or arbitrary tool data.
pub(crate) fn source(item: &Value) -> Option<Value> {
    if item["type"] != "imageGeneration" || !crate::activity::visible_message(item) {
        return None;
    }
    let id = item["id"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 256)?;
    let mut entry = json!({"id":id});
    if !item["failure"].is_null()
        || matches!(
            item["status"].as_str(),
            Some("failed" | "declined" | "interrupted" | "cancelled" | "canceled" | "error")
        )
    {
        entry["failed"] = json!(true);
    } else {
        for k in ["result", "savedPath", "fileId", "generationId"] {
            if let Some(s) = item[k]
                .as_str()
                .filter(|s| s.len() <= if k == "result" { MAX_ENCODED } else { 4096 })
            {
                entry[k] = json!(s)
            }
        }
    }
    Some(entry)
}

fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))
}

fn name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}

fn bytes(item: &Value, thread: &str, home: Option<&Path>) -> Option<Vec<u8>> {
    if item["failed"] == true {
        return None;
    }
    if let Some(s) = item["result"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_ENCODED)
    {
        let s = s.split_once(";base64,").map_or(s, |(_, data)| data);
        if let Ok(data) = STANDARD.decode(s) {
            if image::guess_format(&data).is_ok() {
                return Some(data);
            }
        }
    }
    // A supplied path is a hint only. Reconstruct the filename inside the canonical
    // storage directory of this thread. read_file rejects symlinks and oversized files.
    if !name(thread) {
        return None;
    }
    let base = home?
        .canonicalize()
        .ok()?
        .join("generated_images")
        .join(thread);
    if base.canonicalize().ok()? != base {
        return None;
    }
    let mut candidates = Vec::new();
    if let Some(path) = item["savedPath"].as_str().map(Path::new) {
        // Normalize Windows verbatim prefixes without following a supplied path.
        let parent = path.parent()?.to_str()?;
        let root = base.to_str()?;
        let unprefix = |s: &str| s.strip_prefix(r"\\?\").unwrap_or(s).to_owned();
        if unprefix(parent) == unprefix(root) {
            if let Some(file) = path.file_name() {
                candidates.push(base.join(file))
            }
        }
    }
    for k in ["id", "generationId", "fileId"] {
        if let Some(id) = item[k].as_str().filter(|v| name(v)) {
            for ext in ["png", "jpg", "webp"] {
                candidates.push(base.join(format!("{id}.{ext}")))
            }
        }
    }
    candidates
        .into_iter()
        .filter(|path| {
            path.parent() == Some(base.as_path())
                && path.file_stem().and_then(|v| v.to_str()).is_some_and(name)
                && matches!(
                    path.extension().and_then(|v| v.to_str()),
                    Some("png" | "jpg" | "jpeg" | "webp")
                )
        })
        .find_map(|path| attachments::read_file(&path).ok())
}

fn store_image(db: &Store, cwd: &str, task: &str, thread: &str, item: &Value) -> Result<Value> {
    let data = bytes(item, thread, codex_home().as_deref()).ok_or(UNAVAILABLE)?;
    let (png, preview, width, height) = attachments::generated_png(&data)?;
    use std::fmt::Write;
    let mut id = String::with_capacity(64);
    for byte in Sha256::digest(&png) {
        let _ = write!(id, "{byte:02x}");
    }
    db.conn()?.execute("INSERT OR IGNORE INTO generated_images(root,task,id,preview,png) VALUES(?1,?2,?3,?4,?5)",
        params![cwd,task,id,preview,png]).map_err(err)?;
    Ok(json!({"id":id,"width":width,"height":height}))
}

// Some desktop clients receive only a Markdown reference, even for an
// already saved image. Do not fetch URLs or infer IDs from other filenames.
fn links(text: &str, thread: &str) -> Vec<Value> {
    if !name(thread) || !text.contains("generated_images") {
        return vec![];
    }
    static LINK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\[[^\]\r\n]{0,256}\]\(<?([^<>)\r\n]+?\.(?:png|jpe?g|webp))>?\)")
            .unwrap()
    });
    let mut items = vec![];
    for cap in LINK.captures_iter(text).take(32) {
        let path = Path::new(&cap[1]);
        if cap[1].len() > 4096
            || !path.is_absolute()
            || !path
                .parent()
                .is_some_and(|p| p.ends_with(Path::new("generated_images").join(thread)))
            || !path.file_stem().and_then(|s| s.to_str()).is_some_and(name)
        {
            continue;
        }
        let item = json!({"savedPath":&cap[1]});
        if !items.contains(&item) {
            items.push(item)
        }
        if items.len() == 8 {
            break;
        }
    }
    items
}

pub(crate) fn publish(db: &Store, cwd: &str, task: &str, result: &mut Value) {
    let raw = result
        .as_object_mut()
        .and_then(|obj| obj.remove("_generated"));
    let thread = result["thread"].as_str().unwrap_or_default();
    let raw = match raw {
        Some(Value::Array(raw)) if !raw.is_empty() => raw,
        _ => {
            let found = links(result["text"].as_str().unwrap_or_default(), thread);
            if found.is_empty() || db.verify(thread, cwd, task).is_err() {
                return;
            }
            found
        }
    };
    let mut images = vec![];
    let mut missed = 0;
    for item in raw.iter().take(8) {
        match store_image(db, cwd, task, thread, item) {
            Ok(entry) => {
                if !images.contains(&entry) {
                    images.push(entry)
                }
            }
            Err(_) => missed += 1,
        }
    }
    if result["text"] == "" {
        result["text"] = json!(if images.is_empty() {
            "Изображение недоступно."
        } else {
            "Изображение готово."
        });
    }
    result["generated"] = Value::Array(images);
    if missed > 0 {
        result["imageWarning"] = json!(if raw.iter().any(|i| i["failed"] == true) {
            "Codex сообщил о сбое генерации изображения."
        } else {
            "Не все изображения удалось загрузить. Поищи их в истории этой задачи."
        })
    }
}

fn read(db: &Store, cwd: &str, task: &str, id: &str, full: bool) -> Result<Vec<u8>> {
    let sql = if full {
        "SELECT png FROM generated_images WHERE root=?1 AND task=?2 AND id=?3"
    } else {
        "SELECT preview FROM generated_images WHERE root=?1 AND task=?2 AND id=?3"
    };
    db.conn()?
        .query_row(sql, params![cwd, task, id], |row| row.get(0))
        .map_err(|_| UNAVAILABLE.to_owned())
}
#[tauri::command]
pub async fn generated_read(
    db: State<'_, Store>,
    cwd: String,
    task: String,
    id: String,
    full: bool,
) -> Result<String> {
    let data = read(&db, &cwd, &task, &id, full)?;
    Ok(format!("data:image/png;base64,{}", STANDARD.encode(data)))
}

// Only an image staged by this process can produce a phone thumbnail. Keep
// the original transient and store just a scoped reference in the chat.
fn save_thumbnail(db: &Store, cwd: &str, task: &str, preview: &[u8]) -> Result<String> {
    let id: String = Sha256::new()
        .chain_update(b"herness:attachment-preview:")
        .chain_update(preview)
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    db.conn()?.execute(
        "INSERT OR IGNORE INTO generated_images(root,task,id,preview,png) VALUES(?1,?2,?3,?4,X'')",
        params![cwd, task, id, preview],
    ).map_err(err)?;
    Ok(id)
}

#[tauri::command]
pub async fn phone_preview(
    app: tauri::AppHandle,
    cwd: String,
    task: String,
    id: String,
) -> Result<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        db.check(&cwd)?;
        if task.is_empty() || task.len() > 256 {
            return Err(UNAVAILABLE.into());
        }
        let dir = app.path().app_data_dir().map_err(err)?;
        let preview = attachments::staged_thumbnail(&dir, &id)?;
        save_thumbnail(&db, &cwd, &task, &preview)
    })
    .await
    .map_err(err)?
}

// Incremental SQLite reads keep each IPC response small even for a 32 MiB PNG.
fn chunk(
    db: &Store,
    cwd: &str,
    task: &str,
    id: &str,
    preview: bool,
    offset: usize,
) -> Result<Value> {
    let (data, total) = {
        let conn = db.conn()?;
        let row: i64 = conn
            .query_row(
                "SELECT rowid FROM generated_images WHERE root=?1 AND task=?2 AND id=?3",
                params![cwd, task, id],
                |r| r.get(0),
            )
            .map_err(|_| UNAVAILABLE.to_owned())?;
        let column = if preview { "preview" } else { "png" };
        let blob = conn
            .blob_open(rusqlite::MAIN_DB, "generated_images", column, row, true)
            .map_err(err)?;
        let total = blob.len();
        let max_mib = if preview { 4 } else { 32 };
        if offset >= total || total > max_mib * 1024 * 1024 {
            return Err(UNAVAILABLE.into());
        }
        let mut bytes = vec![0; (total - offset).min(45 * 1024)];
        blob.read_at_exact(&mut bytes, offset).map_err(err)?;
        (bytes, total)
    };
    Ok(
        json!({"mime":"image/png","next":offset+data.len(),"total":total,"data":STANDARD.encode(data)}),
    )
}

#[tauri::command]
pub async fn phone_image(
    db: State<'_, Store>,
    cwd: String,
    task: String,
    id: String,
    preview: bool,
    offset: usize,
) -> Result<Value> {
    chunk(&db, &cwd, &task, &id, preview, offset)
}

#[tauri::command]
pub async fn generated_save(
    db: State<'_, Store>,
    cwd: String,
    task: String,
    id: String,
) -> Result<bool> {
    let data = read(&db, &cwd, &task, &id, true)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("Сохранить изображение")
        .add_filter("PNG", &["png"])
        .set_file_name("Herness.png")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    file.write(&data).await.map_err(err)?;
    Ok(true)
}

fn local_task(db: &Store, cwd: &str, task: &str, thread: &str) -> Result<Value> {
    db.verify(thread, cwd, task)?;
    let body: String = db
        .conn()?
        .query_row("SELECT data FROM projects WHERE root=?1", [cwd], |r| {
            r.get(0)
        })
        .map_err(err)?;
    let mut p: Value = serde_json::from_str(&body).map_err(err)?;
    let record = p["tasks"]
        .as_array_mut()
        .and_then(|ts| {
            ts.iter_mut().find(|t| {
                t["id"] == task
                    && t["thread"] == thread
                    && t["remote"].is_null()
                    && t["portable"].is_null()
            })
        })
        .ok_or(UNAVAILABLE)?;
    Ok(record.take())
}

// Only rehydrate the requested assistant turns from the persisted local task.
// The WebView never picks a path to open. No account or running CLI is needed.
#[tauri::command]
pub async fn generated_links(
    app: tauri::AppHandle,
    cwd: String,
    task: String,
    thread: String,
    run_ids: Vec<String>,
) -> Result<Vec<Value>> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        let record = local_task(&db, &cwd, &task, &thread)?;
        let mut recovered = vec![];
        for message in record["messages"].as_array().into_iter().flatten().rev() {
            if message["role"] != "assistant"
                || message["generated"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
            {
                continue;
            }
            let Some(run) = message["runId"]
                .as_str()
                .filter(|id| !id.is_empty() && run_ids.iter().take(16).any(|s| s == id))
            else {
                continue;
            };
            let mut result = json!({"text":message["text"],"thread":thread});
            publish(&db, &cwd, &task, &mut result);
            if result["generated"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            {
                recovered.push(json!({"generated":result["generated"],"runId":run}));
                if recovered.len() >= 16 {
                    break;
                }
            }
        }
        Ok(recovered)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn generated_recover(
    app: tauri::AppHandle,
    cwd: String,
    task: String,
    thread: String,
) -> Result<Vec<Value>> {
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Store>();
        let record = local_task(&db, &cwd, &task, &thread)?;
        let mut recovered = vec![];
        let history = crate::codex::past_images(&thread)?;
        for (text, items) in history {
            let mut result = json!({"_generated":items,"text":text,"thread":thread});
            publish(&db, &cwd, &task, &mut result);
            if result["generated"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
            {
                let mut matches = record["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|m| !text.is_empty() && m["role"] == "assistant" && m["text"] == text);
                let first = matches.next().and_then(|m| m["runId"].as_str());
                let run = if matches.next().is_none() {
                    first
                } else {
                    None
                };
                recovered.push(json!({"generated":result["generated"],"runId":run}));
            }
        }
        Ok(recovered)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Cursor};

    #[test]
    fn png_is_persistent_scoped_and_not_in_chat() {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(32, 16)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let data = STANDARD.encode(png.into_inner());
        let src = json!({"id":"art1","type":"imageGeneration","result":format!("data:image/png;base64,{data}")});
        let item = source(&src).unwrap();
        let mut result = json!({"text":"Ответ","thread":"last","_generated":[item,item]});
        let file = std::env::temp_dir().join(format!(
            "herness-test-png-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let db = Store::open(&file).unwrap();
            db.register("/a").unwrap();
            publish(&db, "/a", "chat", &mut result);
        }
        let db = Store::open(&file).unwrap();
        assert_eq!(result["generated"].as_array().unwrap().len(), 1);
        assert_eq!(result["text"], "Ответ");
        assert!(!result.to_string().contains(&data));
        let id = result["generated"][0]["id"].as_str().unwrap();
        assert_eq!(id.len(), 64);
        assert!(read(&db, "/b", "chat", id, true).is_err());
        assert!(read(&db, "/a", "other", id, false).is_err());
        let full = read(&db, "/a", "chat", id, true).unwrap();
        assert_eq!(image::load_from_memory(&full).unwrap().width(), 32);
        let image = chunk(&db, "/a", "chat", id, false, 0).unwrap();
        assert_eq!(image["data"], STANDARD.encode(&full));
        assert_eq!(image["next"], full.len());
        assert_eq!(image["total"], full.len());
        let preview = vec![47; 45 * 1024 + 3];
        let thumb = save_thumbnail(&db, "/a", "chat", &preview).unwrap();
        assert_eq!(thumb, save_thumbnail(&db, "/a", "chat", &preview).unwrap());
        assert!(chunk(&db, "/a", "chat", &thumb, false, 0).is_err());
        assert!(chunk(&db, "/b", "chat", &thumb, true, 0).is_err());
        assert!(chunk(&db, "/a", "other", &thumb, true, 0).is_err());
        assert!(chunk(&db, "/a", "chat", &thumb, true, usize::MAX).is_err());
        let head = chunk(&db, "/a", "chat", &thumb, true, 0).unwrap();
        assert_eq!(head["total"], preview.len());
        assert_eq!(head["next"], 45 * 1024);
        let tail = chunk(&db, "/a", "chat", &thumb, true, 45 * 1024).unwrap();
        assert_eq!(tail["data"], STANDARD.encode([47; 3]));
        assert_eq!(tail["next"], preview.len());
        drop(db);
        fs::remove_file(file).unwrap();
    }
    #[test]
    fn markdown_images_use_only_generated_files_from_the_same_thread() {
        let home = std::env::temp_dir().join(format!("herness-markdown-{}", std::process::id()));
        let folder = home.join("generated_images").join("local");
        fs::create_dir_all(&folder).unwrap();
        let image = folder.canonicalize().unwrap().join("ig_cat.png");
        fs::write(&image, b"png").unwrap();
        let path = image.display();
        let text = format!("Котёнок. [Описание](https://example.test/) [Открыть в полном размере]({path})\n![Фото](<{path}>)");
        let items = links(&text, "local");
        assert_eq!(items.len(), 1);
        assert_eq!(
            bytes(&items[0], "local", Some(&home)),
            Some(b"png".to_vec())
        );
        assert!(links(&text, "unrelated").is_empty());
        assert!(links(&text, "../local").is_empty());
        assert!(links(&format!("Не ссылка {path}"), "local").is_empty());
        for path in [
            "https://example.test/generated_images/local/img.png",
            "generated_images/local/img.png",
            "/tmp/generated_images/local/../img.png",
            "/tmp/generated_images/local/img.svg",
        ] {
            assert!(links(&format!("![Фото]({path})"), "local").is_empty());
        }
        let other = home
            .join("other")
            .join("generated_images")
            .join("local")
            .join("ig_cat.png");
        let other = links(&format!("[Внешняя]({})", other.display()), "local");
        assert_eq!(other.len(), 1);
        assert!(bytes(&other[0], "local", Some(&home)).is_none());
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn refuses_hidden_images_and_paths_outside_the_generation_folder() {
        let src = json!({"id":"a","type":"imageGeneration","status":"completed","result":"AA==","moderation":{"display":{"mode":"hide"}}});
        assert!(source(&src).is_none());
        let home = std::env::temp_dir().join(format!("herness-images-{}", std::process::id()));
        let folder = home.join("generated_images").join("local");
        fs::create_dir_all(&folder).unwrap();
        let saved = folder.canonicalize().unwrap().join("ig_123.png");
        fs::write(&saved, b"fake").unwrap();
        let src = json!({"savedPath":saved});
        assert_eq!(bytes(&src, "local", Some(&home)), Some(b"fake".to_vec()));
        assert!(bytes(&src, "other", Some(&home)).is_none());
        assert!(bytes(&src, "../local", Some(&home)).is_none());
        assert!(bytes(
            &json!({"savedPath":home.join("file.png")}),
            "local",
            Some(&home)
        )
        .is_none());
        #[cfg(unix)]
        {
            let symlink = folder.join("link.png");
            std::os::unix::fs::symlink(&saved, &symlink).unwrap();
            assert!(bytes(&json!({"savedPath":symlink}), "local", Some(&home)).is_none());
            fs::remove_file(symlink).unwrap();
        }
        fs::remove_file(saved).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::remove_dir(home.join("generated_images")).unwrap();
        fs::remove_dir(home).unwrap();
    }
}
