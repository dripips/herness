use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

#[path = "agent_history.rs"]
mod agent_history;
#[path = "extract.rs"]
mod extract;
#[path = "generated.rs"]
pub mod generated;
#[path = "memory.rs"]
mod memory;
#[path = "outcomes.rs"]
mod outcomes;
#[path = "run_log.rs"]
mod run_log;
#[path = "semantic.rs"]
mod semantic;
pub use memory::sensitive;
pub use semantic::Semantic;

pub type Result<T> = std::result::Result<T, String>;
pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub struct Store {
    connection: Mutex<Connection>,
    startup_complete: OnceLock<()>,
    pub(crate) terminal_permissions: crate::pty::Permissions,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let mut c = Connection::open(path).map_err(err)?;
        c.execute_batch("PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS roots(path TEXT PRIMARY KEY NOT NULL);
          CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY NOT NULL, root TEXT NOT NULL UNIQUE REFERENCES roots(path), data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS preferences(singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS sessions(thread TEXT PRIMARY KEY NOT NULL, root TEXT NOT NULL REFERENCES roots(path), task TEXT NOT NULL);").map_err(err)?;
        memory::migrate(&mut c)?;
        outcomes::migrate(&mut c)?;
        semantic::init(&c)?;
        run_log::init(&c)?;
        agent_history::init(&c)?;
        generated::init(&c)?;
        Ok(Self {
            connection: Mutex::new(c),
            startup_complete: OnceLock::new(),
            terminal_permissions: crate::pty::Permissions::default(),
        })
    }
    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| "Не удалось открыть хранилище".into())
    }
    pub fn register(&self, cwd: &str) -> Result<()> {
        self.conn()?
            .execute("INSERT OR IGNORE INTO roots VALUES(?1)", [cwd])
            .map_err(err)?;
        Ok(())
    }
    pub fn check(&self, cwd: &str) -> Result<()> {
        if !self
            .conn()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM roots WHERE path=?1)",
                [cwd],
                |r| r.get::<_, bool>(0),
            )
            .map_err(err)?
        {
            return Err("Сначала выберите папку проекта.".into());
        }
        let path = Path::new(cwd);
        if !path.is_absolute() || !path.is_dir() || path.canonicalize().map_err(err)? != path {
            return Err("Папка недоступна или её путь изменился. Откройте проект заново.".into());
        }
        Ok(())
    }
    pub fn attach(&self, thread: &str, cwd: &str, task: &str) -> Result<()> {
        self.conn()?
            .execute(
                "INSERT OR IGNORE INTO sessions VALUES(?1,?2,?3)",
                params![thread, cwd, task],
            )
            .map_err(err)?;
        self.verify(thread, cwd, task)
    }
    pub(crate) fn server_profiles(&self, cwd: &str) -> Result<Vec<Value>> {
        let encoded: String = self.conn()?.query_row(
            "SELECT COALESCE(json_extract(data, '$.servers'), '[]') FROM projects WHERE root=?1",
            [cwd], |r| r.get(0)
        ).map_err(err)?;
        serde_json::from_str(&encoded).map_err(err)
    }
    pub fn managed(&self, thread: &str) -> Result<bool> {
        self.conn()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE thread=?1)",
                [thread],
                |r| r.get(0),
            )
            .map_err(err)
    }
    pub fn verify(&self, thread: &str, cwd: &str, task: &str) -> Result<()> {
        let valid = self
            .conn()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE thread=?1 AND root=?2 AND task=?3)",
                params![thread, cwd, task],
                |r| r.get::<_, bool>(0),
            )
            .map_err(err)?;
        if !valid {
            return Err("Сессия не относится к этой задаче. Откройте чистую сессию.".into());
        }
        Ok(())
    }
    pub fn wants_notification(&self, kind: &str) -> Result<bool> {
        let body = self
            .conn()?
            .query_row(
                "SELECT body FROM preferences WHERE singleton=1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(err)?;
        let prefs: Value = serde_json::from_str(body.as_deref().unwrap_or("{}")).map_err(err)?;
        let settings = &prefs["inboxSettings"];
        Ok(settings["desktop"] == true
            && (settings["questionsOnly"] != true || matches!(kind, "question" | "approval")))
    }
    pub fn load(&self) -> Result<Value> {
        let mut connection = self.conn()?;
        let c = connection.transaction().map_err(err)?;
        let body = c
            .query_row("SELECT body FROM preferences WHERE singleton=1", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(err)?;
        let mut data: Value = serde_json::from_str(body.as_deref().unwrap_or("{}")).map_err(err)?;
        let mut rows = c
            .prepare("SELECT data FROM projects ORDER BY rowid")
            .map_err(err)?;
        let mut projects = rows
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(err)?
            .map(|s| serde_json::from_str::<Value>(&s.map_err(err)?).map_err(err))
            .collect::<Result<Vec<_>>>()?;
        drop(rows);
        // Startup only. Never replay a launch or a preview after process exit.
        if self.startup_complete.get().is_none() {
            for project in &mut projects {
                if run_log::recover(project) {
                    Self::save_project(&c, project, true)?;
                }
            }
        }
        c.commit().map_err(err)?;
        self.startup_complete.get_or_init(|| ());
        self.terminal_permissions
            .update(&data["network"], &projects);
        data["projects"] = Value::Array(projects);
        Ok(data)
    }
    pub fn write(&self, mut data: Value) -> Result<()> {
        let projects = data
            .get_mut("projects")
            .and_then(Value::as_array_mut)
            .map(std::mem::take)
            .ok_or("Недопустимый формат проекта")?;
        let mut conn = self.conn()?;
        let tx = conn.transaction().map_err(err)?;
        for p in &projects {
            Self::save_project(&tx, p, false)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO preferences VALUES (1,?1)",
            [data.to_string()],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        self.terminal_permissions
            .update(&data["network"], &projects);
        Ok(())
    }

    fn save_project(tx: &rusqlite::Transaction<'_>, p: &Value, startup: bool) -> Result<()> {
        let id = p["id"].as_str().ok_or("Не указан код проекта")?;
        let cwd = p["cwd"].as_str().ok_or("Не указан путь")?;
        if !p["tasks"].is_array() || !p["memo"].is_array() {
            return Err("Некорректная запись проекта".into());
        }
        let body = p.to_string();
        let previous: Option<Option<String>> = tx
            .query_row(
                "SELECT CASE WHEN data<>?3 THEN data END FROM projects WHERE id=?1 AND root=?2",
                params![id, cwd, body],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?;
        // Most settings-only saves contain no project changes.
        if matches!(previous, Some(None)) {
            return Ok(());
        }
        let rows = tx
            .execute(
                "INSERT INTO projects VALUES (?1,?2,?3)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE root=excluded.root",
                params![id, cwd, body],
            )
            .map_err(err)?;
        if rows != 1 {
            return Err("Папка проекта была изменена".into());
        }
        let old = previous
            .flatten()
            .map(|s| serde_json::from_str::<Value>(&s))
            .transpose()
            .map_err(err)?;
        memory::sync(tx, cwd, old.as_ref(), p)?;
        outcomes::sync(tx, cwd, old.as_ref(), p)?;
        run_log::sync(tx, cwd, old.as_ref(), p, startup)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_notifications_are_opt_in() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        assert!(!store.wants_notification("question").unwrap());
        store.write(serde_json::json!({"projects":[],"inboxSettings":{"desktop":true,"questionsOnly":true}})).unwrap();
        assert!(store.wants_notification("question").unwrap());
        assert!(store.wants_notification("approval").unwrap());
        assert!(!store.wants_notification("done").unwrap());
    }
    #[test]
    fn only_selected_and_same_task() {
        let store = Store::open(Path::new(":memory:")).unwrap();
        let data = serde_json::json!({"pid":"A","projects":[{"id":"A","cwd":"/sample","memo":[],"tasks":[]}]});
        assert!(store.write(data.clone()).is_err());
        store.register("/sample").unwrap();
        store.write(data.clone()).unwrap();
        assert_eq!(store.load().unwrap(), data);
        store.attach("aa", "/sample", "A-1").unwrap();
        assert!(store.verify("aa", "/other", "A-1").is_err());
        assert!(store.verify("aa", "/sample", "A-2").is_err());
        assert!(store.attach("aa", "/sample", "A-2").is_err());
    }
}
