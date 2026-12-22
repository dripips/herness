//! Exercise the real child process pipes without touching the installed Codex CLI.
use super::*;
use std::cell::Cell;

thread_local! {
    static FAKE_NEXT: Cell<Option<&'static str>> = const { Cell::new(None) };
    static FAKE_ONLY: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn command() -> Option<Command> {
    let next = FAKE_NEXT.take();
    assert!(
        next.is_some() || !FAKE_ONLY.get(),
        "unexpected second process in stdio test"
    );
    next.map(|scenario| {
        FAKE_ONLY.set(true);
        // Isolated Python stdlib only. No project imports, environment edits or fixture files.
        let mut command = Command::new("python3");
        let (auth, scenario) = match scenario.strip_prefix("# history-only\n") {
            Some(rest) => ("False", rest),
            None => ("True", scenario),
        };
        command
            .args(["-I", "-S", "-u", "-c"])
            .arg(format!("expect_auth={auth}\n{SERVER}\n{scenario}"));
        command
    })
}

const SERVER: &str = r#"
import json, signal, sys

signal.alarm(10)
assert sys.argv[1:] == ["app-server", "--stdio"]

def read(method=None):
    msg = json.loads(input())
    if method:
        assert msg["method"] == method
    return msg

def send(**msg):
    print(json.dumps(msg))

def reply(request, **result):
    send(id=request["id"], result=result)

reply(read("initialize"), userAgent="local-test")
read("initialized")
if expect_auth:
    reply(read("account/read"), account={"type":"chatgpt"})

def start_chat(resume=False):
    request = read("thread/resume" if resume else "thread/start")
    if resume:
        assert request["params"]["threadId"] == "local"
    reply(request,thread={"id":"local"},modelProvider="openai",sandbox={"type":"readOnly"},
          approvalPolicy="never",approvalsReviewer="user")

def complete(n, streamed=False, terminals=None):
    turn = read("turn/start")
    t = turn["params"]
    assert t["threadId"] == "local" and t["input"] == [dict(type="text",text=n)]
    assert t["approvalPolicy"] == "never" and t["sandboxPolicy"] == dict(type="readOnly",networkAccess=False)
    item = dict(type="agentMessage",id=n,phase="final_answer",text=n)
    done = dict(id=n,status="completed",items=[item])
    if streamed:
        send(method="account/rateLimits/updated",params=dict(rateLimits=dict(primary=dict(
             usedPercent=40,windowDurationMins=300,accountId="private"))))
        reply(turn,turn=dict(id=n,status="inProgress"))
        send(method="account/rateLimits/updated",params=dict(rateLimits=dict(
             secondary=dict(usedPercent=81),credits=dict(balance="private"))))
        send(method="turn/completed",params=dict(threadId="local",turn=done))
    else:
        reply(turn,turn=done)
    probe=read("thread/backgroundTerminals/list")
    assert probe["params"]["threadId"]=="local"
    reply(probe,data=terminals or [])

def recheck(loaded=True):
    reply(read("account/read"),account=dict(type="chatgpt"))
    reply(read("thread/loaded/list"),data=["local"] if loaded else [])
"#;

const QUESTION: &str = r#"
start = read("thread/start")
p = start["params"]
assert p["config"]["features"]["default_mode_request_user_input"] is True
assert p["dynamicTools"][0]["name"]=="herness_memory"
assert p["modelProvider"] == "openai" and p["model"] == "fake-model"
assert p["approvalPolicy"] == "on-request" and p["approvalsReviewer"] == "user"
assert p["sandbox"] == "workspace-write"
sandbox = dict(type="workspaceWrite", networkAccess=False, writableRoots=[])
reply(start, thread={"id":"local"}, cwd=p["cwd"], model=p["model"], modelProvider="openai",
      sandbox=sandbox, approvalPolicy="on-request", approvalsReviewer="user")
turn = read("turn/start")
t = turn["params"]
assert t["threadId"] == "local" and t["cwd"] == p["cwd"]
assert t["input"] == [{"type":"text","text":"Pick a color"}]
assert t["effort"] == "medium" and t["sandboxPolicy"] == sandbox
scope = dict(threadId="local", turnId="one")

# A request can precede its turn/start response, even reusing the numeric client ID.
question = dict(id="color",header="Color",question="Which color?",isSecret=False,
                options=[dict(label="Blue",description="Cool"),dict(label="Red",description="Warm")])
send(id=turn["id"], method="item/tool/requestUserInput",
     params=dict(**scope,itemId="prompt",isBlocking=True,questions=[question]))
reply(turn, turn=dict(id="one", status="inProgress", items=[]))
assert read() == {"id":turn["id"],"result":{"answers":{"color":{"answers":["Blue"]}}}}
send(method="serverRequest/resolved", params=dict(threadId="local",requestId=turn["id"]))
send(id="memory",method="item/tool/call",params=dict(**scope,callId="m1",tool="herness_memory",arguments=dict(op="search",query="Blue")))
response=read()
assert response["id"]=="memory" and response["result"]["success"]
assert "ColorResult" in response["result"]["contentItems"][0]["text"]

# Regular approvals stay separate and never open a real dialog in test builds.
send(id="approval-id", method="item/commandExecution/requestApproval",
     params=dict(**scope,itemId="cmd",cwd=p["cwd"],command="echo example"))
assert read() == {"id":"approval-id","result":{"decision":"decline"}}
send(method="item/agentMessage/delta", params=dict(**scope,itemId="a",delta="Blue"))
send(method="item/completed", params=dict(**scope,item=dict(
    type="agentMessage",id="a",phase="final_answer",text="Blue.")))
send(method="thread/tokenUsage/updated",params=dict(**scope,tokenUsage={"total":{"totalTokens":15}}))
send(method="turn/completed",params=dict(threadId="local",turn=dict(id="one",status="completed",items=[])))
"#;

#[test]
fn interactive_question_round_trip_over_stdio() {
    let req = Run {
        computer: false,
        memory: true,
        ssh_sudo: vec![],
        project_skills: vec![],
        images: vec![],
        cwd: env::current_dir().unwrap().to_string_lossy().into_owned(),
        model: "fake-model".into(),
        prompt: "Pick a color".into(),
        access: "project".into(),
        effort: "medium".into(),
        thread: None,
    };
    let (tx, rx) = mpsc::sync_channel(2);
    let mut events = Vec::new();
    FAKE_NEXT.set(Some(QUESTION));
    let output = run_interactive(
        req,
        |event| {
            if event["kind"] == "question" {
                let question = &event["questions"][0];
                assert_eq!(question["id"], "color");
                assert_eq!(question["options"][0]["label"], "Blue");
                assert!(question.get("isSecret").is_none());
                assert!(event["key"].is_string());
                tx.try_send(json!({"key":event["key"],"answers":{"color":"Blue"}}))
                    .unwrap();
            }
            events.push(event);
        },
        Arc::new(AtomicBool::new(false)),
        rx,
        None,
        |args| {
            assert_eq!(args["query"], "Blue");
            Ok(json!(["ColorResult"]))
        },
    )
    .unwrap();
    let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        ["thread", "question", "resolved", "status", "approval", "status", "delta"]
    );
    assert_eq!(events[1]["key"], events[2]["key"]);
    assert_eq!(
        events[4],
        json!({"kind":"approval","text":"Требуется локальное подтверждение"})
    );
    assert_eq!(events[6]["text"], "Blue");
    assert_eq!(output, json!({"thread":"local","text":"Blue.","tokens":15}));
}

#[test]
fn live_progress_is_scoped_and_separate_from_the_reply() {
    FAKE_NEXT.set(Some(
        r#"
start = read("thread/start")
reply(start,thread={"id":"local"},modelProvider="openai",sandbox={"type":"readOnly"},
      approvalPolicy="never",approvalsReviewer="user")
reply(read("turn/start"),turn={"id":"one","status":"inProgress"})
scope = dict(threadId="local",turnId="one")
def emit(method, **params):
    send(method=method,params=dict(scope, **params))

emit("turn/plan/updated",plan=[dict(step="Check",status="inProgress")],explanation="ignored")
emit("item/started",item=dict(type="reasoning",id="r"))
emit("item/reasoning/summaryTextDelta",itemId="r",delta="ignored")
emit("item/reasoning/textDelta",itemId="r",delta="ignored")
note = dict(type="agentMessage",id="n",phase="commentary",text="")
emit("item/started",item=note)
emit("item/agentMessage/delta",threadId="child",itemId="n",delta="ignored")
emit("item/agentMessage/delta",turnId="two",itemId="n",delta="ignored")
emit("item/agentMessage/delta",itemId="n",delta="Check")
emit("item/agentMessage/delta",itemId="n",delta="ing.\n")
emit("item/completed",item=dict(note,text="Checking."))
emit("item/agentMessage/delta",itemId="n",delta="ignored")
emit("item/completed",item=dict(type="commandExecution",id="c",command="npm test",
                                exitCode=0,status="completed",aggregatedOutput="ignored"))
answer = dict(type="agentMessage",id="a",phase="final_answer",text="")
emit("item/started",item=answer)
emit("item/agentMessage/delta",itemId="a",delta="Done.")
emit("item/completed",item=dict(answer,text="Done."))
send(method="turn/completed",params=dict(threadId="local",turn=dict(id="one",status="completed")))
"#,
    ));
    let req: Run = serde_json::from_value(json!({
        "cwd":env::current_dir().unwrap(),"prompt":"Check","model":"fake-model",
        "effort":"medium","access":"read"
    }))
    .unwrap();
    let mut events = Vec::new();
    let result = run(req, |v| events.push(v), Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(result["text"], "Done.");
    assert!(!json!(events).to_string().contains("ignored"));
    let kinds: Vec<_> = events.iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds[0], "thread");
    assert_eq!(kinds[1..6], ["activity"; 5]);
    assert_eq!(kinds[6..], ["observation", "status", "delta"]);
    assert_eq!(events[1]["type"], "plan");
    assert_eq!(events[3]["text"], "Checking.");
    assert_eq!(events[4]["type"], "comment");
    assert_eq!(events[4]["state"], "done");
    assert_eq!(events[5]["text"], "npm test");
    assert_eq!(events[8]["text"], "Done.");
}

#[test]
fn inspect_follows_opaque_cursors_and_exports_only_visible_model_capabilities() {
    FAKE_NEXT.set(Some(r#"
first = read("model/list")
assert first["params"] == {"includeHidden":False}
public = dict(id="public",model="provider-v2",displayName="Public 2",description="General work",
              modelSpecialty="coding",hidden=False,isDefault=True,defaultReasoningEffort="medium",
              supportedReasoningEfforts=[dict(reasoningEffort="low",description="private effort text"),
                                         dict(reasoningEffort="medium",description="Regular"),
                                         dict(reasoningEffort="high",description="Hard")],
              inputModalities=["text"],upgrade="private",upgradeInfo={"model":"private alias"},
              availableAccessPrograms={"private":"metadata"},availabilityNux={"message":"private"})
cursor = "opaque +/=:- private"
reply(first, data=[dict(public,id="hidden",hidden=True),public],nextCursor=cursor)
second = read("model/list")
assert second["params"] == {"includeHidden":False,"cursor":cursor}
visible=dict(public,id="vision",model="vision",isDefault=False,displayName="Vision",modelSpecialty=None)
del visible["inputModalities"]
reply(second, data=[public,visible,dict(public,id="also-hidden",hidden=True)],nextCursor=None)
reply(read("account/rateLimits/read"),rateLimits={"primary":{"usedPercent":29}})
"#));
    let result = inspect().unwrap();
    assert_eq!(result["auth"], "chatgpt");
    assert_eq!(result["limits"]["usedPercent"], 29);
    assert_eq!(result["models"], json!(["public", "vision"]));
    let info = result["modelInfo"].as_array().unwrap();
    assert_eq!(info.len(), 2);
    assert_eq!(
        info[0],
        json!({
            "id":"public","model":"provider-v2","displayName":"Public 2","description":"General work",
            "modelSpecialty":"coding","isDefault":true,"defaultReasoningEffort":"medium",
            "supportedReasoningEfforts":["low","medium","high"],"inputModalities":["text"]
        })
    );
    assert_eq!(info[1]["id"], "vision");
    assert_eq!(info[1]["inputModalities"], json!(["text", "image"]));
    assert!(info[1]["modelSpecialty"].is_null());
    assert!(!result.to_string().contains("private"));
}

#[test]
fn inspect_stops_on_a_cursor_cycle_without_echoing_its_value() {
    FAKE_NEXT.set(Some(
        r#"
for cursor in ["private-A","private-B","private-A"]:
    reply(read("model/list"),data=[],nextCursor=cursor)
"#,
    ));
    let error = inspect().unwrap_err();
    assert!(error.contains("повторил"));
    assert!(!error.contains("private"));
}

#[test]
fn sends_ordered_local_images_with_text_only_in_turn_input() {
    FAKE_NEXT.set(Some(r#"
start=read("thread/start")
p=start["params"]
assert "images" not in p and "input" not in p
assert p["sandbox"]=="read-only" and p["approvalPolicy"]=="never"
reply(start,thread={"id":"images"},cwd=p["cwd"],model=p["model"],modelProvider="openai",
      sandbox=dict(type="readOnly",networkAccess=False),approvalPolicy="never",approvalsReviewer="user")
turn=read("turn/start")
assert turn["params"]["threadId"]=="images"
assert turn["params"]["input"]==[
    {"type":"text","text":"Сравни макеты."},
    {"type":"localImage","path":"/app data/первый.png"},
    {"type":"localImage","path":"/app data/second.jpg"}
]
reply(turn,turn=dict(id="one",status="completed",items=[
    dict(id="answer",type="agentMessage",phase="final_answer",text="OK")
]))
"#));
    let req: Run = serde_json::from_value(json!({
        "cwd":env::current_dir().unwrap(),"prompt":"Сравни макеты.",
        "model":"fake-model","effort":"medium","access":"read",
        "images":["/app data/первый.png","/app data/second.jpg"]
    }))
    .unwrap();
    let mut events = Vec::new();
    let output = run(
        req,
        |event| events.push(event),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(output["text"], "OK");
    assert_eq!(events, [json!({"kind":"thread","thread":"images"})]);
}

#[test]
fn computer_is_a_one_turn_tool_and_cannot_resume_or_run_in_other_modes() {
    let request = |access: &str, thread: Value| {
        serde_json::from_value::<Run>(json!({
            "cwd":env::current_dir().unwrap(),"prompt":"Check","model":"fake-model",
            "effort":"medium","access":access,"thread":thread,"computer":true
        }))
        .unwrap()
    };
    let run_one = |req| run(req, |_| {}, Arc::new(AtomicBool::new(false)));
    for req in [
        request("read", Value::Null),
        request("full", Value::Null),
        request("project", json!("old")),
    ] {
        assert!(run_one(req).unwrap_err().contains("отдельная сессия"));
    }
    FAKE_NEXT.set(Some(
        r#"
start = read("thread/start")
assert start["params"]["ephemeral"] is True
assert [t["name"] for t in start["params"]["dynamicTools"]] == ["herness_computer"]
reply(start,thread={"id":"local"},modelProvider="openai",
    sandbox=dict(type="workspaceWrite", networkAccess=False, writableRoots=[]),
    approvalPolicy="on-request",approvalsReviewer="user")
reply(read("turn/start"),turn={"id":"one","status":"inProgress"})
for i,t in enumerate(["wrong","one","one"]):
    send(id=i+53,method="item/tool/call",params=dict(threadId="local",turnId=t,callId="c"+str(i),
        tool="herness_computer",arguments={"op":"snapshot"}))
    assert read()["result"]["success"] is False
send(method="turn/completed",params=dict(threadId="local",turn=dict(id="one",status="completed",
    items=[dict(id="a",type="agentMessage",phase="final_answer",text="Stopped.")])) )
"#,
    ));
    let mut events = Vec::new();
    let result = run(
        request("project", Value::Null),
        |e| events.push(e),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    assert_eq!(result["text"], "Stopped.");
    assert_eq!(
        events
            .iter()
            .filter(|v| v["kind"] == "activity" && v["state"] == "running")
            .count(),
        1
    );
    assert!(!json!(events).to_string().contains("imageUrl"));
}

#[test]
fn ready_process_rechecks_account_and_discards_exited_child() {
    // The test only works if inspection and the turn share the same child.
    FAKE_NEXT.set(Some(
        r#"
reply(read("model/list"),data=[dict(id="light")],nextCursor=None)
reply(read("account/rateLimits/read"),rateLimits={"primary":{"usedPercent":29}})
reply(read("account/read"),account={"type":"chatgpt"})
start=read("thread/start")
assert start["params"]["model"]=="light"
reply(start,thread={"id":"local"},modelProvider="openai",sandbox={"type":"readOnly"},
      approvalPolicy="never",approvalsReviewer="user")
reply(read("turn/start"),turn={"id":"one","status":"completed","items":[
    dict(id="test",type="agentMessage",phase="final_answer",text="first and only turn")]})
"#,
    ));
    let pool = Prepared::default();
    let result = inspect_for(Some(&pool)).unwrap();
    assert_eq!(result["models"], json!(["light"]));
    // If handoff fails, do not attempt a real Codex call.
    FAKE_NEXT.set(Some("raise SystemExit(1)"));
    let req: Run =
        serde_json::from_value(json!({"cwd":env::current_dir().unwrap(),"prompt":"test",
        "model":"light","effort":"medium","access":"read"}))
        .unwrap();
    let out = run_interactive(
        req,
        |_| {},
        Arc::new(AtomicBool::new(false)),
        mpsc::channel().1,
        Some((&pool, "task")),
        |_| unreachable!(),
    )
    .unwrap();
    assert_eq!(out["text"], "first and only turn");
    assert!(pool.take(Some(("task", &chat("two")))).is_none());
    assert!(FAKE_NEXT.take().is_some());
}

#[test]
fn ready_process_cannot_skip_a_changed_login() {
    FAKE_NEXT.set(Some(
        r#"
reply(read("model/list"),data=[dict(id="light")],nextCursor=None)
reply(read("account/rateLimits/read"),rateLimits={})
reply(read("account/read"),account=None)
assert not sys.stdin.read()
"#,
    ));
    let pool = Prepared::default();
    inspect_for(Some(&pool)).unwrap();
    FAKE_NEXT.set(Some("raise SystemExit(1)"));
    let req: Run =
        serde_json::from_value(json!({"cwd":env::current_dir().unwrap(),"prompt":"test",
        "model":"light","effort":"medium","access":"read"}))
        .unwrap();
    let err = run_interactive(
        req,
        |_| panic!("no task may start"),
        Arc::new(AtomicBool::new(false)),
        mpsc::channel().1,
        Some((&pool, "task")),
        |_| unreachable!(),
    )
    .unwrap_err();
    assert!(err.contains("codex login"));
    assert!(pool.take(None).is_none());
    assert!(FAKE_NEXT.take().is_some());
}

fn chat(prompt: &str) -> Run {
    serde_json::from_value(json!({
        "cwd":env::current_dir().unwrap(),"prompt":prompt,"model":"light",
        "effort":"medium","access":"read","thread":(prompt!="one").then_some("local")
    }))
    .unwrap()
}

#[test]
fn sudo_grants_are_rebuilt_on_each_turn_and_never_parked() {
    let pool = Prepared::default();
    for (prompt, granted) in [("one", true), ("two", true), ("three", false)] {
        let mut req = chat(prompt);
        req.access = "full".into();
        if granted {
            req.ssh_sudo = vec!["a".repeat(32)];
        }
        FAKE_NEXT.set(Some(r#"
start = read()
first = start['method'] == 'thread/start'
if first:
    tools = start['params']['dynamicTools']
    assert [t['name'] for t in tools] == ['herness_sudo']
    assert 'a' * 32 not in json.dumps(tools)
else:
    assert start['method'] == 'thread/resume' and start['params']['threadId'] == 'local'
    assert 'dynamicTools' not in start['params']
reply(start, thread=dict(id='local'), modelProvider='openai', sandbox=dict(type='dangerFullAccess'), approvalPolicy='never')
turn = read('turn/start')
name = turn['params']['input'][0]['text']
assert first == (name == 'one')
params = dict(tool='herness_sudo', namespace=None, threadId='local', turnId=name, callId='cmd',
              arguments=dict(id='a'*32, command='pwd'))
send(id='x', method='item/tool/call', params=params)
reply(turn, turn=dict(id=name, status='inProgress'))
answer = read()['result']
assert answer['success'] == (name != 'three')
assert ('fixture-output' in json.dumps(answer)) == (name != 'three')
send(id='y', method='item/tool/call', params=params)
assert read()['result']['success'] is False
item = dict(type='agentMessage', id='answer', phase='final_answer', text='done')
send(method='turn/completed', params=dict(threadId='local',turn=dict(id=name,status='completed',items=[item])))
"#));
        let mut events = Vec::new();
        let mut calls = 0;
        let result = run_with_sudo(
            req,
            |e| events.push(e),
            Arc::new(AtomicBool::new(false)),
            mpsc::channel().1,
            Some((&pool, "task")),
            |_| unreachable!(),
            |id, cmd, _| {
                assert_eq!(id, "a".repeat(32));
                assert_eq!(cmd, "pwd");
                calls += 1;
                Ok("fixture-output".into())
            },
        )
        .unwrap();
        assert_eq!(result["text"], "done");
        assert_eq!(calls, usize::from(granted));
        assert_eq!(events.iter().any(|e| e["kind"] == "status"), granted);
        let log = json!(events).to_string();
        assert!(!log.contains("pwd") && !log.contains("fixture-output"));
        assert!(pool.take(None).is_none());
    }
}

fn run_chat(pool: &Prepared, prompt: &str, reused: bool) -> Result<Value, String> {
    let mut launched = false;
    let result = run_interactive(
        chat(prompt),
        |event| {
            if event["kind"] == "limits" {
                assert!(event["update"]
                    .as_object()
                    .is_some_and(|o| !o.is_empty() && o.values().all(Value::is_number)));
                assert!(!event.to_string().contains("private"));
                return;
            }
            assert_eq!(event["kind"], "thread");
            assert_eq!(event["reused"] == true, reused);
            launched = true;
        },
        Arc::new(AtomicBool::new(false)),
        mpsc::channel().1,
        Some((pool, "task")),
        |_| unreachable!(),
    );
    if result.is_ok() {
        assert!(launched);
    }
    result
}

#[test]
fn three_messages_one_process_one_thread_no_replay() {
    FAKE_NEXT.set(Some(r#"
start_chat()
complete("one",streamed=True)
recheck()
complete("two")
recheck()
# A late item from the old turn must not appear in the current one.
send(method="item/agentMessage/delta",params=dict(threadId="local",turnId="two",itemId="a",delta="old"))
complete("three",streamed=True)
assert not sys.stdin.read()
"#));
    let pool = Prepared::default();
    for n in ["one", "two", "three"] {
        let out = run_chat(&pool, n, n != "one").unwrap();
        assert_eq!(out["text"], n);
        if n == "two" {
            assert!(out.get("limitUpdate").is_none());
        } else {
            assert_eq!(
                out["limitUpdate"],
                json!({"usedPercent":40,"windowDurationMins":300,"secondaryUsedPercent":81})
            );
        }
        assert!(!out.to_string().contains("private"));
    }
    assert!(pool.take(Some(("task", &chat("four")))).unwrap().1);
    assert!(pool.take(Some(("task", &chat("four")))).is_none());
}

#[test]
fn unloaded_chat_resumes_in_fresh_process_before_sending() {
    let pool = Prepared::default();
    FAKE_NEXT.set(Some(
        r#"
start_chat()
complete("one")
recheck(False)
assert not sys.stdin.read()
"#,
    ));
    run_chat(&pool, "one", false).unwrap();
    FAKE_NEXT.set(Some(
        r#"
start_chat(True)
complete("two")
"#,
    ));
    assert_eq!(run_chat(&pool, "two", false).unwrap()["text"], "two");
    assert!(FAKE_NEXT.take().is_none());
}

#[test]
fn failure_after_submission_must_not_retry_or_cache() {
    let pool = Prepared::default();
    FAKE_NEXT.set(Some(
        r#"
start_chat()
complete("one")
recheck()
assert read("turn/start")["params"]["input"][0]["text"]=="two"
raise SystemExit(1)
"#,
    ));
    run_chat(&pool, "one", false).unwrap();
    assert!(run_chat(&pool, "two", true).is_err());
    assert!(pool.take(Some(("task", &chat("three")))).is_none());
}

#[test]
fn disabled_or_changed_account_never_receives_next_prompt() {
    let pool = Prepared::default();
    FAKE_NEXT.set(Some(
        r#"
start_chat()
complete("one")
reply(read("account/read"),account={"type":"chatgpt"},userId="private")
assert not sys.stdin.read()
"#,
    ));
    run_chat(&pool, "one", false).unwrap();
    let error = run_chat(&pool, "two", true).unwrap_err();
    assert!(error.contains("Аккаунт") && !error.contains("private"));
    assert!(pool.take(Some(("task", &chat("three")))).is_none());
}

#[test]
fn never_park_a_chat_with_background_terminals() {
    let pool = Prepared::default();
    FAKE_NEXT.set(Some(
        r#"
start_chat()
complete("one",terminals=[dict(processId="test")])
assert not sys.stdin.read()
"#,
    ));
    assert_eq!(run_chat(&pool, "one", false).unwrap()["text"], "one");
    assert!(pool.take(Some(("task", &chat("two")))).is_none());
}

#[test]
fn stop_interrupts_server_directed_wait_without_starting_another_turn() {
    FAKE_NEXT.set(Some(
        r#"
start_chat()
reply(read("turn/start"),turn={"id":"one","status":"inProgress"})
send(method="error",params=dict(threadId="local",turnId="one",willRetry=True,
     error=dict(message="Reconnecting 1/5",codexErrorInfo="serverOverloaded")))
stop=read("turn/interrupt")
assert stop["params"]==dict(threadId="local",turnId="one")
send(method="turn/completed",params=dict(threadId="local",turn=dict(id="one",status="interrupted")))
assert not sys.stdin.read()
"#,
    ));
    let pool = Prepared::default();
    let cancel = Arc::new(AtomicBool::new(false));
    let err = run_interactive(
        chat("one"),
        |v| {
            if v["retry"] == "capacity" {
                cancel.store(true, Ordering::Release)
            }
        },
        cancel.clone(),
        mpsc::channel().1,
        Some((&pool, "task")),
        |_| unreachable!(),
    )
    .unwrap_err();
    assert!(cancel.load(Ordering::Acquire));
    assert_eq!(err, CANCELLED);
    assert!(pool.take(Some(("task", &chat("two")))).is_none());
}

#[test]
fn generated_image_only_roundtrip_is_scoped_and_survives_without_text() {
    FAKE_NEXT.set(Some(r#"
import base64,zlib,struct
def chunk(tag,b):
    return struct.pack('>I',len(b))+tag+b+struct.pack('>I',zlib.crc32(tag+b))
png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',2,1,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b'\x00\x00\x66\xcc\x00\x33\x99'))+chunk(b'IEND',b'')
start_chat()
turn=read("turn/start")
reply(turn,turn=dict(id="one",status="inProgress"))
item=dict(type="imageGeneration",id="ig_1",status="inProgress",result="",revisedPrompt="private prompt")
scope=dict(threadId="local",turnId="one")
send(method="item/started",params=dict(**scope,item=item))
item.update(status="completed",result=base64.b64encode(png).decode())
send(method="item/completed",params=dict(threadId="other",turnId="one",item=dict(item,id="foreign")))
send(method="item/completed",params=dict(**scope,item=item))
send(method="turn/completed",params=dict(threadId="local",turn=dict(id="one",status="completed",items=[item])))
"#));
    let mut live = vec![];
    let mut result = run(
        chat("one"),
        |e| live.push(e),
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();
    let events = json!(&live).to_string();
    assert!(
        !events.contains("iVBOR")
            && !events.contains("private prompt")
            && !events.contains("foreign")
    );
    assert_eq!(
        live.iter()
            .filter(|e| e["kind"] == "activity")
            .map(|e| e["state"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["running", "done"]
    );
    let store = crate::store::Store::open(Path::new(":memory:")).unwrap();
    store.register("/demo").unwrap();
    crate::store::generated::publish(&store, "/demo", "T", &mut result);
    assert_eq!(result["text"], "Изображение готово.");
    assert_eq!(result["generated"].as_array().unwrap().len(), 1);
    assert_eq!(result["generated"][0]["width"], 2);
    assert!(!result.to_string().contains("iVBOR"));
    assert!(result.get("_generated").is_none());
}

#[test]
fn generation_file_id_is_read_in_its_turn_without_an_extra_model_request() {
    FAKE_NEXT.set(Some(
        r#"
start_chat()
turn=read("turn/start")
item=dict(type="imageGeneration",id="ig_1",status="completed",result="",fileId="file_sample")
reply(turn,turn=dict(id="one",status="completed",items=[item]))
get=read("thread/images/read")
assert get["params"]==dict(threadId="local",turnId="one",itemId="ig_1",index=0)
reply(get,result="iVBORw0KGgo=")
"#,
    ));
    let out = run(chat("one"), |_| {}, Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(out["_generated"][0]["result"], "iVBORw0KGgo=");
}

#[test]
fn explicit_image_recovery_matches_the_completed_turn_only() {
    FAKE_NEXT.set(Some(
        r#"# history-only
reply(read("thread/read"),thread=dict(id="local",historyMode="paginated"))
page=read("thread/turns/list")
assert page["params"]["threadId"]=="local" and page["params"]["itemsView"]=="full"
item=dict(type="imageGeneration",id="ig_2",status="completed",fileId="file_sample")
msg=dict(type="agentMessage",id="a",phase="final_answer",text="Picture ready.")
reply(page,data=[dict(id="new",status="interrupted",items=[item]),
    dict(id="old",status="completed",items=[item,msg])],nextCursor=None)
get=read("thread/images/read")
assert get["params"]==dict(threadId="local",turnId="old",itemId="ig_2",index=0)
reply(get,result="iVBORw0KGgo=")
"#,
    ));
    let recovered = past_images("local").unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].0, "Picture ready.");
    assert_eq!(recovered[0].1[0]["result"], "iVBORw0KGgo=");
}
