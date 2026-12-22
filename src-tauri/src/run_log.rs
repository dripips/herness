//! Append-only facts from committed snapshots. Never copy a prompt, a task
//! title, a command, a path from a tool call, or a reply into the log.
use super::{err, sensitive, Result, Store};
use rusqlite::{params, Connection, Transaction};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS run_events(
           id INTEGER PRIMARY KEY,
           root TEXT NOT NULL REFERENCES roots(path),
           task TEXT NOT NULL, request_id TEXT,
           at INTEGER NOT NULL, event TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS run_events_task ON run_events(root,task,id DESC);",
    )
    .map_err(err)
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn key(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
            && !sensitive(s)
    })
}

pub(super) fn recover(project: &mut Value) -> bool {
    let Some(tasks) = project["tasks"].as_array_mut() else {
        return false;
    };
    let mut dirty = false;
    for task in tasks {
        // A later turn can still be queued even when the previous one is
        // already done and another task currently owns the project slot.
        if let Some(messages) = task.get_mut("followups").and_then(Value::as_array_mut) {
            for message in messages {
                if message.is_object() && message["paused"] != true {
                    message["paused"] = json!(true);
                    dirty = true;
                }
            }
        }
        match task["state"].as_str() {
            Some("queued") => {
                // Keep the queued text, order and review flag. The preview
                // itself only ever existed in the previous process.
                task["state"] = json!("paused");
                dirty = true;
            }
            Some("active" | "waiting") => {
                task["state"] = json!("paused");
                task["error"] = json!("Предыдущий запуск прерван. Проверь состояние проекта.");
                dirty = true;
            }
            _ => {}
        }
        if task["team"]["state"] == "active" {
            task["team"]["state"] = json!("paused");
            if let Some(steps) = task["team"]["steps"].as_array_mut() {
                for step in steps {
                    if step["state"] == "active" {
                        step["state"] = json!("paused");
                    }
                }
            }
            dirty = true;
        }
    }
    dirty
}

fn step_role(step: &Value) -> Option<&str> {
    step["kind"]
        .as_str()
        .filter(|v| matches!(*v, "work" | "analysis" | "verify" | "review"))
}

pub(super) fn sync(
    tx: &Transaction<'_>,
    root: &str,
    old: Option<&Value>,
    new: &Value,
    startup: bool,
) -> Result<()> {
    let prior: HashMap<_, _> = old
        .into_iter()
        .flat_map(|p| list(&p["tasks"]))
        .filter_map(|t| Some((t["id"].as_str()?, t)))
        .collect();
    let mut insert = tx
        .prepare_cached(
            "INSERT INTO run_events(root,task,request_id,at,event)
         VALUES(?1,?2,?3,CAST(unixepoch('subsec')*1000 AS INTEGER),?4)",
        )
        .map_err(err)?;
    for task in list(&new["tasks"]) {
        let Some(id) = key(&task["id"]) else { continue };
        let before = prior.get(id).copied().unwrap_or(&Value::Null);
        let seq = task["pending"]["seq"].as_u64();
        let old_seq = before["pending"]["seq"].as_u64();
        let launch = if seq.is_some() || old_seq.is_some() && task["launchId"] == before["launchId"]
        {
            None
        } else {
            key(&task["launchId"])
        };
        // A later local follow-up can retain the original remote receipt.
        let request = key(&task["remote"]["request"]).filter(|_| {
            before["remote"]["closed"] != true
                || before["remote"]["request"] != task["remote"]["request"]
        });
        let steps = list(&task["team"]["steps"]);
        let old_steps = list(&before["team"]["steps"]);
        let mut push = |mut event: Value, run: Option<&str>| -> Result<()> {
            if let Some(launch) = launch {
                event["launchId"] = json!(launch)
            }
            if let Some(run) = run {
                event["runId"] = json!(run);
                if let Some((i, step)) = steps.iter().enumerate().find(|(_, s)| s["runId"] == run) {
                    event["step"] = json!(i + 1);
                    if let Some(role) = step_role(step) {
                        event["role"] = json!(role)
                    }
                }
            }
            if request.is_some() {
                event["remote"] = json!(true)
            }
            if startup && old_seq.is_none() {
                event["interrupted"] = json!(true)
            }
            insert
                .execute(params![root, id, request, event.to_string()])
                .map_err(err)?;
            Ok(())
        };

        // Observations and replies are appended. Re-saving a snapshot,
        // renaming the task or marking an answer stale adds no events.
        let previous_tests = list(&before["observations"]).len();
        for observation in list(&task["observations"]).iter().skip(previous_tests) {
            let test = &observation["test"];
            if observation["kind"] != "tests" {
                continue;
            }
            let (Some(run), Some(exit), Some(direct)) = (
                key(&observation["runId"]),
                test["exit"].as_i64(),
                test["direct"].as_bool(),
            ) else {
                continue;
            };
            push(
                json!({"kind":"test","exit":exit,"direct":direct}),
                Some(run),
            )?;
        }
        let previous_messages = list(&before["messages"]).len();
        for (i, message) in list(&task["messages"])
            .iter()
            .enumerate()
            .skip(previous_messages)
        {
            if message["role"] != "assistant" {
                continue;
            }
            let Some(run) = key(&message["runId"]) else {
                continue;
            };
            let role = if message["review"] == true {
                "review"
            } else {
                "assistant"
            };
            push(json!({"kind":"answer","role":role,"index":i}), Some(run))?;
        }
        for (i, step) in steps.iter().enumerate() {
            let Some(role) = step_role(step) else {
                continue;
            };
            let Some(state @ ("active" | "done" | "paused" | "error")) = step["state"].as_str()
            else {
                continue;
            };
            if old_steps
                .get(i)
                .is_some_and(|s| s["state"] == state && s["runId"] == step["runId"])
            {
                continue;
            }
            push(
                json!({"kind":"step","step":i+1,"role":role,"state":state}),
                key(&step["runId"]),
            )?;
        }
        let Some(state @ ("queued" | "active" | "waiting" | "done" | "paused" | "error")) =
            task["state"].as_str()
        else {
            continue;
        };
        if before["state"] == state
            && (old_seq == seq || seq.is_none())
            && before["launchId"] == task["launchId"]
        {
            continue;
        }
        // Imported history and a newly created draft do not imply a launch.
        if before.is_null()
            && launch.is_none()
            && seq.is_none()
            && matches!(state, "done" | "paused")
        {
            continue;
        }
        let mut event = json!({"kind":"state","state":state});
        if let Some(seq) = seq.or(old_seq) {
            event["seq"] = json!(seq)
        }
        push(event, None)?;
    }
    Ok(())
}

impl Store {
    pub fn run_log(&self, cwd: &str, task: &str) -> Result<Value> {
        let conn = self.conn()?;
        let total: i64 = conn
            .query_row(
                "SELECT count(*) FROM run_events WHERE root=?1 AND task=?2",
                params![cwd, task],
                |r| r.get(0),
            )
            .map_err(err)?;
        let mut stmt=conn.prepare(
            "SELECT at,event FROM run_events WHERE root=?1 AND task=?2 ORDER BY id DESC LIMIT 200"
        ).map_err(err)?;
        let mut items = Vec::new();
        let mut rows = stmt.query(params![cwd, task]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let mut item: Value =
                serde_json::from_str(&row.get::<_, String>(1).map_err(err)?).map_err(err)?;
            item["at"] = json!(row.get::<_, i64>(0).map_err(err)?);
            items.push(item);
        }
        Ok(json!({"items":items,"total":total}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn database() -> Store {
        let db = Store::open(Path::new(":memory:")).unwrap();
        db.register("/a").unwrap();
        db.register("/b").unwrap();
        db.load().unwrap();
        db
    }

    fn snapshot(task: Value) -> Value {
        json!({"projects":[{"id":"a","cwd":"/a","memo":[],"tasks":[task]}]})
    }

    #[test]
    fn logs_queue_wait_and_both_agents_without_copying_content() {
        let db = database();
        let mut t = json!({"id":"X-1","title":"private-title","state":"queued","launchId":"previous",
                         "pending":{"seq":14,"text":"private-draft"}});
        db.write(snapshot(t.clone())).unwrap();
        t.as_object_mut().unwrap().remove("pending");
        t["launchId"] = json!("new-launch");
        t["messages"] = json!([{"role":"user","text":"private-request"}]);
        for state in ["active", "waiting", "active"] {
            t["state"] = json!(state);
            db.write(snapshot(t.clone())).unwrap();
        }
        t["observations"] = json!([
            {"kind":"tests","runId":"worker","test":{"runner":"private-command","exit":0,"direct":true}},
            {"kind":"tests","runId":"reviewer","test":{"runner":"private-command","exit":1,"direct":false}},
            {"kind":"files","runId":"worker","files":["private-source.rs"]},
            {"kind":"tests","text":"private-output"}
        ]);
        t["messages"].as_array_mut().unwrap().extend([
            json!({"role":"assistant","runId":"worker","text":"private-answer"}),
            json!({"role":"assistant","runId":"reviewer","review":true,"text":"private-review"}),
        ]);
        t["state"] = json!("done");
        db.write(snapshot(t.clone())).unwrap();
        db.write(snapshot(t.clone())).unwrap();
        t["title"] = json!("renamed");
        db.write(snapshot(t)).unwrap();
        let log = db.run_log("/a", "X-1").unwrap();
        assert_eq!(log["total"], 9);
        let rows = list(&log["items"]);
        assert_eq!(rows[0]["state"], "done");
        assert_eq!(rows[1]["kind"], "answer");
        assert_eq!(rows[1]["index"], 2);
        assert_eq!(rows[1]["runId"], "reviewer");
        assert_eq!(rows[1]["role"], "review");
        assert_eq!(rows[2]["role"], "assistant");
        assert_eq!(rows[3]["exit"], 1);
        assert_eq!(rows[3]["direct"], false);
        assert_eq!(rows[4]["exit"], 0);
        assert_eq!(rows[4]["direct"], true);
        assert_eq!(rows[4]["runId"], "worker");
        assert_eq!(rows[6]["state"], "waiting");
        assert_eq!(rows[7]["seq"], 14);
        assert_eq!(rows[8]["state"], "queued");
        assert_eq!(rows[8]["seq"], 14);
        assert!(rows[8]["launchId"].is_null());
        assert!(rows[..8].iter().all(|e| e["launchId"] == "new-launch"));
        assert!(rows
            .iter()
            .all(|e| e["at"].as_i64().unwrap() > 1_600_000_000_000));
        assert!(!log.to_string().contains("private-"));
    }

    #[test]
    fn recovery_is_durable_and_keeps_unsubmitted_work_for_manual_review() {
        let path = std::env::temp_dir().join(format!(
            "herness-startup-{}-{}.sqlite",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let followup = json!({"seq":7,"text":"private-followup","mode":"auto","access":"read",
            "files":[{"kind":"text","name":"private-file.txt"}],"reviewed":true});
        let mut data = snapshot(json!({"id":"X-1","launchId":"run-A","state":"waiting",
            "followups":[followup],
            "team":{"state":"active","steps":[
             {"kind":"analysis","state":"done","runId":"first"},
             {"kind":"work","state":"active","runId":"second","goal":"private-goal"},
             {"kind":"verify","state":"pending"}]}}));
        let pending = json!({"mode":"team","seq":8,"text":"private-request","reviewed":true});
        data["projects"][0]["tasks"].as_array_mut().unwrap().extend([
            json!({"id":"X-2","state":"queued","pending":pending}),
            json!({"id":"X-3","state":"active","launchId":"run-C","remote":{"request":"remote-3"}}),
            json!({"id":"X-4","state":"done","thread":"thread-D",
                "followups":[{"seq":9,"text":"private-next","mode":"eco","access":"project"}]})
        ]);
        {
            let db = Store::open(&path).unwrap();
            db.register("/a").unwrap();
            db.load().unwrap();
            db.write(data.clone()).unwrap();
            // Refreshing state inside the same process does not pause a real job.
            assert_eq!(db.load().unwrap(), data);
        }
        let restored;
        {
            let db = Store::open(&path).unwrap();
            restored = db.load().unwrap();
            let tasks = list(&restored["projects"][0]["tasks"]);
            assert!(tasks[..3].iter().all(|t| t["state"] == "paused"));
            let mut paused = followup;
            paused["paused"] = json!(true);
            assert_eq!(tasks[0]["followups"][0], paused);
            assert_eq!(tasks[3]["state"], "done");
            assert_eq!(tasks[3]["thread"], "thread-D");
            assert_eq!(tasks[3]["followups"][0]["paused"], true);
            assert_eq!(tasks[3]["followups"][0]["text"], "private-next");
            assert_eq!(tasks[1]["pending"], pending);
            assert!(tasks[1]["error"].is_null());
            assert!(tasks[2]["error"].as_str().unwrap().contains("прерван"));
            assert_eq!(tasks[2]["remote"]["request"], "remote-3");
            let team = &tasks[0]["team"];
            assert_eq!(team["state"], "paused");
            assert_eq!(team["steps"][0]["state"], "done");
            assert_eq!(team["steps"][1]["state"], "paused");
            assert_eq!(team["steps"][2]["state"], "pending");
            let log = db.run_log("/a", "X-1").unwrap();
            assert_eq!(log["items"][0]["interrupted"], true);
            assert_eq!(log["items"][1]["step"], 2);
            assert_eq!(log["items"][1]["runId"], "second");
            assert!(!log.to_string().contains("private-"));
        }
        {
            let db = Store::open(&path).unwrap();
            assert_eq!(db.load().unwrap(), restored);
            let log = db.run_log("/a", "X-2").unwrap();
            assert_eq!(log["total"], 2);
            assert_eq!(log["items"][0]["seq"], 8);
            assert_eq!(log["items"][0]["state"], "paused");
            assert!(!log.to_string().contains("private-request"));
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn history_scopes_a_shared_task_id_and_hides_remote_identifiers() {
        let db = database();
        let remote = json!({"request":"remote-1","peer":"device-1","name":"private-device"});
        let mut t = json!({"id":"X-1","state":"active","launchId":"linked","remote":remote});
        db.write(snapshot(t.clone())).unwrap();
        t["state"] = json!("done");
        t["remote"]["closed"] = json!(true);
        db.write(snapshot(t.clone())).unwrap();
        t["state"] = json!("active");
        t["launchId"] = json!("local");
        db.write(snapshot(t)).unwrap();
        db.write(json!({"projects":[{"id":"b","cwd":"/b","memo":[],"tasks":[{"id":"X-1","state":"active","launchId":"other"}]}]})).unwrap();
        let log = db.run_log("/a", "X-1").unwrap();
        assert_eq!(log["total"], 3);
        assert!(log["items"][0]["remote"].is_null());
        assert_eq!(log["items"][1]["remote"], true);
        assert_eq!(log["items"][2]["remote"], true);
        assert!(!log.to_string().contains("remote-1"));
        assert!(!log.to_string().contains("other"));
        let count: i64 = db
            .conn()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM run_events WHERE request_id='remote-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2);
        assert_eq!(db.run_log("/b", "X-1").unwrap()["total"], 1);
        assert_eq!(db.run_log("/a", "X-2").unwrap()["total"], 0);
    }

    #[test]
    fn failed_event_insert_rolls_back_project_and_retry_logs_once() {
        let db = database();
        let original = snapshot(json!({"id":"X-1","state":"active","launchId":"launch"}));
        db.write(original.clone()).unwrap();
        db.conn()
            .unwrap()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_event BEFORE INSERT ON run_events
            BEGIN SELECT RAISE(ABORT, 'test write failure'); END;",
            )
            .unwrap();
        let updated = snapshot(
            json!({"id":"X-1","state":"error","error":"private-error","launchId":"launch"}),
        );
        assert!(db.write(updated.clone()).is_err());
        assert_eq!(db.load().unwrap(), original);
        assert_eq!(db.run_log("/a", "X-1").unwrap()["total"], 1);
        db.conn()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_event")
            .unwrap();
        db.write(updated).unwrap();
        let log = db.run_log("/a", "X-1").unwrap();
        assert_eq!(log["total"], 2);
        assert_eq!(log["items"][0]["state"], "error");
        assert!(!log.to_string().contains("private-error"));
    }
}
