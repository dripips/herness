//! Read a local Codex transcript into a new Herness task. No resume, model calls,
//! rollout paths, shell commands or tool payloads cross the import boundary.
use super::Server;
use crate::store::sensitive;
use serde_json::{json, Value};
use std::path::{Component, Path};
use std::sync::atomic::AtomicBool;

const LIST_LIMIT: usize = 40;
const MAX_MESSAGES: usize = 2_000;
const MAX_BYTES: usize = 2 * 1024 * 1024;
const INVALID: &str = "Codex вернул неподдерживаемый формат чата. Проверь версию CLI.";
const WRONG_CHAT: &str = "Чат недоступен для этой папки. Обнови список.";
const TOO_BIG: &str = "Чат слишком большой для импорта. Лимит — 2 000 сообщений и 2 МиБ текста. Ничего не импортировано.";
const UNAVAILABLE: &str =
    "Не удалось открыть историю Codex. Проверь установку CLI и вход через ChatGPT.";

// The database root was selected and canonicalized by Herness. Never canonicalize
// paths supplied by the list response: even probing an unrelated UNC path is unwanted.
#[cfg(windows)]
fn normalized(path: &str) -> String {
    let path = path.replace('/', "\\");
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{share}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(&path).to_string()
    }
}
#[cfg(not(windows))]
fn normalized(path: &str) -> String {
    path.to_owned()
}

fn valid_root(path: &str) -> bool {
    let p = Path::new(path);
    p.is_absolute()
        && !path.contains('\0')
        && !p.components().any(|c| matches!(c, Component::ParentDir))
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn scoped_id<'a>(cwd: &str, t: &'a Value) -> Option<&'a str> {
    let path = normalized(t["cwd"].as_str()?);
    if !valid_root(&path) || Path::new(&path) != Path::new(&normalized(cwd)) {
        return None;
    }
    if t["ephemeral"] == true
        || !t["parentThreadId"].is_null()
        || !t["attachedToThreadId"].is_null()
        || t["originator"] == "herness"
        || !matches!(t["source"].as_str(), Some("cli" | "vscode" | "appServer"))
    {
        return None;
    }
    t["id"].as_str().filter(|id| valid_id(id))
}

fn input_text(s: &str) -> Option<&str> {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if trimmed.starts_with("# Context from my IDE setup:") {
        return trimmed
            .split_once("## My request for Codex:")
            .and_then(|(_, request)| {
                let request = request.trim();
                (!request.is_empty()).then_some(request)
            });
    }
    if [
        "# AGENTS.md instructions",
        "<environment_context>",
        "<instructions>",
        "<system>",
        "<developer>",
        "<permissions instructions>",
        "<turn_aborted>",
        "<user_instructions>",
        "<subagent_notification>",
        "<send_user_message_question_reply>",
        "<skill>",
    ]
    .iter()
    .any(|prefix| trimmed.starts_with(prefix))
    {
        return None;
    }
    Some(s)
}

fn title(t: &Value) -> String {
    ["name", "preview"]
        .iter()
        .filter_map(|field| t[*field].as_str())
        .filter_map(input_text)
        .find(|s| !sensitive(s))
        .map(|s| {
            s.split_whitespace()
                .take(60)
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(120)
                .collect()
        })
        .unwrap_or_else(|| "Чат Codex".to_owned())
}

fn cursor_ok(cursor: &str) -> bool {
    !cursor.is_empty() && cursor.len() <= 4096 && !cursor.chars().any(char::is_control)
}
fn next(reply: &Value, prev: Option<&str>) -> Result<Option<String>, String> {
    match &reply["nextCursor"] {
        Value::Null => Ok(None),
        Value::String(s) if cursor_ok(s) && Some(s.as_str()) != prev => Ok(Some(s.clone())),
        _ => Err(INVALID.into()),
    }
}

fn listing(cwd: &str, reply: &Value, prev: Option<&str>) -> Result<Value, String> {
    let data = reply["data"].as_array().ok_or(INVALID)?;
    if data.len() > LIST_LIMIT {
        return Err(INVALID.into());
    }
    let items: Vec<_> = data
        .iter()
        .filter_map(|t| {
            let id = scoped_id(cwd, t)?;
            let updated = t["updatedAt"]
                .as_i64()
                .filter(|n| (0..=253402300799).contains(n))?;
            Some(json!({"id":id,"title":title(t),"updated":updated}))
        })
        .collect();
    Ok(json!({"items":items,"cursor":next(reply,prev)?}))
}

pub fn list(cwd: &str, cursor: Option<String>, archived: bool) -> Result<Value, String> {
    if !valid_root(cwd) || cursor.as_deref().is_some_and(|s| !cursor_ok(s)) {
        return Err(INVALID.into());
    }
    let flag = AtomicBool::new(false);
    let mut sink = |_: Value| {};
    let mut server = Server::open(&flag, &mut sink).map_err(|_| UNAVAILABLE)?;
    let plain = normalized(cwd);
    let filter = if plain == cwd {
        json!(cwd)
    } else {
        json!([cwd, plain])
    };
    let params = json!({
        "cwd":filter, "cursor":cursor, "archived":archived,
        "currentAccountOnly":true, "useStateDbOnly":true,
        "sortKey":"updated_at","sortDirection":"desc","limit":LIST_LIMIT,
        "sourceKinds":["cli","vscode","appServer"]
    });
    let reply = server
        .call("thread/list", params)
        .map_err(|_| UNAVAILABLE)?;
    listing(cwd, &reply, cursor.as_deref())
}

#[derive(Default)]
struct Transcript {
    messages: Vec<Value>,
    skipped: usize,
    bytes: usize,
}
impl Transcript {
    fn push(&mut self, role: &str, text: &str, time: Option<i64>) -> Result<(), String> {
        if text.trim().is_empty() || text.contains('\0') || sensitive(text) {
            self.skipped += 1;
            return Ok(());
        }
        self.bytes += text.len();
        if self.bytes > MAX_BYTES || self.messages.len() >= MAX_MESSAGES {
            return Err(TOO_BIG.into());
        }
        let time = time
            .filter(|n| (0..=253402300799).contains(n))
            .map(|n| n.to_string())
            .unwrap_or_default();
        self.messages
            .push(json!({"role":role,"text":text,"time":time}));
        Ok(())
    }

    fn extend(&mut self, turns: &Value) -> Result<(), String> {
        for turn in turns.as_array().ok_or(INVALID)? {
            if !turn["itemsView"].is_null() && turn["itemsView"] != "full" {
                return Err("Codex вернул неполную историю. Импорт отменён.".into());
            }
            let items = turn["items"].as_array().ok_or(INVALID)?;
            for (i, item) in items.iter().enumerate() {
                match item["type"].as_str() {
                    Some("userMessage") => {
                        let parts = item["content"].as_array().ok_or(INVALID)?;
                        let mut text = String::new();
                        for part in parts.iter().filter(|p| p["type"] == "text") {
                            let Some(s) = part["text"].as_str().and_then(input_text) else {
                                continue;
                            };
                            if !text.is_empty() {
                                text.push('\n')
                            }
                            if text.len() + s.len() > MAX_BYTES {
                                return Err(TOO_BIG.into());
                            }
                            text.push_str(s);
                        }
                        let time = item["startedAtMs"]
                            .as_i64()
                            .map(|n| n / 1000)
                            .or_else(|| turn["startedAt"].as_i64());
                        self.push("user", &text, time)?;
                    }
                    Some("agentMessage") if turn["status"] == "completed" => {
                        // Older CLI versions didn't set phase. Keep only the terminal
                        // item in that case, never commentary, partial or async output.
                        if item["phase"] != "final_answer"
                            && !(item["phase"].is_null() && i + 1 == items.len())
                        {
                            continue;
                        }
                        if item["moderation"]["moderated"] == true
                            || !item["delivery"].is_null()
                            || item["questions"].as_array().is_some_and(|q| !q.is_empty())
                        {
                            self.skipped += 1;
                            continue;
                        }
                        let time = item["completedAtMs"]
                            .as_i64()
                            .map(|n| n / 1000)
                            .or_else(|| turn["completedAt"].as_i64());
                        self.push("assistant", item["text"].as_str().ok_or(INVALID)?, time)?;
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

fn transcript(
    cwd: &str,
    id: &str,
    mut call: impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<Value, String> {
    if !valid_root(cwd) || !valid_id(id) {
        return Err(WRONG_CHAT.into());
    }
    // Check metadata for the exact ID and root before hydrating any history.
    let metadata = call("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    let t = &metadata["thread"];
    if scoped_id(cwd, t) != Some(id) {
        return Err(WRONG_CHAT.into());
    }
    let mut log = Transcript::default();
    if t["historyMode"] == "paginated" {
        let mut cursor = None::<String>;
        let mut pages = 0;
        loop {
            if pages >= 200 {
                return Err("Чат содержит слишком много страниц. Импорт отменён.".into());
            }
            let page = call(
                "thread/turns/list",
                json!({
                    "threadId":id,"cursor":cursor,"sortDirection":"asc","limit":10,
                    "itemsView":"full","deferImages":true
                }),
            )?;
            log.extend(&page["data"])?;
            cursor = next(&page, cursor.as_deref())?;
            if cursor.is_none() {
                break;
            }
            pages += 1;
        }
    } else {
        let reply = call("thread/read", json!({"threadId":id,"includeTurns":true}))?;
        let hydrated = &reply["thread"];
        if scoped_id(cwd, hydrated) != Some(id) {
            return Err(WRONG_CHAT.into());
        }
        log.extend(&hydrated["turns"])?;
    }
    if log.messages.is_empty() {
        return Err("В чате нет доступных текстовых сообщений. Служебные и чувствительные данные пропускаются.".into());
    }
    Ok(json!({"id":id,"title":title(t),"messages":log.messages,"skipped":log.skipped}))
}

pub fn read(cwd: &str, id: &str) -> Result<Value, String> {
    if !valid_root(cwd) || !valid_id(id) {
        return Err(WRONG_CHAT.into());
    }
    let flag = AtomicBool::new(false);
    let mut sink = |_: Value| {};
    let mut server = Server::open(&flag, &mut sink).map_err(|_| UNAVAILABLE)?;
    transcript(cwd, id, |method, params| {
        server.call(method, params).map_err(|_| {
            "Не удалось прочитать чат. Обнови список и проверь версию Codex CLI.".into()
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    const ROOT: &str = r"C:\work";
    #[cfg(not(windows))]
    const ROOT: &str = "/work";
    const ID: &str = "01945122-c37a-7111-a333-0123456789ab";

    fn chat() -> Value {
        json!({"id":ID,"cwd":ROOT,"name":"Сборка","updatedAt":1234567890,"source":"cli",
            "path":"never-forward-a-path","preview":"never-forward-a-preview","turns":[]})
    }

    #[test]
    fn list_observes_scope_and_returns_only_public_metadata() {
        let mut data = vec![chat()];
        for path in [
            format!("{ROOT}-other"),
            format!("{ROOT}/child"),
            format!("{ROOT}/../work"),
            "relative".into(),
        ] {
            let mut other = chat();
            other["cwd"] = json!(path);
            other["name"] = json!("foreign");
            data.push(other);
        }
        let mut agent = chat();
        agent["source"] = json!({"subAgent":"review"});
        data.push(agent);
        let reply = json!({"data":data,"nextCursor":"page2"});
        assert_eq!(
            listing(ROOT, &reply, None).unwrap(),
            json!({
                "items":[{"id":ID,"title":"Сборка","updated":1234567890}],"cursor":"page2"
            })
        );
        assert!(listing(ROOT, &reply, Some("page2")).is_err());
    }

    #[test]
    fn checks_root_and_id_before_history_and_again_after_read() {
        assert!(transcript(ROOT, "../dir", |_, _| panic!("path was accepted")).is_err());
        let mut calls = 0;
        let denied = transcript(ROOT, ID, |method, p| {
            calls += 1;
            assert_eq!(method, "thread/read");
            assert_eq!(p["includeTurns"], false);
            let mut t = chat();
            t["cwd"] = json!(format!("{ROOT}-elsewhere"));
            Ok(json!({"thread":t}))
        });
        assert_eq!(denied.unwrap_err(), WRONG_CHAT);
        assert_eq!(calls, 1);
        let switched = transcript(ROOT, ID, |_, p| {
            let mut t = chat();
            if p["includeTurns"] == true {
                t["id"] = json!("01945122-c37a-7111-a333-0123456789ac")
            }
            Ok(json!({"thread":t}))
        });
        assert_eq!(switched.unwrap_err(), WRONG_CHAT);
    }

    #[test]
    fn only_user_text_and_terminal_answers_survive_legacy_import() {
        let result=transcript(ROOT,ID,|method,p|{
            assert_eq!(method,"thread/read");
            let mut t=chat();
            t["name"]=json!("Authorization: private-value");
            t["preview"]=json!("# AGENTS.md instructions");
            if p["includeTurns"]==true{
                t["turns"]=json!([{"status":"completed","startedAt":1,"completedAt":2,"items":[
                    {"type":"userMessage","content":[{"type":"text","text":"# AGENTS.md instructions\nhidden"}]},
                    {"type":"userMessage","content":[{"type":"text","text":"Проверь сборку"},{"type":"localImage","path":"hidden"}]},
                    {"type":"agentMessage","phase":"commentary","text":"hidden"},
                    {"type":"commandExecution","command":"hidden"},
                    {"type":"reasoning","text":"hidden"},
                    {"type":"agentMessage","phase":"partial_answer","text":"hidden"},
                    {"type":"agentMessage","phase":"final_answer","text":"Готово"}
                ]},{"status":"completed","items":[
                    {"type":"userMessage","content":[{"type":"text","text":"API_KEY=hidden"}]},
                    {"type":"agentMessage","text":"hidden"},
                    {"type":"agentMessage","text":"Старый ответ"}
                ]},{"status":"interrupted","items":[{"type":"agentMessage","text":"hidden"}]}]);
            }
            Ok(json!({"thread":t}))
        }).unwrap();
        assert_eq!(
            result,
            json!({"id":ID,"title":"Чат Codex","messages":[
            {"role":"user","text":"Проверь сборку","time":"1"},
            {"role":"assistant","text":"Готово","time":"2"},
            {"role":"assistant","text":"Старый ответ","time":""}
        ],"skipped":2})
        );
    }

    #[test]
    fn reads_paginated_history_chronologically() {
        let mut calls = 0;
        let result=transcript(ROOT,ID,|method,p|{
            calls+=1;
            assert_eq!(p["threadId"],ID);
            if calls==1 {
                assert_eq!(method,"thread/read");
                let mut t=chat();
                t["historyMode"]=json!("paginated");
                return Ok(json!({"thread":t}));
            }
            assert_eq!(method,"thread/turns/list");
            assert_eq!(p["sortDirection"],"asc");
            assert_eq!(p["itemsView"],"full");
            assert_eq!(p["cursor"],if calls==2 {Value::Null}else{json!("next")});
            let next=if calls==2 {json!("next")}else{Value::Null};
            Ok(json!({"data":[{"status":"completed","itemsView":"full","items":[
                {"type":"agentMessage","phase":"final_answer","text":format!("page {calls}"),"completedAtMs":123456}
            ]}],"nextCursor":next}))
        }).unwrap();
        assert_eq!(calls, 3);
        assert_eq!(result["messages"][0]["time"], "123");
        assert_eq!(result["messages"][0]["text"], "page 2");
        assert_eq!(result["messages"][1]["text"], "page 3");
    }

    #[test]
    fn oversized_and_partial_results_are_explicit_errors() {
        let mut transcript = Transcript {
            bytes: MAX_BYTES,
            ..Default::default()
        };
        assert_eq!(transcript.push("user", "large", None).unwrap_err(), TOO_BIG);
        assert!(transcript
            .extend(&json!([{"itemsView":"summary","items":[]}]))
            .is_err());
    }
}
