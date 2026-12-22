use super::*;
use std::path::Path;

fn fixture() -> (Store, Value) {
    let db = Store::open(Path::new(":memory:")).unwrap();
    for root in ["/a", "/b"] {
        db.register(root).unwrap();
    }
    let data = json!({"projects":[
        {"id":"a","cwd":"/a","memo":[],"tasks":[{
            "id":"BS-1","title":"Возврат","messages":[
                {"role":"user","text":"Проверь платёж"},
                {"role":"assistant","runId":"dev","model":"small","at":100,
                 "text":"Решили сохранить очередь, потому что нельзя терять заказы.\nE2E не запускал.\nВ отчёте упомянут ghost.rs."}
            ],"observations":[
                {"at":1,"runId":"dev","kind":"files","text":"Изменены файлы · src/main.rs, ../other.rs, .env, b.rs, c.rs, d.rs",
                 "files":["src/main.rs","../other.rs",".env","b.rs","c.rs","d.rs","b.rs","unlisted.rs"]},
                {"at":1,"runId":"dev","kind":"tests","text":"Команда с npm test · код выхода 9",
                 "test":{"runner":"npm test","exit":9,"direct":false}},
                {"at":2,"runId":"aborted","kind":"tests","text":"Команда с pytest · код выхода 2",
                 "test":{"runner":"pytest","exit":2,"direct":true}}
            ]
        }]},
        {"id":"b","cwd":"/b","memo":[],"tasks":[{"id":"BS-1","messages":[
            {"role":"user","text":"Другая папка"},{"role":"assistant","text":"Чужой результат"}
        ]}]}
    ]});
    db.write(data.clone()).unwrap();
    (db, data)
}

fn retry(data: &mut Value) {
    let task = &mut data["projects"][0]["tasks"][0];
    task["messages"].as_array_mut().unwrap().push(json!({
        "role":"assistant","review":true,"at":200,"runId":"retry","text":"Нужна правка."
    }));
    task["observations"].as_array_mut().unwrap().push(json!({
        "at":2,"runId":"retry","kind":"tests","text":"Команда с cargo test · код выхода 1",
        "test":{"runner":"cargo test","exit":1,"direct":true}
    }));
}

#[test]
fn writing_a_retried_review_does_not_mix_runs_projects_or_evidence() {
    let (db, mut data) = fixture();
    assert_eq!(db.outcomes("/a", "", "all", 0, 10).unwrap()["count"], 1);
    retry(&mut data);
    db.write(data.clone()).unwrap();
    db.write(data).unwrap();
    let page = db.outcomes("/a", "", "all", 0, 10).unwrap();
    assert_eq!(page["count"], 2);
    let review = &page["items"][0];
    assert_eq!(review["kind"], "review");
    assert_eq!(review["index"], 2);
    assert_eq!(review["runId"], "retry");
    assert_eq!(
        review["tests"],
        json!([{"runner":"cargo test","exit":1,"direct":true}])
    );
    assert_eq!(review["reported"], json!([]));
    assert_eq!(review["files"], json!([]));
    let answer = &page["items"][1];
    assert_eq!(answer["kind"], "assistant");
    assert_eq!(answer["question"], "Проверь платёж");
    assert_eq!(answer["question"], review["question"]);
    assert_eq!(answer["reported"], json!(["E2E не запускал."]));
    assert_eq!(
        answer["tests"],
        json!([{"runner":"npm test","exit":9,"direct":false}])
    );
    assert_eq!(
        answer["files"],
        json!(["src/main.rs", "b.rs", "c.rs", "d.rs"])
    );
    assert_eq!(
        db.outcomes("/b", "", "all", 0, 10).unwrap()["items"][0]["summary"],
        "Чужой результат"
    );
    assert_eq!(
        db.agent_outcomes("/a", "чужой", "all", 0).unwrap()["count"],
        0
    );

    let mut hits = db.recall("/a", "очередь", None, 5).unwrap();
    db.add_outcomes("/a", &mut hits).unwrap();
    assert_eq!(hits["count"], 1);
    assert_eq!(hits["hits"][0]["outcome"], *answer);
    let agent = db.agent_outcomes("/a", "d.rs", "files", 0).unwrap();
    let card = &agent["items"][0];
    assert_eq!(card["partial"], true);
    assert_eq!(card["files"], json!(["d.rs", "src/main.rs", "b.rs"]));
    for key in ["question", "model", "runId"] {
        assert!(card.get(key).is_none());
    }
}

#[test]
fn selecting_a_task_does_not_mix_references_or_longer_ids() {
    let (db, mut data) = fixture();
    data["projects"][0]["tasks"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id":"BS-10","messages":[{"role":"assistant","text":"См. BS-1 в этой папке."}]
        }));
    db.write(data).unwrap();
    let page = db.outcomes("/a", "bs-1", "all", 0, 10).unwrap();
    assert_eq!(page["count"], 1);
    assert_eq!(page["items"][0]["task"], "BS-1");
}

#[test]
fn changing_visibility_refreshes_related_cards_and_agent_access() {
    let (db, mut data) = fixture();
    retry(&mut data);
    db.write(data.clone()).unwrap();
    let original = db.outcomes("/a", "", "all", 0, 10).unwrap();
    let mut changed = data.clone();
    changed["projects"][0]["tasks"][0]["outdated"] = json!({
        "observation:0":{"at":300},"user:0":{"at":300},"review:2":{"at":300}
    });
    db.write(changed).unwrap();
    let page = db.outcomes("/a", "", "all", 0, 10).unwrap();
    assert_eq!(page["count"], 1);
    assert_eq!(page["items"][0]["question"], "");
    assert_eq!(page["items"][0]["files"], json!([]));
    assert_eq!(page["items"][0]["tests"].as_array().unwrap().len(), 1);
    for q in ["main.rs", "платеж", "правка"] {
        assert_eq!(db.agent_outcomes("/a", q, "all", 0).unwrap()["count"], 0);
    }
    for flags in [
        json!({"outdated":{"assistant:1":{"at":300},"review:2":{"at":300}}}),
        json!({"private":true}),
        json!({"portable":{"summary":"Копия"}}),
    ] {
        let mut hidden = data.clone();
        hidden["projects"][0]["tasks"][0]
            .as_object_mut()
            .unwrap()
            .extend(flags.as_object().unwrap().clone());
        db.write(hidden).unwrap();
        assert_eq!(db.agent_outcomes("/a", "", "all", 0).unwrap()["count"], 0);
        let mut stale = json!({"hits":[{"task":"BS-1","kind":"assistant","index":1},
            {"task":"BS-1","kind":"review","index":2}]});
        db.add_outcomes("/a", &mut stale).unwrap();
        assert!(stale["hits"]
            .as_array()
            .unwrap()
            .iter()
            .all(|h| h.get("outcome").is_none()));
        db.write(data.clone()).unwrap();
        assert_eq!(db.outcomes("/a", "", "all", 0, 10).unwrap(), original);
    }
}

#[test]
fn pages_and_filters_use_literal_terms_and_only_direct_failures() {
    let (db, mut data) = fixture();
    retry(&mut data);
    data["projects"][0]["tasks"][0]["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":"assistant","at":150,"text":"Тесты упали."}));
    db.write(data).unwrap();
    let page = db.outcomes("/a", "BS-1", "tests", 0, 2).unwrap();
    assert_eq!(page["count"], 3);
    assert_eq!(page["next"], 2);
    assert_eq!(page["items"][0]["index"], 2);
    assert_eq!(page["items"][1]["index"], 3);
    assert_eq!(page["items"][1]["tests"], json!([]));
    let last = db.outcomes("/a", "BS-1", "tests", 2, 2).unwrap();
    assert_eq!(last["items"][0]["index"], 1);
    assert!(last["next"].is_null());
    for (q, filter, index) in [
        ("ПЛАТЕЖ SRC\\MAIN.rs", "files", 1),
        ("терять заказы", "decisions", 1),
        ("", "failed", 2),
    ] {
        let page = db.outcomes("/a", q, filter, 0, 10).unwrap();
        assert_eq!(page["count"], 1);
        assert_eq!(page["items"][0]["index"], index);
    }
    assert_eq!(db.outcomes("/a", "%", "all", 0, 2).unwrap()["count"], 0);
    assert!(db.outcomes("/a", "", "other", 0, 2).is_err());
}

#[test]
fn reopening_legacy_projects_backfills_cards_and_keeps_old_exit_codes_unconfirmed() {
    let path = std::env::temp_dir().join(format!(
        "herness-outcomes-{}-{}.sqlite",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let project = json!({"id":"a","cwd":"/a","memo":[],"tasks":[{"id":"A-1",
        "messages":[{"role":"assistant","text":"Готово.","time":"12.12.25, 12:00"}],
        "observations":[{"at":0,"kind":"files","text":"Изменены файлы · a.rs, b.rs"},
                        {"at":0,"kind":"tests","text":"Команда с cargo test · код выхода 3"}]
    }]});
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE roots(path TEXT PRIMARY KEY);
            CREATE TABLE projects(id TEXT PRIMARY KEY,root TEXT UNIQUE,data TEXT);
            INSERT INTO roots VALUES('/a');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects VALUES('a','/a',?1)",
            [project.to_string()],
        )
        .unwrap();
    }
    for _ in 0..2 {
        let db = Store::open(&path).unwrap();
        let page = db.outcomes("/a", "", "all", 0, 10).unwrap();
        assert_eq!(page["count"], 1);
        assert_eq!(page["items"][0]["files"], json!(["a.rs", "b.rs"]));
        assert_eq!(
            page["items"][0]["tests"],
            json!([{"runner":"cargo test","direct":false,"exit":3}])
        );
        assert_eq!(db.outcomes("/a", "", "failed", 0, 10).unwrap()["count"], 0);
        assert_eq!(db.load().unwrap()["projects"][0], project);
    }
    std::fs::remove_file(path).unwrap();
}

#[test]
fn finds_one_early_decision_across_a_thousand_conversations() {
    let db = Store::open(Path::new(":memory:")).unwrap();
    db.register("/scale").unwrap();
    let tasks:Vec<_>=(0..1000).map(|i|{
        let mut messages=vec![];
        for j in 0..5{
            messages.push(json!({"role":"user","text":format!("Почему изменили маршрут {i} {j}?")}));
            messages.push(json!({"role":"assistant","runId":format!("run-{i}-{j}"), "at":10000+i*5+j,
                "text":format!("Итог — заменил обработчик.\nРешение — сохранить очередь вызовов.\nПочему — нельзя потерять платежи. Marker{i}x{j}\nПроверки — тесты прошли.")}));
        }
        json!({"id":format!("PR-{i:04}"),"title":format!("Тестовый маршрут {i}"),"messages":messages})
    }).collect();
    let mut state = json!({"projects":[{"id":"test","cwd":"/scale","memo":[],"tasks":tasks}]});
    db.write(state.clone()).unwrap();
    let first = db.outcomes("/scale", "", "decisions", 0, 40).unwrap();
    assert_eq!(first["count"], 5000);
    assert_eq!(first["next"], 40);
    let found = db
        .outcomes("/scale", "marker0x1", "decisions", 0, 40)
        .unwrap();
    assert_eq!(found["items"][0]["task"], "PR-0000");
    assert_eq!(found["count"], 1);
    state["projects"][0]["tasks"][0]["outdated"] = json!({"assistant:3":{"at":9999}});
    db.write(state).unwrap();
    assert_eq!(
        db.outcomes("/scale", "", "all", 0, 40).unwrap()["count"],
        4999
    );
    assert_eq!(
        db.agent_outcomes("/scale", "marker0x1", "all", 0).unwrap()["count"],
        0
    );
}
