//! Outstanding request_user_input prompts exist only for this process and turn.
//! Never forward raw JSON-RPC requests or use a user answer as an approval.
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{Receiver, TryRecvError};

pub(super) const METHOD: &str = "item/tool/requestUserInput";

#[derive(serde::Deserialize, serde::Serialize)]
struct Choice {
    label: String,
    description: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    id: String,
    header: String,
    question: String,
    #[serde(default)]
    is_other: bool,
    #[serde(default, skip_serializing)]
    is_secret: bool,
    options: Vec<Choice>,
}

fn parse_questions(params: &Value) -> Option<Vec<Question>> {
    let source = params["questions"].as_array()?;
    if source.is_empty() || source.len() > 16 {
        return None;
    }
    let mut list = Vec::new();
    let mut ids = HashSet::new();
    for item in source {
        // Reject the whole batch before publishing anything, including headers.
        if item.get("isSecret").is_some_and(|flag| flag != false) {
            return None;
        }
        let mut item = item.clone();
        if !item.is_object() {
            return None;
        }
        if item["options"].is_null() || item["options"] == false {
            item["options"] = json!([]);
        }
        let q: Question = serde_json::from_value(item).ok()?;
        if q.is_secret
            || !super::presentable(&q.id)
            || matches!(q.id.as_str(), "constructor" | "prototype" | "__proto__")
            || !ids.insert(q.id.clone())
            || !super::presentable(&q.question)
            || q.options.iter().any(|o| !super::presentable(&o.label))
        {
            return None;
        }
        // Some connector confirmations travel over the same method. They are
        // not product questions, even if a corresponding MCP item was omitted.
        let has_choice = |name: &str| {
            q.options
                .iter()
                .any(|o| o.label.trim().eq_ignore_ascii_case(name))
        };
        if (has_choice("accept") || has_choice("approve") || has_choice("allow"))
            && (has_choice("decline") || has_choice("deny") || has_choice("cancel"))
        {
            return None;
        }
        list.push(q);
    }
    Some(list)
}

struct Pending {
    request_id: Value,
    questions: Vec<Question>,
}

impl Pending {
    fn response(&self, input: &Value) -> Option<Value> {
        if input["decline"] == true {
            return Some(super::denial(&self.request_id, METHOD));
        }
        let answers = input["answers"].as_object()?;
        if answers.len() != self.questions.len() {
            return None;
        }
        let mut mapped = serde_json::Map::new();
        for q in &self.questions {
            let text = answers.get(&q.id)?.as_str()?;
            if text.trim().is_empty()
                || text.len() > 32_768
                || (!q.is_other
                    && !q.options.is_empty()
                    && !q.options.iter().any(|option| option.label == text))
            {
                return None;
            }
            mapped.insert(q.id.clone(), json!({"answers":[text]}));
        }
        Some(json!({"id":self.request_id,"result":{"answers":mapped}}))
    }
}

pub(super) struct Questions {
    thread: String,
    turn: String,
    answers: Receiver<Value>,
    seq: u64,
    pending: HashMap<String, Pending>,
    privileged_items: HashSet<String>,
}

impl Questions {
    pub(super) fn new(thread: &str, turn: &str, answers: Receiver<Value>) -> Self {
        Self {
            thread: thread.into(),
            turn: turn.into(),
            answers,
            seq: 0,
            pending: HashMap::new(),
            privileged_items: HashSet::new(),
        }
    }

    fn matches(&self, p: &Value) -> bool {
        p["threadId"] == self.thread && p["turnId"] == self.turn
    }

    pub(super) fn observe(&mut self, msg: &Value, sink: &mut dyn FnMut(Value)) {
        let p = &msg["params"];
        if msg["method"] == "serverRequest/resolved" && p["threadId"] == self.thread {
            self.pending.retain(|key, request| {
                if request.request_id != p["requestId"] {
                    return true;
                }
                sink(json!({"kind":"resolved","key":key}));
                false
            });
        }
        if msg["method"] == "item/started" && self.matches(p) {
            let item = &p["item"];
            if matches!(
                item["type"].as_str(),
                Some("mcpToolCall" | "dynamicToolCall" | "commandExecution" | "fileChange")
            ) {
                if let Some(id) = item["id"].as_str() {
                    self.privileged_items.insert(id.into());
                }
            }
        }
    }

    // Register the challenge nonblockingly, even when Codex marks it blocking.
    // While waiting for the user the pipe must still drain events and cancellations.
    pub(super) fn register(&mut self, msg: &Value, sink: &mut dyn FnMut(Value)) -> bool {
        let p = &msg["params"];
        let id = &msg["id"];
        if msg["method"] != METHOD
            || !self.matches(p)
            || !(id.is_i64() || id.is_string())
            || p["itemId"]
                .as_str()
                .is_none_or(|item| item.is_empty() || self.privileged_items.contains(item))
        {
            return false;
        }
        if self
            .pending
            .values()
            .any(|request| request.request_id == *id)
        {
            return true; // replay of the same RPC
        }
        let Some(questions) = parse_questions(p) else {
            return false;
        };
        self.seq += 1;
        let key = format!("q{}", self.seq);
        let event = json!({"kind":"question","key":key,"questions":questions});
        self.pending.insert(
            key,
            Pending {
                request_id: id.clone(),
                questions,
            },
        );
        sink(event);
        true
    }

    pub(super) fn poll(&mut self, sink: &mut dyn FnMut(Value)) -> Option<Value> {
        if self.pending.is_empty() {
            return None;
        }
        let input = match self.answers.try_recv() {
            Ok(msg) => msg,
            Err(TryRecvError::Disconnected) => {
                json!({"key":self.pending.keys().next()?,"decline":true})
            }
            Err(TryRecvError::Empty) => return None,
        };
        let key = input["key"].as_str()?;
        let req = self.pending.get(key)?;
        let Some(response) = req.response(&input) else {
            sink(
                json!({"kind":"answerError","key":key,"text":"Укажите ответ на каждый вопрос. Для закрытых вопросов выберите вариант из списка."}),
            );
            return None;
        };
        self.pending.remove(key);
        sink(json!({"kind":"resolved","key":key}));
        Some(response)
    }

    pub(super) fn close(&mut self, sink: &mut dyn FnMut(Value)) {
        for (key, _) in self.pending.drain() {
            sink(json!({"kind":"resolved","key":key}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn sample() -> Value {
        json!({"method":METHOD,"id":"rpc-a","params":{
            "threadId":"t","turnId":"n","itemId":"i","isBlocking":true,
            "questions":[
                {"id":"style","header":"Стиль","question":"Выберите стиль","options":[
                    {"label":"Классика","description":"Обычный интерфейс","extra":"hidden"}
                ],"internal":"hidden"},
                {"id":"note","header":"Подробности","question":"Что учесть?","options":null}
            ]
        }})
    }

    #[test]
    fn question_and_single_use_answer() {
        let (tx, rx) = mpsc::channel();
        let mut inbox = Questions::new("t", "n", rx);
        let mut events = Vec::new();
        assert!(inbox.register(&sample(), &mut |e| events.push(e)));
        let event = &events[0];
        let key = event["key"].clone();
        assert_eq!(event["kind"], "question");
        assert_eq!(event["questions"][1]["options"], json!([]));
        assert!(!event.to_string().contains("hidden"));
        assert!(!event.to_string().contains("rpc-a"));
        let answer = json!({"key":key,"answers":{"style":"Классика","note":"Мобильный экран"}});
        tx.send(answer.clone()).unwrap();
        let response = inbox.poll(&mut |e| events.push(e)).unwrap();
        assert_eq!(
            response,
            json!({"id":"rpc-a","result":{"answers":{
                "style":{"answers":["Классика"]},"note":{"answers":["Мобильный экран"]}
            }}})
        );
        assert_eq!(events[1], json!({"kind":"resolved","key":key}));
        tx.send(answer).unwrap();
        assert!(inbox.poll(&mut |_| panic!("duplicate response")).is_none());
    }

    #[test]
    fn mismatches_secret_and_approval_never_reach_the_ui() {
        let (_, rx) = mpsc::channel();
        let mut q = Questions::new("t", "n", rx);
        let mut unexpected = |_| panic!("sensitive data in UI");
        for (path, value) in [
            ("/params/threadId", json!("child")),
            ("/params/turnId", json!("older")),
            ("/params/questions/1/id", json!("style")),
            ("/method", json!("item/commandExecution/requestApproval")),
            (
                "/params/questions/0/options",
                json!([
                    {"label":"Accept","description":""},
                    {"label":"Decline","description":""}
                ]),
            ),
        ] {
            let mut req = sample();
            *req.pointer_mut(path).unwrap() = value;
            assert!(!q.register(&req, &mut unexpected));
        }
        let mut secret = sample();
        secret["params"]["questions"][1]["isSecret"] = json!(true);
        assert!(!q.register(&secret, &mut unexpected));
        q.observe(
            &json!({"method":"item/started","params":{
                "turnId":"n","threadId":"t","item":{"type":"mcpToolCall","id":"i"}
            }}),
            &mut unexpected,
        );
        assert!(!q.register(&sample(), &mut unexpected));
        assert!(q.pending.is_empty());
    }

    #[test]
    fn invalid_answers_can_be_corrected_or_declined() {
        let (tx, rx) = mpsc::channel();
        let mut q = Questions::new("t", "n", rx);
        let mut key = Value::Null;
        q.register(&sample(), &mut |e| key = e["key"].clone());
        tx.send(json!({"key":key,"answers":{"style":"Unknown","note":"etc"}}))
            .unwrap();
        assert!(q
            .poll(&mut |e| assert_eq!(e["kind"], "answerError"))
            .is_none());
        tx.send(json!({"key":key,"decline":true})).unwrap();
        assert_eq!(
            q.poll(&mut |_| {}),
            Some(json!({"id":"rpc-a","result":{"answers":{}}}))
        );
    }

    #[test]
    fn nonblocking_prompt_and_server_resolution() {
        let (tx, rx) = mpsc::channel();
        let mut q = Questions::new("t", "n", rx);
        let mut req = sample();
        req["params"]["isBlocking"] = json!(false);
        req["params"]["questions"][0]["isOther"] = json!(true);
        req["params"]["questions"][1]["options"] = json!(false);
        let mut events = Vec::new();
        assert!(q.register(&req, &mut |e| events.push(e)));
        req["id"] = json!(1);
        assert!(q.register(&req, &mut |e| events.push(e)));
        let k1 = events[0]["key"].clone();
        let k2 = events[1]["key"].clone();
        assert_ne!(k1, k2);
        q.observe(&json!({"method":"serverRequest/resolved","params":{"threadId":"t","requestId":"rpc-a"}}),&mut |e|events.push(e));
        assert_eq!(events[2], json!({"kind":"resolved","key":k1}));
        tx.send(json!({"key":k1,"decline":true})).unwrap();
        assert!(q.poll(&mut |_| panic!("expired request")).is_none());
        tx.send(json!({"key":k2,"answers":{"style":"Другой вариант","note":"Описание"}}))
            .unwrap();
        let response = q.poll(&mut |e| events.push(e)).unwrap();
        assert_eq!(response["id"], 1);
        assert_eq!(
            response["result"]["answers"]["style"]["answers"][0],
            "Другой вариант"
        );
        assert!(q.pending.is_empty());
    }

    #[test]
    fn unanswered_prompt_is_cleared_on_interruption() {
        let (tx, rx) = mpsc::channel();
        let mut q = Questions::new("t", "n", rx);
        let mut events = Vec::new();
        assert!(q.register(&sample(), &mut |e| events.push(e)));
        assert!(q.poll(&mut |_| panic!("no answer yet")).is_none());
        let key = events[0]["key"].clone();
        q.close(&mut |e| events.push(e));
        assert_eq!(events[1], json!({"kind":"resolved","key":key}));
        assert!(q.pending.is_empty());
        tx.send(json!({"key":key,"decline":true})).unwrap();
        assert!(q.poll(&mut |_| panic!("late answer")).is_none());
    }
}
