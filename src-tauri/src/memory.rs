//! A rebuildable, per-project search index. The original chats remain in projects.data.
//! Only values present in this index may be retrieved by the agent's detail tool.
use super::{err, Result, Store};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

const DETAIL_SIZE: usize = 3500;
const EXCERPT_SIZE: usize = 420;

/// Omit the entire record on a match in its title, body or metadata.
/// This is a conservative filter for common secret formats, not a general DLP guarantee.
pub fn sensitive(text: &str) -> bool {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?ix)
        -----BEGIN[[:space:][:alnum:]-]*PRIVATE[[:space:]]KEY-----
        |(?:password|passwd|passphrase|api[\x20_-]?key|access[\x20_-]?key|secret|token|пароль|токен|секрет|authorization|cookie)
            ["']?\s*(?:[:=]|=>|\bis\b)\s*\S
        |(?:bearer|basic|пароль|токен)\s+[a-z0-9._+/=-]{6,}
        |(?:https?|ssh|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?)://[^\s/@:]+:[^\s/@]+@
        |\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA)[a-z0-9_.-]{8,}
        |\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+
        |\b[0-9]{7,12}:[a-z0-9_-]{30,}
    "#).expect("constant memory filter")
    });
    PATTERN.is_match(text)
}

pub(super) fn migrate(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction().map_err(err)?;
    tx.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS memory_ready(
          root TEXT PRIMARY KEY NOT NULL REFERENCES roots(path),
          revision INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS memory_documents(
          id INTEGER PRIMARY KEY,
          root TEXT NOT NULL REFERENCES roots(path),
          task TEXT NOT NULL, kind TEXT NOT NULL, slot INTEGER NOT NULL,
          title TEXT NOT NULL, time TEXT NOT NULL, activity TEXT NOT NULL, body TEXT NOT NULL,
          UNIQUE(root,task,kind,slot));
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
          title,body,task,aliases,content='',contentless_delete=1,
          tokenize='unicode61 remove_diacritics 2',prefix='3 4 5');
        CREATE TRIGGER IF NOT EXISTS memory_document_removed AFTER DELETE ON memory_documents
        BEGIN
          DELETE FROM memory_fts WHERE rowid=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS memory_project_changed AFTER UPDATE OF data ON projects
        BEGIN
          DELETE FROM memory_ready WHERE root=old.root;
        END;
    ",
    )
    .map_err(err)?;
    // Older builds don't know about outdated references. Their inserts get
    // revision zero, so a project edited there is checked again on startup.
    let has_revision: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('memory_ready') WHERE name='revision')",
            [],
            |r| r.get(0),
        )
        .map_err(err)?;
    if !has_revision {
        tx.execute_batch("ALTER TABLE memory_ready ADD COLUMN revision INTEGER NOT NULL DEFAULT 0")
            .map_err(err)?;
    }
    // A previous version can still write the projects table when Herness is closed.
    // The trigger above makes such projects eligible for reindexing at next startup.
    {
        let mut stmt = tx
            .prepare(
                "SELECT p.root,p.data,coalesce(m.revision,0) FROM projects p
                 LEFT JOIN memory_ready m ON m.root=p.root WHERE coalesce(m.revision,0)<>2",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .map_err(err)?;
        for row in rows {
            let (cwd, s, revision) = row.map_err(err)?;
            let project: Value = serde_json::from_str(&s).map_err(err)?;
            // Revision 1 already excluded outdated messages, but copied task
            // titles verbatim. Keep IDs and embeddings for all unchanged rows.
            let previous = (revision == 1).then(|| documents(&project, |t| text(&t["title"])));
            sync_documents(&tx, &cwd, previous, &project)?;
        }
    }
    tx.commit().map_err(err)
}

#[derive(PartialEq)]
struct Document<'a> {
    task: &'a str,
    kind: &'static str,
    slot: usize,
    title: &'a str,
    time: &'a str,
    activity: &'a str,
    body: &'a str,
    outdated: Option<&'a Value>,
}

impl<'a> Document<'a> {
    fn key(&self) -> (&'a str, &'static str, usize) {
        (self.task, self.kind, self.slot)
    }
    fn restricted(&self) -> bool {
        [self.title, self.body, self.time, self.activity, self.task]
            .iter()
            .any(|s| sensitive(s))
    }
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn marker<'a>(task: &'a Value, kind: &str, slot: usize) -> Option<&'a Value> {
    task["outdated"]
        .as_object()?
        .get(&format!("{kind}:{slot}"))
        .filter(|v| v.is_object())
}

pub(super) fn message_kind(m: &Value) -> Option<&'static str> {
    match text(&m["role"]) {
        "assistant" if m["review"] == true => Some("review"),
        "review" => Some("review"),
        "user" => Some("user"),
        "assistant" => Some("assistant"),
        _ => None,
    }
}

// A new task's display title is normally the first 90–100 characters of its
// prompt. Hiding that prompt must also hide the copy on every other record.
pub(super) fn indexed_title(task: &Value) -> &str {
    let title = text(&task["title"]);
    let Some((slot, first)) = array(&task["messages"])
        .iter()
        .enumerate()
        .find(|(_, m)| message_kind(m) == Some("user"))
    else {
        return title;
    };
    if first["private"] == true || marker(task, "user", slot).is_some() {
        // The two UI creation paths differ in how they collapse whitespace.
        let candidate = title.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut prompt = text(&first["text"])
            .split_whitespace()
            .flat_map(|w| w.chars().chain([' ']));
        if !candidate.is_empty() && candidate.chars().all(|c| prompt.next() == Some(c)) {
            return text(&task["id"]);
        }
    }
    title
}

fn documents(project: &Value, title_of: fn(&Value) -> &str) -> Vec<Document<'_>> {
    let mut out = Vec::new();
    // The UI stores tasks and notes newest first, messages oldest first.
    for t in array(&project["tasks"]).iter().rev() {
        let task = text(&t["id"]);
        if task.is_empty() || t["private"] == true || !t["portable"].is_null() {
            continue;
        }
        let title = title_of(t);
        for (field, observation) in [("messages", false), ("observations", true)] {
            for (slot, m) in array(&t[field]).iter().enumerate() {
                if m["private"] == true {
                    continue;
                }
                let kind = if observation {
                    "observation"
                } else {
                    let Some(kind) = message_kind(m) else {
                        continue;
                    };
                    kind
                };
                out.push(Document {
                    task,
                    title,
                    kind,
                    slot,
                    time: text(&m["time"]),
                    activity: if observation { text(&m["kind"]) } else { "" },
                    body: text(&m["text"]),
                    outdated: marker(t, kind, slot),
                });
            }
        }
        if let Some(body) = t["error"].as_str() {
            let time = array(&t["log"])
                .last()
                .map(|e| text(&e["time"]))
                .unwrap_or_default();
            out.push(Document {
                task,
                title,
                kind: "error",
                slot: 0,
                time,
                activity: "",
                body,
                outdated: marker(t, "error", 0),
            });
        }
    }
    for (slot, m) in array(&project["memo"]).iter().enumerate().rev() {
        if m["private"] != true {
            out.push(Document {
                task: "",
                kind: "note",
                slot,
                title: text(&m["title"]),
                time: text(&m["time"]),
                activity: "",
                body: text(&m["text"]),
                outdated: m.get("outdated").filter(|v| v.is_object()),
            });
        }
    }
    out
}

pub(super) fn sync(
    tx: &Transaction<'_>,
    cwd: &str,
    old: Option<&Value>,
    new: &Value,
) -> Result<()> {
    sync_documents(tx, cwd, old.map(|p| documents(p, indexed_title)), new)
}

fn sync_documents(
    tx: &Transaction<'_>,
    cwd: &str,
    previous: Option<Vec<Document<'_>>>,
    new: &Value,
) -> Result<()> {
    if previous.is_none() {
        tx.execute("DELETE FROM memory_documents WHERE root=?1", [cwd])
            .map_err(err)?;
    }
    let mut previous: HashMap<_, _> = previous
        .into_iter()
        .flatten()
        .filter(|d| d.outdated.is_none())
        .map(|d| (d.key(), d))
        .collect();
    let mut remove = tx
        .prepare_cached(
            "DELETE FROM memory_documents WHERE root=?1 AND task=?2 AND kind=?3 AND slot=?4",
        )
        .map_err(err)?;
    let mut add = tx.prepare_cached(
        "INSERT INTO memory_documents(root,task,kind,slot,title,time,activity,body) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)"
    ).map_err(err)?;
    let mut index = tx
        .prepare_cached(
            "INSERT INTO memory_fts(rowid,title,body,task,aliases) VALUES(?1,?2,?3,?4,?5)",
        )
        .map_err(err)?;
    for d in documents(new, indexed_title)
        .into_iter()
        .filter(|d| d.outdated.is_none())
    {
        if let Some(prev) = previous.remove(&d.key()) {
            if prev == d {
                continue;
            }
            remove
                .execute(params![cwd, d.task, d.kind, d.slot])
                .map_err(err)?;
        }
        if d.body.trim().is_empty() || d.restricted() {
            continue;
        }
        let rowid = add
            .insert(params![
                cwd, d.task, d.kind, d.slot, d.title, d.time, d.activity, d.body
            ])
            .map_err(err)?;
        index
            .execute(params![
                rowid,
                fold(d.title),
                fold(d.body),
                d.task,
                code_aliases(d.body)
            ])
            .map_err(err)?;
    }
    for (task, kind, slot) in previous.into_keys() {
        remove
            .execute(params![cwd, task, kind, slot])
            .map_err(err)?;
    }
    tx.execute(
        "INSERT INTO memory_ready(root,revision) VALUES(?1,2)
                ON CONFLICT(root) DO UPDATE SET revision=excluded.revision",
        [cwd],
    )
    .map_err(err)?;
    Ok(())
}

fn fold(s: &str) -> String {
    s.to_lowercase().replace('ё', "е")
}

fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
}

// Also index a compound code symbol by its parts, e.g. parseOrderLines -> parse order lines.
fn code_aliases(s: &str) -> String {
    let mut out = String::new();
    for word in words(s) {
        let mut start = 0;
        let mut prev_lower = false;
        for (pos, c) in word.char_indices() {
            if prev_lower && c.is_uppercase() {
                out.push_str(&word[start..pos]);
                out.push(' ');
                start = pos;
            }
            prev_lower = c.is_lowercase() || c.is_numeric();
        }
        if start > 0 {
            out.push_str(&word[start..]);
            out.push(' ');
        }
    }
    fold(&out)
}

// Derive prefixes from common inflections while retaining a useful minimum stem.
// Literal phrases and task numbers bypass this step.
fn prefix(word: &str) -> &str {
    for suffix in [
        "иями", "ного", "ение", "ами", "ями", "ого", "ему", "ому", "ыми", "ими", "ов", "ев", "ах",
        "ях", "ом", "ем", "ых", "их", "ая", "ый", "ую", "ое", "ые", "ие", "ий", "ой", "ей", "ам",
        "ям", "ия", "ию", "ии", "ть", "я", "а", "у", "ы", "и", "ю", "е", "о", "ь", "s",
    ] {
        if let Some(s) = word.strip_suffix(suffix) {
            if s.chars().count() >= 4 {
                return s;
            }
        }
    }
    word
}
fn important(w: &str) -> bool {
    const SHORT: &str = "api sql css jwt npm git ui ux js ts db бд код баг 1с";
    const COMMON: &str = "
        сделай нужно надо снова потом будет было были давай проект проекта задачу задача задачи
        который почему чтобы только когда больше пожалуйста добавить исправить проверь изменить
        исправь добавь найди покажи напомни расскажи продолжай продолжи продолжить продолжим
        продолжаем дальше делали этого этот какие какой помнишь посмотри хочу можем можно есть
        которые сейчас будем меня того файл файлы здесь этом очень работает
        this that what which where when with task project have does from please about continue
        make check find show need here again files file";
    if w.chars().count() < 4 {
        return SHORT.split_whitespace().any(|token| w == token);
    }
    !COMMON.split_whitespace().any(|token| w == token)
}

pub(super) struct Search {
    expression: String,
    terms: Vec<String>,
}

impl Search {
    pub(super) fn new(query: &str, auto: bool) -> Self {
        static TASK: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)\b[a-z0-9]{1,20}-[0-9]{1,15}\b").unwrap());
        let q = fold(query.trim());
        let exact =
            (q.starts_with('"') && q.ends_with('"')) || (q.starts_with('«') && q.ends_with('»'));
        // User input never becomes FTS syntax. Only alphanumeric tokens enter the expression.
        let mut terms = Vec::new();
        let mut clauses = Vec::new();
        if exact {
            let phrase = words(&q).take(16).collect::<Vec<_>>().join(" ");
            if !phrase.is_empty() {
                clauses.push(format!("\"{phrase}\""));
                terms.push(phrase);
            }
        } else {
            for id in TASK.find_iter(&q).take(4) {
                let id = id.as_str();
                clauses.push(format!("\"{id}\""));
                terms.push(id.into());
            }
            for w in words(&TASK.replace_all(&q, " ")) {
                if auto && !important(w) {
                    continue;
                }
                if !auto && w.chars().count() == 1 && q != w && !w.chars().all(char::is_numeric) {
                    continue;
                }
                let stem = prefix(w);
                if terms.iter().any(|term| term == stem) {
                    continue;
                }
                // In automatic context, JS must not pull in every JSON snippet.
                let operator =
                    if w.chars().all(char::is_numeric) || (auto && w.chars().count() <= 3) {
                        ""
                    } else {
                        "*"
                    };
                clauses.push(format!("\"{stem}\"{operator}"));
                terms.push(stem.into());
                if terms.len() >= 18 {
                    break;
                }
            }
        }
        let mut expression = clauses.join(" OR ");
        // A task title is repeated on every row. Do not select unrelated messages
        // merely because they share a title with a relevant one.
        if auto && !expression.is_empty() {
            expression = format!("{{body aliases task}} : ({expression})")
        }
        Self { expression, terms }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.expression.is_empty()
    }

    // Hybrid retrieval needs compact identifiers for the entire ordering before
    // pagination, without loading every matching message into memory.
    pub(super) fn ranked_ids(
        &self,
        conn: &Connection,
        cwd: &str,
        exclude: Option<&str>,
    ) -> Result<Vec<i64>> {
        if self.is_empty() {
            return Ok(vec![]);
        }
        let sql = format!("SELECT d.id,{RANK} AS score {MATCHES} ORDER BY score, d.id DESC");
        let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
        let rows = stmt
            .query_map(params![cwd, self.expression, exclude], |r| r.get(0))
            .map_err(err)?;
        rows.collect::<rusqlite::Result<_>>().map_err(err)
    }

    pub(super) fn excerpt(&self, body: &str) -> String {
        if body.chars().nth(EXCERPT_SIZE).is_none() {
            return body.to_owned();
        }
        let pos = if self.terms.is_empty() {
            0
        } else {
            let lower = fold(body);
            let byte = self
                .terms
                .iter()
                .filter_map(|s| lower.find(s.as_str()))
                .min()
                .unwrap_or_default();
            lower[..byte].chars().count()
        };
        let start = pos.saturating_sub(100);
        let mut chars = body.chars().skip(start);
        let mut result = String::new();
        if start > 0 {
            result.push('…')
        }
        result.extend(chars.by_ref().take(EXCERPT_SIZE - 2));
        if chars.next().is_some() {
            result.push('…')
        }
        result
    }
}

// Keep the wording (including qualifications and negations) from the answer.
// In a long report prefer a stated decision or outcome over the preamble.
pub(super) fn abridge(s: &str, limit: usize) -> String {
    if s.chars().nth(limit).is_none() {
        return s.to_owned();
    }
    let mut result: String = s.chars().take(limit - 1).collect();
    if let Some(i) = result.rfind(char::is_whitespace) {
        if i > result.len() * 3 / 4 {
            result.truncate(i)
        }
    }
    result.push('…');
    result
}
fn outcome(body: &str) -> String {
    static DECISION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?im)^[\t *>#_-]*(?:решили|решение|выбрали|принято|итог|результат|причина|исправил|исправлено|изменил|сделал|реализовал|добавил|проверка|проблема|ошибка|decision|result|fixed|implemented|root cause)\b"
    ).unwrap()
    });
    if body.chars().nth(EXCERPT_SIZE).is_some() {
        if let Some(at) = DECISION.find(body).map(|m| m.start()).filter(|n| *n > 0) {
            return format!("… {}", abridge(&body[at..], EXCERPT_SIZE - 2));
        }
    }
    abridge(body, EXCERPT_SIZE)
}

fn history_item(d: &Document<'_>) -> Value {
    let marker = d.outdated.map(|v| {
        let by = text(&v["by"]);
        let safe = by.len() <= 100
            && by
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            && !sensitive(by);
        json!({"by":if safe {by}else{""},"at":v["at"].as_u64().unwrap_or_default()})
    });
    let excerpt = if matches!(d.kind, "assistant" | "review") {
        outcome(d.body)
    } else {
        abridge(d.body, EXCERPT_SIZE)
    };
    json!({"task":d.task,"title":d.title,"index":d.slot,"kind":d.kind,"time":d.time,
        "excerpt":excerpt,"outdated":marker})
}

// 0.3.0 saved display dates using ru-RU short date/time, sometimes only HH:MM.
// Use the original relative order for rows without a calendar date.
pub(super) fn legacy_date(s: &str) -> Option<String> {
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"^([0-9]{1,2})\.([0-9]{1,2})\.([0-9]{2}|[0-9]{4})(?:,?\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?$"
    ).unwrap()
    });
    let c = LOCAL.captures(s.trim())?;
    let year = if c[3].len() == 2 {
        format!("20{}", &c[3])
    } else {
        c[3].to_owned()
    };
    let part = |index: usize| c.get(index).map_or("00", |v| v.as_str());
    Some(format!(
        "{year}-{:0>2}-{:0>2} {:0>2}:{}:{}",
        part(2),
        part(1),
        part(4),
        part(5),
        part(6)
    ))
}

const RANK: &str = "rank * CASE WHEN d.kind IN ('assistant','review') THEN 1.25 ELSE 1.0 END";
const MATCHES: &str = "FROM memory_fts JOIN memory_documents d ON d.id=memory_fts.rowid
                WHERE memory_fts MATCH ?2 AND rank MATCH 'bm25(0.35,1.0,12.0,0.8)'
                  AND d.root=?1 AND (?3 IS NULL OR (d.task<>?3 AND d.task<>''))";
pub(super) fn asks_recent(query: &str) -> bool {
    let q = fold(query);
    [
        "остановились",
        "продолжим работу над проектом",
        "что делали",
        "последние задачи",
        "над чем",
        "итоги",
        "где мы",
        "что мы сделали",
        "статус проекта",
        "recent work",
        "left off",
    ]
    .iter()
    .any(|key| q.contains(key))
}
const FIELDS: &str = "d.task,d.slot,d.kind,d.title,d.time,d.activity,length(d.body),d.body";
pub(super) fn metadata(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "task":row.get::<_,String>(0)?,
        "index":row.get::<_,usize>(1)?,
        "kind":row.get::<_,String>(2)?,
        "title":row.get::<_,String>(3)?,
        "time":row.get::<_,String>(4)?,
        "activity":row.get::<_,String>(5)?,
        "size":row.get::<_,usize>(6)?
    }))
}

impl Store {
    /// Local UI only. Outdated records must never be reached via the model tools.
    pub fn timeline(&self, cwd: &str, offset: usize, limit: usize) -> Result<Value> {
        let data: String = self
            .conn()?
            .query_row("SELECT data FROM projects WHERE root=?1", [cwd], |r| {
                r.get(0)
            })
            .optional()
            .map_err(err)?
            .ok_or("Проект не найден.")?;
        let project: Value = serde_json::from_str(&data).map_err(err)?;
        drop(data);
        let docs = documents(&project, indexed_title);
        let mut visible = HashMap::new();
        let mut outdated = Vec::new();
        for d in &docs {
            if d.body.trim().is_empty() || d.restricted() {
                continue;
            }
            if d.outdated.is_some() {
                outdated.push(history_item(d))
            }
            visible.insert(d.key(), d);
        }
        outdated.sort_by_key(|v| std::cmp::Reverse(v["outdated"]["at"].as_u64()));
        let mut dates = HashMap::new();
        let mut results = Vec::new();
        for task in array(&project["tasks"]).iter().rev() {
            let id = text(&task["id"]);
            let mut observed: HashMap<usize, Vec<&Document>> = HashMap::new();
            for (slot, event) in array(&task["observations"]).iter().enumerate() {
                let Some(at) = event["at"].as_u64().and_then(|n| usize::try_from(n).ok()) else {
                    continue;
                };
                if event["runId"] != task["messages"][at]["runId"] {
                    continue;
                }
                if let Some(d) = visible
                    .get(&(id, "observation", slot))
                    .filter(|d| d.outdated.is_none())
                {
                    observed.entry(at).or_default().push(d)
                }
            }
            let mut question = "";
            for (slot, m) in array(&task["messages"]).iter().enumerate() {
                let Some(kind) = message_kind(m) else {
                    continue;
                };
                let doc = visible.get(&(id, kind, slot));
                if kind == "user" {
                    question = doc.filter(|d| d.outdated.is_none()).map_or("", |d| d.body);
                    continue;
                }
                let Some(d) = doc else { continue };
                let at = if let Some(at) = m["at"].as_i64().filter(|x| *x > 0) {
                    at
                } else if let Some(&known) = dates.get(d.time) {
                    known
                } else {
                    let at = if let Some(iso) = legacy_date(d.time) {
                        self.conn()?
                            .query_row("SELECT coalesce(unixepoch(?1,'utc')*1000,0)", [iso], |r| {
                                r.get::<_, i64>(0)
                            })
                            .map_err(err)?
                    } else {
                        0
                    };
                    dates.insert(d.time, at);
                    at
                };
                results.push((at, *d, question, observed.remove(&slot).unwrap_or_default()));
            }
        }
        // Stable sort after reversal keeps the newer message first on the same minute.
        results.reverse();
        results.sort_by_key(|r| std::cmp::Reverse(r.0));
        let total = results.len();
        let items: Vec<_> = results
            .into_iter()
            .skip(offset)
            .take(limit.clamp(1, 100))
            .map(|(_, d, question, observations)| {
                let mut row = history_item(d);
                row["question"] = json!(abridge(question, 300));
                row["observations"] = Value::Array(
                    observations
                        .into_iter()
                        .map(|o| json!({"kind":o.activity,"text":o.body,"time":o.time}))
                        .collect(),
                );
                row
            })
            .collect();
        let end = offset.saturating_add(items.len());
        Ok(
            json!({"items":items,"outdated":outdated,"total":total,"next":(end<total).then_some(end)}),
        )
    }

    pub fn recall(
        &self,
        cwd: &str,
        query: &str,
        exclude: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        self.recall_page(cwd, query, exclude, limit, 0)
    }

    pub fn recall_page(
        &self,
        cwd: &str,
        query: &str,
        exclude: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Value> {
        let conn = self.conn()?;
        let limit = limit.clamp(1, 100);
        let total: usize = conn
            .query_row(
                "SELECT COUNT(*) FROM memory_documents WHERE root=?1",
                [cwd],
                |r| r.get(0),
            )
            .map_err(err)?;
        let search = Search::new(query, exclude.is_some());
        let mut hits = Vec::new();
        let mut count = 0usize;
        let mut collect = |row: &Row<'_>| -> rusqlite::Result<()> {
            let mut item = metadata(row)?;
            let excerpt = search.excerpt(&row.get::<_, String>(7)?);
            item["excerpt"] = json!(excerpt);
            hits.push(item);
            count = row.get(8)?;
            Ok(())
        };
        if query.trim().is_empty() && exclude.is_none() {
            let sql = format!("SELECT {FIELDS},?2 FROM memory_documents d WHERE d.root=?1 ORDER BY id DESC LIMIT ?3 OFFSET ?4");
            let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
            let mut rows = stmt
                .query(params![cwd, total, limit, offset])
                .map_err(err)?;
            while let Some(row) = rows.next().map_err(err)? {
                collect(row).map_err(err)?
            }
        } else if !search.expression.is_empty() {
            // Let FTS rank compact row IDs before SQLite loads the full originals.
            let sql = format!(
                "WITH matches AS (
                SELECT d.id, {RANK} AS score, COUNT(*) OVER() AS matched
                {MATCHES}
                ORDER BY score, d.id DESC LIMIT ?4 OFFSET ?5
            ) SELECT {FIELDS},matched FROM matches m JOIN memory_documents d ON d.id=m.id
              ORDER BY score,d.id DESC"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
            let mut rows = stmt
                .query(params![cwd, search.expression, exclude, limit, offset])
                .map_err(err)?;
            while let Some(row) = rows.next().map_err(err)? {
                collect(row).map_err(err)?
            }
        }
        let mut recent = false;
        if hits.is_empty() && exclude.is_some() && asks_recent(query) {
            // Restoring an old answer or renaming its task changes row IDs,
            // but neither changes the order of the conversation or its dates.
            let sql = format!(
                "WITH latest AS (
                    SELECT task,max(slot) AS slot FROM memory_documents
                    WHERE root=?1 AND task<>?2 AND kind='assistant' GROUP BY task
                )
                SELECT {FIELDS},0 FROM latest l JOIN memory_documents d
                    ON d.root=?1 AND d.task=l.task AND d.kind='assistant' AND d.slot=l.slot
                LEFT JOIN outcome_cards c ON c.doc=d.id AND c.root=d.root
                ORDER BY coalesce(c.created,0) DESC,d.id DESC LIMIT ?3"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
            let mut rows = stmt
                .query(params![cwd, exclude, limit.min(3)])
                .map_err(err)?;
            while let Some(row) = rows.next().map_err(err)? {
                let mut item = metadata(row).map_err(err)?;
                let original = row.get::<_, String>(7).map_err(err)?;
                item["excerpt"] = json!(search.excerpt(&original));
                hits.push(item)
            }
            recent = !hits.is_empty();
            count = hits.len();
        }
        let next = offset + hits.len();
        Ok(
            json!({"count":count,"total":total,"hits":hits,"recent":recent,"next":if next<count{Some(next)}else{None}}),
        )
    }

    pub fn memory_detail(
        &self,
        cwd: &str,
        task: &str,
        index: usize,
        kind: &str,
        offset: usize,
    ) -> Result<Value> {
        let start = offset.checked_add(1).ok_or("Недопустимое смещение")?;
        let (mut item, page): (Value, String) = self.conn()?.query_row(
            "SELECT d.task,d.slot,d.kind,d.title,d.time,d.activity,length(d.body),substr(d.body,?5,?6)
            FROM memory_documents d WHERE d.root=?1 AND d.task=?2 AND d.slot=?3 AND d.kind=?4",
            params![cwd,task,index,kind,start,DETAIL_SIZE],|row|Ok((metadata(row)?,row.get(7)?))
        ).optional().map_err(err)?.ok_or("Запись недоступна в памяти этого проекта.")?;
        let size = item["size"].as_u64().unwrap_or_default() as usize;
        if offset > size {
            return Err("Смещение выходит за пределы записи".into());
        }
        let end = offset + page.chars().count();
        item["next"] = if end < size { json!(end) } else { Value::Null };
        item["total"] = json!(size);
        item["offset"] = json!(offset);
        item["text"] = json!(page);
        Ok(item)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn database() -> Store {
        let db = Store::open(Path::new(":memory:")).unwrap();
        for cwd in ["/a", "/b"] {
            db.register(cwd).unwrap()
        }
        db
    }
    fn sample() -> Value {
        json!({"projects":[{"id":"a","cwd":"/a","memo":[{"title":"Оплата","text":"Возвраты проверяем вручную"}],"tasks":[
            {"id":"BS-002","title":"Другая задача","messages":[{"role":"user","text":"Покажи платежи"}]},
            {"id":"BS-001","title":"Подписки","messages":[
                {"role":"user","text":"Найди двойное списание"},
                {"role":"assistant","time":"08:45","text":"Платёж за подписку проверяет parseOrderCallback"},
                {"role":"assistant","review":true,"text":"Проверка успешна"}
            ],"error":"Сбой входа","observations":[{"kind":"file","text":"orders.rs","time":"08:44"}]}
        ]},{"id":"b","cwd":"/b","memo":[],"tasks":[{"id":"BS-001","messages":[{"role":"assistant","text":"Чужие платежи"}]}]}]})
    }

    #[test]
    fn outdated_records_leave_every_index_and_can_be_restored() {
        let db = database();
        let source = sample();
        db.write(source.clone()).unwrap();
        let mut data = source.clone();
        let marker = json!({"by":"BS-002","at":1_722_555_222_111u64});
        let p = &mut data["projects"][0];
        p["memo"][0]["outdated"] = marker.clone();
        let keys = [
            ("user", 0),
            ("assistant", 1),
            ("review", 2),
            ("observation", 0),
            ("error", 0),
        ];
        for (kind, slot) in keys {
            p["tasks"][1]["outdated"][format!("{kind}:{slot}")] = marker.clone();
        }
        db.write(data).unwrap();
        let latest = db.recall("/a", "", None, 10).unwrap();
        assert_eq!(latest["total"], 1);
        assert_eq!(
            db.recall("/a", "платежи", Some("BS-002"), 10).unwrap()["count"],
            0
        );
        assert_eq!(db.recall("/a", "callback", None, 10).unwrap()["count"], 0);
        assert_eq!(
            db.recall("/a", "где мы остановились", Some("BS-002"), 10)
                .unwrap()["count"],
            0
        );
        for (kind, slot) in keys {
            assert!(db.memory_detail("/a", "BS-001", slot, kind, 0).is_err());
        }
        assert!(db.memory_detail("/a", "", 0, "note", 0).is_err());
        let timeline = db.timeline("/a", 0, 10).unwrap();
        assert_eq!(timeline["total"], 2);
        assert_eq!(timeline["items"][0]["outdated"], marker);
        assert_eq!(timeline["items"][0]["question"], "");
        assert_eq!(timeline["outdated"].as_array().unwrap().len(), 6);
        db.write(source.clone()).unwrap();
        assert_eq!(db.load().unwrap(), source);
        assert_eq!(db.recall("/a", "", None, 10).unwrap()["total"], 7);
        assert_eq!(db.recall("/a", "callback", None, 10).unwrap()["count"], 1);
        assert_eq!(db.timeline("/a", 0, 10).unwrap()["outdated"], json!([]));
        assert!(db.memory_detail("/a", "BS-001", 1, "assistant", 0).is_ok());
    }

    #[test]
    fn excluding_the_first_prompt_hides_its_auto_title_but_keeps_manual_titles() {
        let db = database();
        let mut data = sample();
        let task = &mut data["projects"][0]["tasks"][1];
        task["title"] = json!("Убрать legacyReserve");
        task["messages"][0]["text"] = json!("Убрать\n  legacyReserve из сервиса оплаты");
        db.write(data.clone()).unwrap();
        let find = || db.recall("/a", "legacyReserve", None, 10).unwrap()["count"].clone();
        assert_eq!(find(), 5);
        for private in [false, true] {
            let mut changed = data.clone();
            let t = &mut changed["projects"][0]["tasks"][1];
            if private {
                t["messages"][0]["private"] = json!(true);
            } else {
                t["outdated"] = json!({"user:0":{"at":123}});
            }
            db.write(changed.clone()).unwrap();
            assert_eq!(find(), 0);
            assert!(!db
                .recall("/a", "", None, 10)
                .unwrap()
                .to_string()
                .contains("legacyReserve"));
            let answer = db.memory_detail("/a", "BS-001", 1, "assistant", 0).unwrap();
            assert_eq!(answer["title"], "BS-001");
            let history = db.timeline("/a", 0, 10).unwrap();
            assert_eq!(history["items"][0]["title"], "BS-001");
            assert_eq!(history["items"][0]["question"], "");
            assert_eq!(db.load().unwrap(), changed);
            changed["projects"][0]["tasks"][1]["title"] = json!("Независимое название");
            db.write(changed).unwrap();
            assert_eq!(
                db.memory_detail("/a", "BS-001", 1, "assistant", 0).unwrap()["title"],
                "Независимое название"
            );
            db.write(data.clone()).unwrap();
            assert_eq!(find(), 5);
        }
    }

    #[test]
    fn title_migration_keeps_unaffected_embeddings_in_both_projects() {
        let db = database();
        let mut data = sample();
        data["projects"][0]["tasks"][1]["title"] = json!("Найди двойное списание");
        db.write(data.clone()).unwrap();
        data["projects"][0]["tasks"][1]["outdated"] = json!({"user:0":{"at":123}});
        let mut conn = db.conn().unwrap();
        // Simulate revision 1: the user message is gone but its title is still
        // present in every other document, including the FTS index.
        conn.execute(
            "UPDATE projects SET data=?1 WHERE root='/a'",
            [data["projects"][0].to_string()],
        )
        .unwrap();
        conn.execute_batch(
            "
            DELETE FROM memory_documents WHERE root='/a' AND task='BS-001' AND kind='user';
            INSERT OR REPLACE INTO memory_ready(root,revision) VALUES('/a',1),('/b',1);
            INSERT INTO embeddings(doc,model,data)
                SELECT id,'cached',X'00' FROM memory_documents
                WHERE root='/b' OR task='BS-002';",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM embeddings WHERE model='cached'",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            2
        );
        drop(conn);
        assert_eq!(db.recall("/a", "списание", None, 10).unwrap()["count"], 0);
        assert_eq!(
            db.memory_detail("/a", "BS-001", 1, "assistant", 0).unwrap()["title"],
            "BS-001"
        );
    }

    #[test]
    fn migration_rechecks_outdated_markers_in_already_indexed_projects() {
        let db = database();
        let mut data = sample();
        db.write(data.clone()).unwrap();
        let mut conn = db.conn().unwrap();
        // Simulate an older writer that preserved a marker in JSON but kept
        // the corresponding document in its old search cache.
        data["projects"][0]["tasks"][1]["outdated"] = json!({"assistant:1":{"by":"","at":1}});
        conn.execute(
            "UPDATE projects SET data=?1 WHERE root='/a'",
            [data["projects"][0].to_string()],
        )
        .unwrap();
        conn.execute_batch(
            "DROP TABLE memory_ready;
             CREATE TABLE memory_ready(root TEXT PRIMARY KEY NOT NULL REFERENCES roots(path));
             INSERT INTO memory_ready VALUES('/a'),('/b');",
        )
        .unwrap();
        migrate(&mut conn).unwrap();
        drop(conn);
        assert!(db.memory_detail("/a", "BS-001", 1, "assistant", 0).is_err());
        assert_eq!(
            db.timeline("/a", 0, 2).unwrap()["outdated"][0]["kind"],
            "assistant"
        );
        assert_eq!(db.recall("/b", "", None, 10).unwrap()["total"], 1);
    }

    #[test]
    fn timeline_groups_questions_and_observations_and_sorts_dates_with_paging() {
        let db = database();
        let report = format!(
            "{}\nРешили сохранить обратную совместимость.\n{}",
            "Введение ".repeat(100),
            "Ход работ ".repeat(100)
        );
        let mut data = sample();
        data["projects"][0]["tasks"] = json!([
            {"id":"A-003","title":"Старая задача","messages":[
                {"role":"assistant","time":"17:12","text":"Без даты A"},
                {"role":"assistant","time":"17:13","text":"Без даты Б"}]},
            {"id":"A-002","title":"Дата","messages":[
                {"role":"user","text":"Зачем?"},{"role":"assistant","time":"23.12.2025, 09:00","text":"Позже"},
                {"role":"assistant","time":"01.01.25, 16:00","text":"Раньше"}]},
            {"id":"A-001","title":"Свежая задача","messages":[
                {"role":"user","text":"Что делать с API?"},
                {"role":"assistant","at":1_800_000_000_001i64,"text":report},
                {"role":"assistant","review":true,"at":1_800_000_000_002i64,"text":"Проверил."}],
              "observations":[{"at":1,"kind":"files","time":"16:24","text":"src/routes.rs"},
                              {"at":2,"kind":"test","time":"16:26","text":"Тесты прошли"}]}
        ]);
        db.write(data).unwrap();
        let first = db.timeline("/a", 0, 2).unwrap();
        assert_eq!(first["total"], 6);
        assert_eq!(first["next"], 2);
        let rows = &first["items"];
        assert_eq!(rows[0]["kind"], "review");
        assert_eq!(rows[0]["question"], "Что делать с API?");
        assert_eq!(
            rows[0]["observations"],
            json!([{"kind":"test","time":"16:26","text":"Тесты прошли"}])
        );
        assert_eq!(rows[1]["observations"][0]["kind"], "files");
        assert!(rows[1]["excerpt"]
            .as_str()
            .unwrap()
            .contains("Решили сохранить"));
        assert!(rows[1]["outdated"].is_null());
        let more = db.timeline("/a", 2, 12).unwrap();
        assert!(more["next"].is_null());
        let excerpts: Vec<_> = more["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| text(&m["excerpt"]))
            .collect();
        assert_eq!(
            excerpts,
            vec!["Позже", "Раньше", "Без даты Б", "Без даты A"]
        );
    }

    #[test]
    fn timeline_never_shows_restricted_records_as_context_or_outdated_entries() {
        let db = database();
        let mut data = sample();
        data["projects"][0]["tasks"] = json!([
            {"id":"X-1","private":true,"messages":[{"role":"assistant","text":"hidden"}]},
            {"id":"X-2","portable":{},"messages":[{"role":"assistant","text":"hidden"}]},
            {"id":"X-3","messages":[{"role":"user","text":"password=hidden"},
                {"role":"assistant","text":"Успешно"},{"role":"assistant","text":"token=hidden"}],
             "observations":[{"kind":"files","at":1,"text":"password=hidden"}],
             "outdated":{"assistant:2":{"by":"X-2","at":7}}}
        ]);
        db.write(data).unwrap();
        let history = db.timeline("/a", 0, 50).unwrap();
        assert_eq!(history["total"], 1);
        assert_eq!(history["items"][0]["question"], "");
        assert_eq!(history["items"][0]["observations"], json!([]));
        assert_eq!(history["outdated"], json!([]));
        assert!(!history.to_string().contains("hidden"));
    }

    #[test]
    fn migrates_existing_rows_and_indexes_older_application_changes() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE roots(path TEXT PRIMARY KEY NOT NULL);
            INSERT INTO roots VALUES('/a');
            CREATE TABLE projects(id TEXT PRIMARY KEY NOT NULL, root TEXT NOT NULL UNIQUE REFERENCES roots(path), data TEXT NOT NULL);").unwrap();
        let data = sample()["projects"][0].to_string();
        c.execute("INSERT INTO projects VALUES('a','/a',?1)", [&data])
            .unwrap();
        migrate(&mut c).unwrap();
        migrate(&mut c).unwrap();
        assert_eq!(
            c.query_row("SELECT data FROM projects", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            data
        );
        assert_eq!(
            c.query_row("SELECT count(*) FROM memory_documents", [], |row| row
                .get::<_, usize>(0))
                .unwrap(),
            7
        );
        c.execute("UPDATE projects SET data=?1", [r#"{"tasks":[],"memo":[]}"#])
            .unwrap();
        migrate(&mut c).unwrap();
        assert_eq!(
            c.query_row("SELECT count(*) FROM memory_fts", [], |row| row
                .get::<_, usize>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn manual_and_automatic_recall_are_scoped() {
        let db = database();
        db.write(sample()).unwrap();
        let find = |q: &str| db.recall("/a", q, None, 10).unwrap();
        assert_eq!(find("")["total"], 7);
        assert_eq!(find("bs-001")["count"], 5);
        assert_eq!(find("«двойное списание»")["count"], 1);
        assert_eq!(find("\"двойное подписки\"")["count"], 0);
        assert_eq!(find("callback")["hits"][0]["index"], 1);
        assert_eq!(find("PARSEord")["hits"][0]["time"], "08:45");
        assert_eq!(find("вручн")["count"], 1);
        assert_eq!(find("возврат")["hits"][0]["kind"], "note");
        assert_eq!(find("вход")["hits"][0]["kind"], "error");
        assert_eq!(find("успешна")["hits"][0]["kind"], "review");
        assert_eq!(find("orders.rs")["hits"][0]["activity"], "file");
        assert_eq!(find("Чужие")["count"], 0);
        assert_eq!(find("*: - (")["count"], 0);
        let auto = |q: &str| db.recall("/a", q, Some("BS-002"), 6).unwrap();
        assert_eq!(auto("")["count"], 0);
        assert_eq!(auto("Давай продолжим")["count"], 0);
        assert_eq!(auto("Возвраты")["count"], 0);
        let payments = auto("Покажи ПЛАТЕЖИ");
        assert_eq!(payments["count"], 1);
        assert_eq!(payments["hits"][0]["task"], "BS-001");
        assert_eq!(payments["hits"][0]["kind"], "assistant");
        assert_eq!(db.recall("/b", "платеж", None, 10).unwrap()["total"], 1);
        assert!(db.memory_detail("/b", "BS-001", 1, "assistant", 0).is_err());
    }

    #[test]
    fn short_automatic_terms_are_exact_while_manual_search_handles_prefixes() {
        let db = database();
        let mut data = sample();
        data["projects"][0]["tasks"] = json!([{
            "id": "BS-101",
            "messages": [
                {"role":"assistant", "text":"Исходники JS используют API"},
                {"role":"assistant", "text":"Выгрузка JSON и apidocs"},
                {"role":"assistant", "text":"Тип JSONB"}
            ]
        }]);
        db.write(data).unwrap();
        for (term, manual_count) in [("JS", 3), ("api", 2)] {
            assert_eq!(
                db.recall("/a", term, None, 6).unwrap()["count"],
                manual_count
            );
            let auto = db.recall("/a", term, Some("BS-102"), 6).unwrap();
            assert_eq!(auto["count"], 1);
            assert_eq!(auto["hits"][0]["index"], 0);
        }
    }

    #[test]
    fn only_deltas_are_written_and_pending_changes_roll_back() {
        let db = database();
        let mut data = sample();
        db.write(data.clone()).unwrap();
        db.conn().unwrap().execute_batch("CREATE TABLE changed(n INTEGER);
            CREATE TRIGGER watch_insert AFTER INSERT ON memory_documents BEGIN INSERT INTO changed VALUES(1); END;
            CREATE TRIGGER watch_delete AFTER DELETE ON memory_documents BEGIN INSERT INTO changed VALUES(-1); END;").unwrap();
        data["projects"][0]["tasks"][0]["state"] = json!("done");
        db.write(data.clone()).unwrap();
        data["projects"][0]["tasks"][1]["messages"][0]["text"] = json!("Проверить отмену");
        db.write(data.clone()).unwrap();
        db.write(data.clone()).unwrap();
        assert_eq!(
            db.conn()
                .unwrap()
                .query_row("SELECT count(*) FROM changed", [], |r| r.get::<_, usize>(0))
                .unwrap(),
            2
        );
        assert_eq!(db.recall("/a", "двойное", None, 6).unwrap()["count"], 0);
        data["projects"][0]["tasks"][1]["private"] = json!(true);
        data["projects"][1]["cwd"] = json!("/unregistered");
        assert!(db.write(data.clone()).is_err());
        assert_eq!(db.recall("/a", "отмену", None, 6).unwrap()["count"], 1);
        data["projects"][1]["cwd"] = json!("/b");
        db.write(data.clone()).unwrap();
        assert!(db.memory_detail("/a", "BS-001", 0, "user", 0).is_err());
        assert_eq!(db.recall("/a", "отмену", None, 6).unwrap()["count"], 0);
        assert_eq!(db.load().unwrap(), data);
    }

    #[test]
    fn non_public_material_does_not_enter_the_index() {
        let db = database();
        let mut data = sample();
        let p = &mut data["projects"][0];
        p["tasks"][1]["portable"] = json!({"summary":"import"});
        p["tasks"][0]["messages"][0]["text"] = json!("API_KEY=example");
        p["memo"][0]["text"] = json!("Authorization: Bearer example");
        db.write(data.clone()).unwrap();
        assert_eq!(db.recall("/a", "", None, 10).unwrap()["total"], 0);
        assert!(db.memory_detail("/a", "BS-002", 0, "user", 0).is_err());
        assert!(db.memory_detail("/a", "", 0, "note", 0).is_err());
        assert!(sensitive("-----BEGIN RSA PRIVATE KEY-----"));
        assert!(sensitive("пароль: пример"));
        assert!(!sensitive("Обновить экран восстановления пароля"));
        assert_eq!(db.load().unwrap(), data);
    }

    #[test]
    fn recent_answers_follow_message_order_and_dates_after_restoring_or_renaming() {
        let db = database();
        let mut data = sample();
        data["projects"][0]["tasks"] = json!([
            {"id":"A","messages":[{"role":"assistant","text":"Актуальный итог","at":300}]},
            {"id":"B","messages":[{"role":"assistant","text":"Старый ответ","at":100},
                {"role":"assistant","text":"Новый ответ","at":200}]},
            {"id":"C","messages":[{"role":"assistant","text":"Давний итог","at":50}]},
            {"id":"D","messages":[{"role":"assistant","text":"Текущая задача","at":400}]}
        ]);
        db.write(data.clone()).unwrap();
        let mut changed = data.clone();
        changed["projects"][0]["tasks"][1]["outdated"] = json!({"assistant:0":{"at":500}});
        db.write(changed).unwrap();
        db.write(data.clone()).unwrap();
        data["projects"][0]["tasks"][2]["title"] = json!("Переименованная задача");
        db.write(data).unwrap();
        let recent = db
            .recall("/a", "На чём остановились?", Some("D"), 6)
            .unwrap();
        assert_eq!(recent["recent"], true);
        let hits: Vec<_> = array(&recent["hits"])
            .iter()
            .map(|h| text(&h["excerpt"]))
            .collect();
        assert_eq!(hits, ["Актуальный итог", "Новый ответ", "Давний итог"]);
    }

    #[test]
    fn vague_continuation_can_find_last_project_outcomes() {
        let db = database();
        db.write(sample()).unwrap();
        let recent = db
            .recall("/a", "На чём остановились?", Some("BS-002"), 6)
            .unwrap();
        assert_eq!(recent["recent"], true);
        assert_eq!(recent["hits"][0]["task"], "BS-001");
        assert_eq!(recent["hits"][0]["kind"], "assistant");
        assert_eq!(
            db.recall("/a", "продолжим", Some("BS-001"), 6).unwrap()["count"],
            0
        );
    }

    #[test]
    fn remembers_early_chats_and_pages_an_original_at_unicode_boundaries() {
        let db = database();
        let mut data = sample();
        let long = format!("{}Маршрутизация 🚀", "шаг ".repeat(1760));
        data["projects"][0]["tasks"]=json!((0..400).map(|id|{
            json!({"id":format!("BS-{id:04}"),"messages":[{"role":"assistant","text":if id==399 {long.as_str()}else{"Короткий ответ"}}]})
        }).collect::<Vec<_>>());
        db.write(data).unwrap();
        let many = db.recall("/a", "Короткие", None, 4).unwrap();
        assert_eq!(many["count"], 399);
        assert_eq!(many["next"], 4);
        let last = db.recall_page("/a", "Короткие", None, 4, 396).unwrap();
        assert_eq!(last["hits"].as_array().unwrap().len(), 3);
        assert!(last["next"].is_null());
        assert_eq!(many["hits"].as_array().unwrap().len(), 4);
        let found = db
            .recall("/a", "маршрутизации", Some("BS-0000"), 4)
            .unwrap();
        let excerpt = found["hits"][0]["excerpt"].as_str().unwrap();
        assert!(excerpt.contains("Маршрутизация"));
        assert!(excerpt.chars().count() <= 420);
        let mut joined = String::new();
        let mut offset = 0;
        loop {
            let item = db
                .memory_detail("/a", "BS-0399", 0, "assistant", offset)
                .unwrap();
            let page = item["text"].as_str().unwrap();
            assert!(page.chars().count() <= 3500);
            joined.push_str(page);
            let Some(next) = item["next"].as_u64() else {
                break;
            };
            offset = next as usize;
        }
        assert_eq!(joined, long);
        assert!(db
            .memory_detail("/a", "BS-0399", 0, "assistant", usize::MAX)
            .is_err());
    }
}
