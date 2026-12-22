//! Local, per-launch history. Keep it independent of project snapshots, memory
//! and prompts. Only structured actions from activity.rs enter this log.
use super::{err, sensitive, Result, Store};
use crate::activity::{agent_path, inspection, relative, valid_id, MAX_FILES};
use regex::Regex;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, ToSql};
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock};

pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_runs(
            id INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE,
            root TEXT NOT NULL REFERENCES roots(path), task TEXT NOT NULL,
            model TEXT NOT NULL, access TEXT NOT NULL, role TEXT NOT NULL,
            started INTEGER NOT NULL, ended INTEGER, state TEXT NOT NULL, tokens INTEGER,
            actions INTEGER, paths INTEGER, errors INTEGER);
         CREATE INDEX IF NOT EXISTS agent_runs_root ON agent_runs(root,id);
         CREATE INDEX IF NOT EXISTS agent_runs_task ON agent_runs(root,task,id);
         CREATE INDEX IF NOT EXISTS agent_unfinished ON agent_runs(state) WHERE state='active';
         CREATE TABLE IF NOT EXISTS agent_actions(
            id INTEGER PRIMARY KEY, launch INTEGER NOT NULL REFERENCES agent_runs(id),
            kind TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL,
            state TEXT NOT NULL, label TEXT, detail TEXT NOT NULL, operation TEXT, files TEXT, inspection TEXT,
            UNIQUE(launch,kind,item));
         CREATE INDEX IF NOT EXISTS agent_actions_order ON agent_actions(launch,id);
         CREATE VIEW IF NOT EXISTS agent_counts AS
            SELECT r.id AS launch,
             (SELECT count(*) FROM agent_actions WHERE launch=r.id) AS actions,
             (SELECT count(DISTINCT f.value) FROM agent_actions a, json_each(a.files) f
                WHERE a.launch=r.id AND a.files IS NOT NULL) AS paths,
             (SELECT count(*) FROM agent_actions WHERE launch=r.id AND state='error') AS errors
            FROM agent_runs r;
         UPDATE agent_runs SET state='paused',
            (actions,paths,errors)=(SELECT actions,paths,errors FROM agent_counts WHERE launch=agent_runs.id)
            WHERE state='active';",
    )
    .map_err(err)?;
    for (table, column, decl) in [
        ("agent_runs", "effort", "TEXT"),
        ("agent_actions", "inspection", "TEXT"),
        (
            "agent_runs",
            "allow_inspection",
            "INTEGER NOT NULL DEFAULT 0",
        ),
    ] {
        if !conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
                params![table, column],
                |row| row.get::<_, bool>(0),
            )
            .map_err(err)?
        {
            conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))
                .map_err(err)?;
        }
    }
    Ok(())
}

// Keep fixed labels only, even if a future activity starts carrying free text.
fn label(text: &str) -> Option<&str> {
    static LABEL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            "^(?:git (?:status|diff|log|show)|cargo (?:build|check|clippy|fmt)",
            "|(?:Команда с )?(?:(?:cargo|go|dotnet|flutter|playwright) test",
            "|(?:npm|pnpm|yarn) (?:run )?test|node --test|pytest|jest|vitest)",
            "|Команда в терминале|Сборка проекта|Проверка кода|Установка зависимостей",
            "|Просмотр файлов|Чтение файла|Поиск по файлам|Изменение файлов|Просмотр изображения|Создание изображения",
            "|Открытие страницы|Поиск на странице|Поиск в интернете",
            "|Открытие страницы в браузере|Снимок основного экрана|Двойной щелчок|Щелчок мышью",
            "|Перемещение указателя|Прокрутка|Ввод текста|Нажатие клавиши",
            "|Поиск в памяти проекта|Вызов инструмента|Запуск агента|Ожидание агента",
            "|Сообщение агенту|Возобновление работы агента|Остановка агента|Список агентов",
            "|Работа с агентом|Агент начал работу|Агент получил сообщение|Агент остановлен",
            "|Агент завершил работу)$"
        ))
        .expect("constant action labels")
    });
    (text.len() <= 96 && LABEL.is_match(text)).then_some(text)
}

// Do not save the rendered list of paths in detail. It is a shortened preview
// of files, which we validate and store separately.
fn detail(kind: &str, value: &str, files: &[String]) -> String {
    static METRIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:Код выхода(?: команды)? -?[0-9]{1,20}|[0-9]{1,20}(?: мс|,[0-9] с)|[0-9]{1,3}%|Выполняется)$")
            .expect("constant action metrics")
    });
    if value.len() > 2048 || sensitive(value) {
        return String::new();
    }
    if kind == "tool"
        && matches!(
            value,
            "Ожидание подтверждения"
                | "Шаг выполнен"
                | "Доступ отозван"
                | "Проверь разрешение на запись экрана в macOS"
                | "Проверь универсальный доступ в macOS"
                | "Шаг не выполнен"
        )
    {
        return value.to_owned();
    }
    if kind == "agent" {
        let head = value
            .rsplit_once(" · ")
            .filter(|(_, s)| METRIC.is_match(s))
            .map_or(value, |(head, _)| head);
        if agent_path(head).is_some()
            || head
                .strip_prefix("Агентов · ")
                .is_some_and(|n| n.parse::<u32>().is_ok())
        {
            return value.to_owned();
        }
    }
    // A filename can itself look like an exit code or duration.
    let preview = files[..files.len().min(6)].join(", ");
    value
        .strip_prefix(&preview)
        .unwrap_or(value)
        .split(" · ")
        .filter(|s| METRIC.is_match(s))
        .take(2)
        .collect::<Vec<_>>()
        .join(" · ")
}

fn file_names(cwd: &str, paths: &[Value]) -> Vec<String> {
    let mut files = Vec::new();
    for name in paths
        .iter()
        .take(MAX_FILES)
        .filter_map(Value::as_str)
        .map(Path::new)
        .filter(|p| p.is_relative())
        .filter_map(|p| relative(p, Path::new(cwd)))
    {
        if !files.contains(&name) {
            files.push(name);
        }
    }
    files
}

// The UI refreshes during a live run. Only count paths for unfinished launches
// on this page. Closed runs have immutable totals computed by agent_finish.
const SUMMARY: &str =
    "SELECT r.id,r.run,r.task,r.model,r.role,r.access,r.started,r.ended,r.state,r.tokens,
      coalesce(r.actions,c.actions),coalesce(r.paths,c.paths),coalesce(r.errors,c.errors),r.effort
    FROM agent_runs r JOIN agent_counts c ON c.launch=r.id";

fn summary(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "runId":row.get::<_,String>(1)?, "task":row.get::<_,String>(2)?,
        "model":row.get::<_,String>(3)?, "role":row.get::<_,String>(4)?,
        "access":row.get::<_,String>(5)?, "started":row.get::<_,i64>(6)?,
        "ended":row.get::<_,Option<i64>>(7)?, "state":row.get::<_,String>(8)?,
        "tokens":row.get::<_,Option<i64>>(9)?, "count":row.get::<_,i64>(10)?,
        "files":row.get::<_,i64>(11)?, "errors":row.get::<_,i64>(12)?, "effort":row.get::<_,Option<String>>(13)?
    }))
}

impl Store {
    pub fn agent_start(
        &self,
        cwd: &str,
        task: &str,
        run: &str,
        selection: (&str, &str),
        access: &str,
        role: &str,
    ) -> Result<()> {
        let (model, effort) = selection;
        if !valid_id(effort)
            || effort.len() > 32
            || !valid_id(task)
            || !valid_id(run)
            || !valid_id(model)
            || !matches!(access, "read" | "project" | "full")
            || !matches!(role, "work" | "analysis" | "review" | "verify")
        {
            return Err("Проверь параметры запуска агента.".into());
        }
        // A duplicate run ID must never reopen or reassign a prior launch.
        self.conn()?
            .execute(
                // Decide once per launch, without re-reading project JSON on every
                // activity. Old or unmatched tasks keep their basic labels only.
                "INSERT INTO agent_runs(root,task,run,model,access,role,started,state,effort,allow_inspection)
             VALUES(?1,?2,?3,?4,?5,?6,CAST(unixepoch('subsec')*1000 AS INTEGER),'active',?7,
              EXISTS(SELECT 1 FROM projects p,json_each(p.data,'$.tasks') t
                WHERE p.root=?1 AND json_extract(t.value,'$.id')=?2
                AND coalesce(json_extract(t.value,'$.private'),0)=0
                AND json_extract(t.value,'$.portable') IS NULL
                AND json_extract(t.value,'$.remote') IS NULL))",
                params![cwd, task, run, model, access, role, effort],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn agent_event(&self, cwd: &str, task: &str, run: &str, event: &Value) -> Result<()> {
        if event["kind"] != "activity" {
            return Ok(());
        }
        let Some(kind @ ("command" | "files" | "search" | "agent" | "tool")) =
            event["type"].as_str()
        else {
            return Ok(());
        };
        let Some(state @ ("running" | "done" | "error")) = event["state"].as_str() else {
            return Ok(());
        };
        let Some(item) = event["id"].as_str().filter(|s| valid_id(s)) else {
            return Ok(());
        };
        let text = event["text"].as_str().and_then(label);
        let operation = event["operation"]
            .as_str()
            .filter(|s| matches!(*s, "read" | "write" | "search"));
        // An explicitly empty list supersedes a prior search path. A progress
        // update without file metadata must instead retain the previous list.
        let files = operation
            .and(event["files"].as_array())
            .map(|paths| file_names(cwd, paths));
        let detail = detail(
            kind,
            event["detail"].as_str().unwrap_or_default(),
            files.as_deref().unwrap_or_default(),
        );
        let paths = files
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(err)?;
        let local = inspection(kind, &event["inspection"]).map(|v| v.to_string());
        // Keep both the initial timestamp and insertion order. Progress can
        // lack the command metadata. A late update cannot undo completion.
        let conn = self.conn()?;
        let mut insert = conn.prepare_cached(
            "INSERT INTO agent_actions(launch,kind,item,at,state,label,detail,operation,files,inspection)
             SELECT id,?4,?5,CAST(unixepoch('subsec')*1000 AS INTEGER),?6,?7,?8,?9,?10,CASE WHEN allow_inspection=1 THEN ?11 END
             FROM agent_runs WHERE root=?1 AND task=?2 AND run=?3 AND state='active'
             ON CONFLICT(launch,kind,item) DO UPDATE SET
               state=excluded.state, label=coalesce(excluded.label,label), detail=excluded.detail,
               operation=coalesce(excluded.operation,operation), files=coalesce(excluded.files,files),
               inspection=coalesce(excluded.inspection,inspection)
             WHERE agent_actions.state='running'",
        ).map_err(err)?;
        insert
            .execute(params![
                cwd, task, run, kind, item, state, text, detail, operation, paths, local
            ])
            .map_err(err)?;
        Ok(())
    }

    pub fn agent_finish(
        &self,
        cwd: &str,
        task: &str,
        run: &str,
        state: &str,
        tokens: Option<u64>,
    ) -> Result<()> {
        if !matches!(state, "done" | "paused" | "error") {
            return Err("Неизвестный результат запуска.".into());
        }
        let tokens = tokens.and_then(|n| i64::try_from(n).ok());
        self.conn()?.execute(
            "UPDATE agent_runs SET state=?4,ended=CAST(unixepoch('subsec')*1000 AS INTEGER),tokens=?5,
                (actions,paths,errors)=(SELECT actions,paths,errors FROM agent_counts WHERE launch=agent_runs.id)
             WHERE root=?1 AND task=?2 AND run=?3 AND state='active'",
            params![cwd, task, run, state, tokens],
        ).map_err(err)?;
        Ok(())
    }

    pub fn agent_history(
        &self,
        cwd: &str,
        task: Option<&str>,
        run: Option<&str>,
        offset: usize,
    ) -> Result<Value> {
        let conn = self.conn()?;
        if let Some(run) = run {
            let task = task.ok_or("Выбери задачу для просмотра запуска.")?;
            let (id, info): (i64, Value) = conn
                .query_row(
                    &format!("{SUMMARY} WHERE r.root=?1 AND r.task=?2 AND r.run=?3"),
                    params![cwd, task, run],
                    |row| Ok((row.get(0)?, summary(row)?)),
                )
                .optional()
                .map_err(err)?
                .ok_or("Запуск не найден в этой задаче.")?;
            let mut stmt = conn.prepare_cached(
                "SELECT kind,state,coalesce(label,'Вызов инструмента'),detail,operation,files,at,inspection
                 FROM agent_actions WHERE launch=?1 ORDER BY id LIMIT 200 OFFSET ?2"
            ).map_err(err)?;
            let mut rows = stmt.query(params![id, offset]).map_err(err)?;
            let mut items = Vec::new();
            while let Some(row) = rows.next().map_err(err)? {
                let mut state: String = row.get(1).map_err(err)?;
                if state == "running" && info["state"] != "active" {
                    state = "paused".into();
                }
                let paths: Option<String> = row.get(5).map_err(err)?;
                let files: Vec<String> =
                    serde_json::from_str(paths.as_deref().unwrap_or("[]")).map_err(err)?;
                let kind: String = row.get(0).map_err(err)?;
                let mut event = json!({
                    "type":kind, "state":state,
                    "text":row.get::<_,String>(2).map_err(err)?, "detail":row.get::<_,String>(3).map_err(err)?,
                    "operation":row.get::<_,Option<String>>(4).map_err(err)?, "files":files,
                    "at":row.get::<_,i64>(6).map_err(err)?
                });
                if let Some(raw) = row.get::<_, Option<String>>(7).map_err(err)? {
                    if let Some(data) = serde_json::from_str::<Value>(&raw)
                        .ok()
                        .and_then(|v| inspection(&kind, &v))
                    {
                        event["inspection"] = data;
                    }
                }
                items.push(event);
            }
            let mut page = json!({"run":info,"total":info["count"]});
            page["items"] = Value::Array(items);
            return Ok(page);
        }
        // Separate query shapes let both indexes satisfy ORDER BY, even for
        // sparse task history within a project with many launches.
        let (filter, mut args): (&str, Vec<&dyn ToSql>) = match &task {
            Some(task) => ("root=?1 AND task=?2", vec![&cwd, task]),
            None => ("root=?1", vec![&cwd]),
        };
        let total: i64 = conn
            .query_row(
                &format!("SELECT count(*) FROM agent_runs WHERE {filter}"),
                params_from_iter(&args),
                |r| r.get(0),
            )
            .map_err(err)?;
        let mut stmt = conn
            .prepare_cached(&format!(
                "{SUMMARY} WHERE {filter} ORDER BY r.id DESC LIMIT 80 OFFSET ?"
            ))
            .map_err(err)?;
        args.push(&offset);
        let items = stmt
            .query_map(params_from_iter(args), summary)
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        Ok(json!({"items":items,"total":total}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Store {
        let db = Store::open(Path::new(":memory:")).unwrap();
        db.register("/a").unwrap();
        db.register("/b").unwrap();
        db.write(json!({"projects":[{"id":"a","cwd":"/a","memo":[],"tasks":[
            {"id":"X-1","messages":[]},{"id":"X-2","messages":[],"private":true},
            {"id":"X-3","messages":[],"portable":{}},{"id":"X-4","messages":[],"remote":{}}
        ]}]}))
        .unwrap();
        db.agent_start(
            "/a",
            "X-1",
            "worker",
            ("gpt-6-luna", "medium"),
            "project",
            "work",
        )
        .unwrap();
        db
    }

    fn action(kind: &str, id: &str, state: &str) -> Value {
        json!({"kind":"activity","type":kind,"id":id,"state":state})
    }

    fn worker(db: &Store) -> Value {
        db.agent_history("/a", Some("X-1"), Some("worker"), 0)
            .unwrap()
    }

    #[test]
    fn launch_identity_cannot_be_reassigned_or_reopened() {
        let db = database();
        for (root, task) in [("/b", "X-1"), ("/a", "X-2"), ("/a", "X-1")] {
            assert!(db
                .agent_start(root, task, "worker", ("test", "medium"), "read", "review")
                .is_err());
        }
        db.agent_start(
            "/b",
            "X-1",
            "reviewer",
            ("test", "medium"),
            "read",
            "review",
        )
        .unwrap();
        assert!(db.agent_history("/a", None, Some("worker"), 0).is_err());
        for (root, task) in [("/b", "X-1"), ("/a", "X-2")] {
            assert!(db
                .agent_history(root, Some(task), Some("worker"), 0)
                .is_err());
            db.agent_event(root, task, "worker", &action("tool", "x", "done"))
                .unwrap();
            db.agent_finish(root, task, "worker", "error", Some(123))
                .unwrap();
        }
        assert_eq!(worker(&db)["run"]["state"], "active");
        assert_eq!(worker(&db)["run"]["effort"], "medium");
        db.agent_finish("/a", "X-1", "worker", "done", Some(1200))
            .unwrap();
        db.agent_finish("/a", "X-1", "worker", "error", Some(1))
            .unwrap();
        db.agent_event("/a", "X-1", "worker", &action("tool", "x", "done"))
            .unwrap();
        let run = &worker(&db)["run"];
        assert_eq!(run["count"], 0);
        assert_eq!(run["state"], "done");
        assert_eq!(run["tokens"], 1200);
        assert!(run["started"].as_i64().unwrap() > 1_600_000_000_000);
        assert!(run["ended"].as_i64().unwrap() >= run["started"].as_i64().unwrap());
        assert_eq!(
            db.agent_history("/a", None, None, 0).unwrap()["items"],
            json!([run])
        );
        assert_eq!(
            db.agent_history("/b", None, None, 0).unwrap()["items"][0]["runId"],
            "reviewer"
        );
    }

    #[test]
    fn upserts_keep_order_metadata_and_distinct_file_counts() {
        let db = database();
        let emit = |event| db.agent_event("/a", "X-1", "worker", &event).unwrap();
        let mut read = action("tool", "id", "running");
        read["text"] = json!("Чтение файла");
        read["operation"] = json!("read");
        read["files"] = json!(["src/main.rs"]);
        emit(read.clone());
        let at = worker(&db)["items"][0]["at"].clone();
        let mut write = action("files", "id", "running");
        write["text"] = json!("Изменение файлов");
        write["operation"] = json!("write");
        write["files"] = json!(["old.rs"]);
        emit(write.clone());
        write["files"] = json!(["src/main.rs", "src/два, три.rs", "src/main.rs"]);
        write["state"] = json!("done");
        emit(write);
        let mut progress = action("tool", "id", "running");
        progress["detail"] = json!("66%");
        emit(progress.clone());
        assert_eq!(worker(&db)["items"][0]["detail"], "66%");
        emit(action("tool", "id", "error"));
        emit(progress);
        let mut search = action("command", "other", "done");
        search["text"] = json!("Поиск по файлам");
        search["operation"] = json!("search");
        search["detail"] = json!("src/main.rs · Код выхода 0 · 1,4 с");
        search["files"] = json!(["src/main.rs"]);
        emit(search);
        let view = worker(&db);
        let rows = &view["items"];
        assert_eq!(view["total"], 3);
        assert_eq!(view["run"]["files"], 2);
        assert_eq!(view["run"]["errors"], 1);
        assert_eq!(rows[0]["at"], at);
        assert_eq!(rows[0]["text"], "Чтение файла");
        assert_eq!(rows[0]["state"], "error");
        assert_eq!(rows[0]["operation"], "read");
        assert_eq!(rows[0]["files"], read["files"]);
        assert_eq!(rows[1]["operation"], "write");
        assert_eq!(rows[1]["files"], json!(["src/main.rs", "src/два, три.rs"]));
        assert_eq!(rows[2]["operation"], "search");
        assert_eq!(rows[2]["detail"], "Код выхода 0 · 1,4 с");
        db.agent_finish("/a", "X-1", "worker", "done", Some(45))
            .unwrap();
        let closed = worker(&db);
        for field in ["count", "files", "errors"] {
            assert_eq!(closed["run"][field], view["run"][field]);
        }
    }

    #[test]
    fn a_filtered_completion_cannot_misreport_a_prior_search_as_a_read() {
        let db = database();
        let mut e = action("command", "a", "running");
        e["operation"] = json!("search");
        e["files"] = json!(["src"]);
        db.agent_event("/a", "X-1", "worker", &e).unwrap();
        e["operation"] = json!("read");
        e["files"] = json!([]);
        e["state"] = json!("done");
        db.agent_event("/a", "X-1", "worker", &e).unwrap();
        let view = worker(&db);
        assert_eq!(view["items"][0]["operation"], "read");
        assert_eq!(view["items"][0]["files"], json!([]));
        assert_eq!(view["run"]["files"], 0);
        assert_eq!(
            detail(
                "command",
                "Код выхода 17 · Код выхода 0 · 3 мс",
                &["Код выхода 17".into()]
            ),
            "Код выхода 0 · 3 мс"
        );
    }

    #[test]
    fn persists_only_bounded_action_metadata() {
        let db = database();
        assert!(db
            .agent_start(
                "/a",
                "X-2",
                "r",
                ("sk-hiddenvalue", "medium"),
                "read",
                "analysis"
            )
            .is_err());
        let mut e = json!({"kind":"activity","state":"done","text":"echo hidden",
            "detail":"https://hidden.invalid","prompt":"hidden","arguments":"hidden",
            "steps":[{"step":"hidden"}],"output":"hidden","delta":"hidden","screenshot":"hidden",
            "operation":"read","files":["src/file.rs","../hidden","/a/hidden",
                "C:\\hidden",".env","config/token.txt","sk-hiddenvalue","https://hidden",
                "src/main.rs", "x".repeat(281)]});
        for kind in ["comment", "plan", "reasoning", "delta", "command"] {
            e["type"] = json!(kind);
            e["id"] = json!(kind);
            db.agent_event("/a", "X-1", "worker", &e).unwrap();
        }
        let rows = worker(&db);
        assert_eq!(rows["total"], 1);
        assert_eq!(
            rows["items"][0]["files"],
            json!(["src/file.rs", "src/main.rs"])
        );
        assert!(!rows.to_string().contains("hidden"));
        let raw: String = db
            .conn()
            .unwrap()
            .query_row(
                "SELECT item || coalesce(label,'') || detail || files FROM agent_actions",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!raw.contains("hidden"));
        let mut step = action("tool", "computer-1", "error");
        step["text"] = json!("Ввод текста");
        step["detail"] = json!("Доступ отозван");
        step["arguments"] = json!({"text":"hidden"});
        db.agent_event("/a", "X-1", "worker", &step).unwrap();
        let saved = &worker(&db)["items"][1];
        assert_eq!(saved["text"], "Ввод текста");
        assert_eq!(saved["detail"], "Доступ отозван");
        assert!(!saved.to_string().contains("hidden"));
    }

    #[test]
    fn local_inspection_survives_progress_and_does_not_enter_project_state() {
        let db = database();
        let emit = |event: &Value| db.agent_event("/a", "X-1", "worker", event).unwrap();
        let mut e = action("command", "c", "running");
        e["inspection"] = json!({"command":"cargo test --lib","output":"ignored"});
        emit(&e);
        emit(&action("command", "c", "done"));
        let mut web = action("search", "w", "done");
        web["inspection"] = json!({"queries":["cargo test","password=ignored"],"snippet":"ignored",
            "urls":["https://doc.example.org/cargo?q=ignored","file:///ignored"]});
        emit(&web);
        let mut secret = action("command", "p", "done");
        secret["inspection"] = json!({"command":"npm test --token ignored","arguments":"ignored"});
        emit(&secret);
        let mut file = action("files", "d", "done");
        file["inspection"] = json!({"command":"git status --ignored"});
        emit(&file);
        db.agent_finish("/a", "X-1", "worker", "done", None)
            .unwrap();
        let events = worker(&db);
        assert_eq!(
            events["items"][0]["inspection"],
            json!({"command":"cargo test --lib"})
        );
        assert_eq!(
            events["items"][1]["inspection"],
            json!({"urls":["https://doc.example.org/cargo"],
            "queries":["cargo test"],"masked":true})
        );
        assert_eq!(events["items"][2]["inspection"], json!({"masked":true}));
        assert!(events["items"][3].get("inspection").is_none());
        let raw: String = db
            .conn()
            .unwrap()
            .query_row(
                "SELECT group_concat(inspection) FROM agent_actions",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!raw.contains("ignored"));
        assert!(!db.load().unwrap().to_string().contains("cargo"));
    }

    #[test]
    fn private_and_transferred_launches_keep_only_basic_metadata() {
        let db = database();
        for task in ["X-2", "X-3", "X-4", "missing"] {
            db.agent_start("/a", task, task, ("gpt-6-luna", "low"), "read", "work")
                .unwrap();
            let e = json!({"kind":"activity","type":"command","id":"c","state":"done",
                "text":"git status","inspection":{"command":"git status --short"}});
            db.agent_event("/a", task, task, &e).unwrap();
            let row = db.agent_history("/a", Some(task), Some(task), 0).unwrap();
            assert_eq!(row["items"][0]["text"], "git status");
            assert!(row["items"][0].get("inspection").is_none());
        }
    }

    #[test]
    fn legacy_actions_gain_a_nullable_inspection_column_without_losing_history() {
        let db = database();
        db.agent_event("/a", "X-1", "worker", &action("command", "c", "done"))
            .unwrap();
        db.agent_finish("/a", "X-1", "worker", "done", None)
            .unwrap();
        {
            let conn = db.conn().unwrap();
            conn.execute_batch("ALTER TABLE agent_actions DROP COLUMN inspection")
                .unwrap();
            init(&conn).unwrap();
            init(&conn).unwrap();
        }
        let row = worker(&db);
        assert_eq!(row["total"], 1);
        assert!(row["items"][0].get("inspection").is_none());
    }

    #[test]
    fn pages_both_levels_and_opens_runs_older_than_page_one() {
        let db = database();
        for i in 0..201 {
            let mut item = action("agent", &format!("child-{i}"), "done");
            item["text"] = json!("Агент завершил работу");
            item["detail"] = json!(format!("/root/agent_{i}"));
            db.agent_event("/a", "X-1", "worker", &item).unwrap();
        }
        db.agent_finish("/a", "X-1", "worker", "done", None)
            .unwrap();
        for i in 0..80 {
            let id = format!("run-{i}");
            db.agent_start("/a", "X-2", &id, ("test", "medium"), "read", "verify")
                .unwrap();
            db.agent_finish("/a", "X-2", &id, "error", None).unwrap();
        }
        let all = db.agent_history("/a", None, None, 0).unwrap();
        assert_eq!(all["total"], 81);
        assert_eq!(all["items"].as_array().unwrap().len(), 80);
        assert_eq!(all["items"][0]["runId"], "run-79");
        assert_eq!(
            db.agent_history("/a", Some("X-1"), None, 0).unwrap()["total"],
            1
        );
        let first = worker(&db);
        assert_eq!(first["total"], 201);
        assert_eq!(first["items"].as_array().unwrap().len(), 200);
        assert_eq!(first["items"][0]["detail"], "/root/agent_0");
        let last = db
            .agent_history("/a", Some("X-1"), Some("worker"), 200)
            .unwrap();
        assert_eq!(last["items"].as_array().unwrap().len(), 1);
        assert_eq!(last["items"][0]["detail"], "/root/agent_200");
        assert_eq!(
            db.agent_history("/a", None, None, 80).unwrap()["items"],
            json!([last["run"]])
        );
    }

    #[test]
    fn restart_pauses_interrupted_runs_and_keeps_actions() {
        let path = std::env::temp_dir().join(format!(
            "herness-agent-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let db = Store::open(&path).unwrap();
            db.register("/a").unwrap();
            db.agent_start(
                "/a",
                "X-1",
                "worker",
                ("test", "medium"),
                "read",
                "analysis",
            )
            .unwrap();
            db.agent_event("/a", "X-1", "worker", &action("agent", "1", "running"))
                .unwrap();
            db.agent_event("/a", "X-1", "worker", &action("agent", "2", "done"))
                .unwrap();
            assert_eq!(worker(&db)["items"][0]["state"], "running");
        }
        let restored = worker(&Store::open(&path).unwrap());
        assert_eq!(restored["run"]["state"], "paused");
        assert!(restored["run"]["ended"].is_null());
        assert_eq!(restored["items"][0]["state"], "paused");
        assert_eq!(restored["items"][1]["state"], "done");
        assert_eq!(restored, worker(&Store::open(&path).unwrap()));
        std::fs::remove_file(path).unwrap();
    }
}
