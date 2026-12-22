//! Derived cards, one per visible final answer or review. The underlying chat
//! and its filtered memory_documents are authoritative. Never index a generated
//! card as a separate message or let it outlive its source.
use super::{
    err, extract,
    memory::{abridge, legacy_date, message_kind},
    sensitive, Result, Store,
};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub(super) fn migrate(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction().map_err(err)?;
    tx.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS outcome_cards(
            doc INTEGER PRIMARY KEY REFERENCES memory_documents(id) ON DELETE CASCADE,
            root TEXT NOT NULL, created INTEGER NOT NULL,
            flags INTEGER NOT NULL, terms TEXT NOT NULL, card TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS outcome_order ON outcome_cards(root,created DESC,doc DESC);
        CREATE TABLE IF NOT EXISTS outcomes_ready(root TEXT PRIMARY KEY REFERENCES roots(path));
        CREATE TRIGGER IF NOT EXISTS outcomes_changed AFTER UPDATE OF data ON projects
        BEGIN DELETE FROM outcomes_ready WHERE root=old.root; END;
        CREATE TRIGGER IF NOT EXISTS outcomes_reindexed AFTER DELETE ON memory_documents
        WHEN old.kind IN ('assistant','review')
        BEGIN DELETE FROM outcomes_ready WHERE root=old.root; END;
    ",
    )
    .map_err(err)?;
    // Older versions update projects too. Any such changes invalidate the
    // per-root marker. Process one project at a time inside the migration.
    {
        let mut stmt = tx
            .prepare(
                "SELECT root,data FROM projects WHERE root NOT IN
            (SELECT root FROM outcomes_ready)",
            )
            .map_err(err)?;
        let mut rows = stmt.query([]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let cwd: String = row.get(0).map_err(err)?;
            let raw: String = row.get(1).map_err(err)?;
            sync(&tx, &cwd, None, &serde_json::from_str(&raw).map_err(err)?)?;
        }
    }
    tx.commit().map_err(err)
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn normalized(s: &str) -> String {
    s.to_lowercase().replace('ё', "е").replace('\\', "/")
}
const DECISIONS: i64 = 1;
const FILES: i64 = 2;
const TESTS: i64 = 4;
const FAILED: i64 = 8;

fn safe_path(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 280
        && !file.contains(['\n', '\r', '\0', ':'])
        && file
            .split(['/', '\\'])
            .all(|p| !matches!(p, "" | "." | ".."))
        && !sensitive(file)
        && ![".env", "secret", "credential", ".pem", ".key", "id_rsa"]
            .iter()
            .any(|term| file.to_ascii_lowercase().contains(term))
}

fn test_event(event: &Value) -> Option<Value> {
    let t = &event["test"];
    let (runner, exit, direct) = if t.is_object() {
        (
            t["runner"].as_str()?,
            t["exit"].as_i64()?,
            t["direct"].as_bool()?,
        )
    } else {
        // Old observations had a redacted label and exit code only. There
        // is no way to establish that the test was the only command.
        let (r, code) = text(&event["text"])
            .strip_prefix("Команда с ")?
            .rsplit_once(" · код выхода ")?;
        (r, code.parse().ok()?, false)
    };
    if runner.is_empty()
        || runner.len() > 48
        || !runner
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || " .-_".contains(c))
        || sensitive(runner)
        || !text(&event["text"]).contains(runner)
    {
        return None;
    }
    Some(json!({"runner":runner,"exit":exit,"direct":direct}))
}

#[derive(PartialEq)]
struct Source<'a> {
    message: &'a Value,
    question: Option<(usize, &'a Value)>,
    events: Vec<(usize, &'a Value)>,
}

fn sources(task: &Value) -> HashMap<usize, Source<'_>> {
    let mut replies = HashMap::new();
    if task["private"] == true || !task["portable"].is_null() {
        return replies;
    }
    let mut question = None;
    for (index, m) in list(&task["messages"]).iter().enumerate() {
        match message_kind(m) {
            Some("user") => question = Some((index, m)),
            Some("assistant" | "review") => {
                replies.insert(
                    index,
                    Source {
                        message: m,
                        question,
                        events: vec![],
                    },
                );
            }
            _ => {}
        }
    }
    for (slot, event) in list(&task["observations"]).iter().enumerate() {
        let Some(at) = event["at"].as_u64() else {
            continue;
        };
        if let Some(reply) = replies.get_mut(&(at as usize)) {
            // Both are null for legacy chats. A failed/retried review can
            // share the next message index but never the same run ID.
            if event["runId"] == reply.message["runId"] {
                reply.events.push((slot, event))
            }
        }
    }
    replies
}

pub(super) fn sync(
    tx: &Transaction<'_>,
    root: &str,
    old: Option<&Value>,
    new: &Value,
) -> Result<()> {
    if old.is_none() {
        tx.execute("DELETE FROM outcome_cards WHERE root=?1", [root])
            .map_err(err)?;
    }
    let prior: HashMap<_, _> = old
        .into_iter()
        .flat_map(|p| list(&p["tasks"]))
        .map(|t| (text(&t["id"]), t))
        .collect();
    let mut find = tx
        .prepare_cached(
            "SELECT id FROM memory_documents WHERE root=?1 AND task=?2 AND kind=?3 AND slot=?4",
        )
        .map_err(err)?;
    let mut save = tx
        .prepare_cached(
            "INSERT INTO outcome_cards(doc,root,created,flags,terms,card)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(doc) DO UPDATE SET created=excluded.created,
        flags=excluded.flags,terms=excluded.terms,card=excluded.card",
        )
        .map_err(err)?;
    for task in list(&new["tasks"]).iter().rev() {
        let id = text(&task["id"]);
        if id.is_empty() || task["private"] == true || !task["portable"].is_null() {
            continue;
        }
        let before = prior.get(id).copied();
        let same_meta = before.is_some_and(|p| {
            super::memory::indexed_title(p) == super::memory::indexed_title(task)
                && ["private", "portable", "title", "outdated", "importId"]
                    .iter()
                    .all(|k| p[*k] == task[*k])
        });
        if same_meta
            && before.is_some_and(|p| {
                p["messages"] == task["messages"] && p["observations"] == task["observations"]
            })
        {
            continue;
        }
        let previous = before
            .filter(|_| same_meta)
            .map(sources)
            .unwrap_or_default();
        let mut doc_id = |kind: &str, i: usize| -> Result<Option<i64>> {
            find.query_row(params![root, id, kind, i], |r| r.get(0))
                .optional()
                .map_err(err)
        };
        for (index, src) in sources(task) {
            if previous.get(&index) == Some(&src) {
                continue;
            }
            let m = src.message;
            let Some(kind) = message_kind(m) else {
                continue;
            };
            let Some(doc) = doc_id(kind, index)? else {
                continue;
            };
            let mut card = extract::extract(text(&m["text"]));
            let question = match src.question {
                Some((i, q)) if doc_id("user", i)?.is_some() => abridge(text(&q["text"]), 260),
                _ => String::new(),
            };
            let mut files = vec![];
            let mut seen = HashSet::new();
            let mut tests = vec![];
            for (slot, event) in src.events {
                if doc_id("observation", slot)?.is_none() {
                    continue;
                }
                let body = text(&event["text"]);
                match text(&event["kind"]) {
                    "files" => {
                        let paths: Vec<_> = if event["files"].is_array() {
                            list(&event["files"])
                                .iter()
                                .filter_map(Value::as_str)
                                .collect()
                        } else {
                            body.strip_prefix("Изменены файлы · ")
                                .into_iter()
                                .flat_map(|s| s.split(", "))
                                .collect()
                        };
                        for file in paths {
                            if safe_path(file) && body.contains(file) && seen.insert(file) {
                                files.push(file)
                            }
                        }
                    }
                    "tests" => {
                        if let Some(test) = test_event(event) {
                            tests.push(test)
                        }
                    }
                    _ => {}
                }
            }
            let mut flags = 0;
            if !list(&card["decisions"]).is_empty() {
                flags |= DECISIONS
            }
            if !files.is_empty() {
                flags |= FILES
            }
            if !tests.is_empty() || !list(&card["reported"]).is_empty() {
                flags |= TESTS
            }
            if tests.iter().any(|t| t["exit"] != 0 && t["direct"] == true) {
                flags |= FAILED
            }
            let mut created = m["at"].as_i64().unwrap_or_default();
            if created <= 0 {
                if let Some(iso) = legacy_date(text(&m["time"])) {
                    created = tx
                        .query_row("SELECT coalesce(unixepoch(?1,'utc')*1000,0)", [iso], |r| {
                            r.get(0)
                        })
                        .map_err(err)?;
                }
            }
            card["task"] = json!(id);
            card["kind"] = json!(kind);
            card["index"] = json!(index);
            card["title"] = json!(super::memory::indexed_title(task));
            card["time"] = json!(text(&m["time"]));
            card["question"] = json!(question);
            card["files"] = json!(files);
            card["tests"] = json!(tests);
            card["imported"] = json!(task["importId"].is_string() && m["runId"].is_null());
            for field in ["model", "runId"] {
                if let Some(value) = m[field].as_str().filter(|s| {
                    s.len() <= 96
                        && !sensitive(s)
                        && s.chars()
                            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
                }) {
                    card[field] = json!(value);
                }
            }
            let mut words = String::new();
            for key in [
                "task",
                "title",
                "question",
                "summary",
                "decisions",
                "reasons",
                "reported",
                "files",
                "tests",
                "model",
            ] {
                append_strings(&card[key], &mut words)
            }
            save.execute(params![
                doc,
                root,
                created,
                flags,
                normalized(&words),
                card.to_string()
            ])
            .map_err(err)?;
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO outcomes_ready(root) VALUES(?1)",
        [root],
    )
    .map_err(err)?;
    Ok(())
}

fn append_strings(v: &Value, out: &mut String) {
    match v {
        Value::String(s) => {
            out.push_str(s);
            out.push('\n')
        }
        Value::Array(a) => {
            for item in a {
                append_strings(item, out)
            }
        }
        Value::Object(o) => {
            for item in o.values() {
                append_strings(item, out)
            }
        }
        _ => {}
    }
}

impl Store {
    pub fn outcomes(
        &self,
        root: &str,
        query: &str,
        filter: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        let flag = match filter {
            "all" => 0,
            "decisions" => DECISIONS,
            "files" => FILES,
            "tests" => TESTS,
            "failed" => FAILED,
            _ => return Err("Неизвестный фильтр итогов.".into()),
        };
        if query.len() > 2500 || offset > i64::MAX as usize {
            return Err("Проверь параметры поиска итогов.".into());
        }
        let limit = limit.clamp(1, 60);
        let q = normalized(query);
        let terms: Vec<_> = q.split_whitespace().take(16).collect();
        // Bound parameters support literal task IDs, file paths and fragments
        // without exposing query language operators or wildcard syntax.
        let mut clauses = "root=?1 AND (flags & ?2)=?2".to_owned();
        let mut args = vec![rusqlite::types::Value::Text(root.to_owned()), flag.into()];
        // The task menu supplies a complete identifier. Don't mix that
        // conversation with later reports that merely mention its number.
        if q.trim().split_once('-').is_some_and(|(project, n)| {
            !project.is_empty()
                && project.chars().all(|c| c.is_ascii_alphanumeric())
                && !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit())
        }) {
            clauses.push_str(" AND doc IN (SELECT id FROM memory_documents WHERE root=?1 AND task=? COLLATE NOCASE)");
            args.push(rusqlite::types::Value::Text(q.trim().to_owned()));
        } else {
            for term in terms {
                clauses.push_str(" AND instr(terms,?)>0");
                args.push(rusqlite::types::Value::Text(term.to_owned()));
            }
        }
        let conn = self.conn()?;
        let count: usize = conn
            .query_row(
                &format!("SELECT count(*) FROM outcome_cards WHERE {clauses}"),
                params_from_iter(args.iter()),
                |r| r.get(0),
            )
            .map_err(err)?;
        let mut stmt = conn
            .prepare_cached(&format!(
                "SELECT card FROM outcome_cards WHERE {clauses}
            ORDER BY created DESC,doc DESC LIMIT ? OFFSET ?"
            ))
            .map_err(err)?;
        args.extend([(limit as i64).into(), (offset as i64).into()]);
        let mut items = Vec::new();
        let mut rows = stmt.query(params_from_iter(args.iter())).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let body: String = row.get(0).map_err(err)?;
            items.push(serde_json::from_str::<Value>(&body).map_err(err)?);
        }
        let end = offset.saturating_add(items.len());
        Ok(json!({"items":items,"count":count,"next":(end<count).then_some(end)}))
    }

    // Only attach a matching answer's own active card. The UI chooses excerpts
    // under the same character budget as before; no duplicate search hits.
    pub fn add_outcomes(&self, root: &str, result: &mut Value) -> Result<()> {
        let conn = self.conn()?;
        let mut stmt=conn.prepare_cached("SELECT c.card FROM memory_documents d JOIN outcome_cards c
            ON c.doc=d.id AND c.root=d.root WHERE d.root=?1 AND d.task=?2 AND d.kind=?3 AND d.slot=?4").map_err(err)?;
        if let Some(hits) = result["hits"].as_array_mut() {
            for hit in hits {
                let kind = text(&hit["kind"]);
                if !matches!(kind, "assistant" | "review") {
                    continue;
                }
                let body: Option<String> = stmt
                    .query_row(
                        params![root, text(&hit["task"]), kind, hit["index"].as_u64()],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(err)?;
                if let Some(body) = body {
                    hit["outcome"] = serde_json::from_str(&body).map_err(err)?
                }
            }
        }
        Ok(())
    }

    // A turn may have hundreds of filenames and test invocations. Do not send
    // a whole desktop card to Codex or inflate the cost of the read-only tool.
    pub fn agent_outcomes(
        &self,
        root: &str,
        q: &str,
        filter: &str,
        offset: usize,
    ) -> Result<Value> {
        let mut page = self.outcomes(root, q, filter, offset, 2)?;
        for card in page["items"].as_array_mut().into_iter().flatten() {
            if let Some(obj) = card.as_object_mut() {
                obj.remove("runId");
                obj.remove("model");
                obj.remove("question");
            }
            card["title"] = json!(abridge(text(&card["title"]), 100));
            let mut shortened = false;
            for (key, n) in [
                ("decisions", 1),
                ("reasons", 1),
                ("reported", 1),
                ("tests", 4),
                ("files", 3),
            ] {
                if let Some(values) = card[key].as_array_mut() {
                    shortened |= values.len() > n;
                    if key == "tests" && filter == "failed" {
                        values.sort_by_key(|v| !(v["direct"] == true && v["exit"] != 0))
                    }
                    if key == "files" && !q.trim().is_empty() {
                        let terms = normalized(q);
                        values.sort_by_key(|v| {
                            !terms
                                .split_whitespace()
                                .any(|term| normalized(text(v)).contains(term))
                        });
                    }
                    values.truncate(n)
                }
            }
            if shortened {
                card["partial"] = json!(true)
            }
        }
        Ok(page)
    }
}
#[cfg(test)]
#[path = "outcome_tests.rs"]
mod tests;
