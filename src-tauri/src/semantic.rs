//! Local, offline MiniLM. The text index is authoritative; removed rows cascade to vectors.
//! Never hold the SQLite lock while the encoder is running.
use super::{err, memory, Result, Store};
use crate::graph::Graphs;
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Mutex,
};
use std::time::Duration;
use tauri::Manager;

const DIM: usize = 384;
const MODEL: &str = "paraphrase-multilingual-MiniLM-L12-v2-e8f8c211-int8-v1";
const OFFLINE: &str = "Не удалось загрузить локальную модель. Доступен поиск по словам.";
pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS embeddings(
        doc INTEGER PRIMARY KEY REFERENCES memory_documents(id) ON DELETE CASCADE,
        model TEXT NOT NULL, data BLOB NOT NULL);
        CREATE INDEX IF NOT EXISTS memory_project_order ON memory_documents(root,id);
        CREATE TABLE IF NOT EXISTS embedding_queue(
            doc INTEGER PRIMARY KEY REFERENCES memory_documents(id) ON DELETE CASCADE,
            root TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS embedding_queue_root ON embedding_queue(root);
        CREATE TRIGGER IF NOT EXISTS embedding_enqueue AFTER INSERT ON memory_documents BEGIN
            INSERT OR IGNORE INTO embedding_queue(doc,root) VALUES(new.id,new.root);
        END;
        CREATE TRIGGER IF NOT EXISTS embedding_dequeue AFTER INSERT ON embeddings BEGIN
            DELETE FROM embedding_queue WHERE doc=new.doc;
        END;",
    )
    .map_err(err)?;
    conn.execute("DELETE FROM embeddings WHERE model<>?1", [MODEL])
        .map_err(err)?;
    // Reconcile legacy databases and model changes once at startup. Each batch
    // thereafter is a bounded queue read, independent of the indexed corpus size.
    conn.execute(
        "INSERT OR IGNORE INTO embedding_queue(doc,root)
        SELECT d.id,d.root FROM memory_documents d WHERE NOT EXISTS(
            SELECT 1 FROM embeddings e WHERE e.doc=d.id)",
        [],
    )
    .map_err(err)?;
    Ok(())
}

#[derive(Deserialize)]
struct Reply {
    vectors: Vec<Vec<f32>>,
}
struct Worker {
    child: Child,
    rx: mpsc::Receiver<String>,
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Worker {
    fn start(graphs: &Graphs) -> Result<Self> {
        let mut child = graphs
            .encoder()?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?;
        let stdout = child.stdout.take().ok_or(OFFLINE)?;
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout)
                .lines()
                .map_while(std::result::Result::ok)
            {
                if line.len() > 250_000 || tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self { child, rx })
    }
    fn encode(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let input = self.child.stdin.as_mut().ok_or(OFFLINE)?;
        writeln!(input, "{}", json!({"texts":texts}))
            .and_then(|_| input.flush())
            .map_err(err)?;
        let line = self
            .rx
            .recv_timeout(Duration::from_secs(25))
            .map_err(|_| OFFLINE)?;
        let reply: Reply = serde_json::from_str(&line).map_err(|_| OFFLINE)?;
        if reply.vectors.len() != texts.len()
            || reply
                .vectors
                .iter()
                .any(|v| v.len() != DIM || !v.iter().all(|n| n.is_finite()))
        {
            return Err(OFFLINE.into());
        }
        Ok(reply.vectors)
    }
}

#[derive(Default)]
pub struct Semantic {
    worker: Mutex<Option<Worker>>,
    failed: AtomicBool,
    running: AtomicBool,
    requested: AtomicBool,
}
struct Pending {
    id: i64,
    root: String,
    body: String,
}
fn split(body: &str) -> Vec<(u32, String)> {
    // Cover ordinary messages in full and sample beginning, middle and end of large pastes.
    let chars = body.chars().collect::<Vec<_>>();
    let size = chars.len().min(520);
    let count = chars.len().div_ceil(480).clamp(1, 12);
    (0..count)
        .map(|i| {
            let start = (chars.len() - size) * i / count.saturating_sub(1).max(1);
            (start as u32, chars[start..start + size].iter().collect())
        })
        .collect()
}
const RECORD: usize = 4 + 4 * DIM;
fn best_segment(data: &[u8], query: &[f32]) -> Option<(f32, usize)> {
    data.chunks_exact(RECORD)
        .map(|chunk| {
            let pos = u32::from_le_bytes(chunk[..4].try_into().unwrap()) as usize;
            let dot = chunk[4..]
                .chunks_exact(4)
                .zip(query)
                .map(|(v, q)| f32::from_le_bytes(v.try_into().unwrap()) * q)
                .sum::<f32>();
            (dot, pos)
        })
        .max_by(|a, b| a.0.total_cmp(&b.0))
}
impl Semantic {
    fn encode(&self, graphs: &Graphs, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        if self.failed.load(Ordering::Acquire) {
            return Err(OFFLINE.into());
        }
        let mut w = self.worker.lock().map_err(err)?;
        let result = (|| {
            if w.is_none() {
                *w = Some(Worker::start(graphs)?)
            }
            w.as_mut().ok_or(OFFLINE)?.encode(texts)
        })();
        if result.is_err() {
            self.failed.store(true, Ordering::Release);
            *w = None;
        }
        result
    }
    fn batch(&self, db: &Store, graphs: &Graphs) -> Result<bool> {
        let pending = {
            let conn = db.conn()?;
            let mut query = conn
                .prepare_cached(
                    "SELECT d.id,d.root,d.body FROM embedding_queue q
                CROSS JOIN memory_documents d ON d.id=q.doc ORDER BY q.doc DESC LIMIT 16",
                )
                .map_err(err)?;
            let docs = query
                .query_map([], |r| {
                    Ok(Pending {
                        id: r.get(0)?,
                        root: r.get(1)?,
                        body: r.get(2)?,
                    })
                })
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            docs
        };
        if pending.is_empty() {
            return Ok(false);
        }
        let mut inputs = Vec::new();
        let mut offsets = Vec::new();
        for doc in &pending {
            let parts = split(&doc.body);
            if inputs.len() + parts.len() > 16 {
                break;
            }
            offsets.push(parts.iter().map(|(pos, _)| *pos).collect::<Vec<_>>());
            inputs.extend(parts.into_iter().map(|(_, text)| text));
        }
        let mut vecs = self.encode(graphs, &inputs)?.into_iter();
        let mut conn = db.conn()?;
        let tx = conn.transaction().map_err(err)?;
        for (doc, parts) in pending.iter().zip(offsets) {
            let mut data = Vec::with_capacity(RECORD * parts.len());
            for offset in parts {
                data.extend_from_slice(&offset.to_le_bytes());
                for n in vecs.next().ok_or(OFFLINE)? {
                    data.extend_from_slice(&n.to_le_bytes())
                }
            }
            // A deletion or edit while inference ran must not resurrect stale information.
            tx.execute(
                "INSERT OR IGNORE INTO embeddings(doc,model,data)
                SELECT id,?4,?5 FROM memory_documents WHERE id=?1 AND root=?2 AND body=?3",
                params![doc.id, doc.root, doc.body, MODEL, data],
            )
            .map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(true)
    }
    pub fn schedule(&self, app: tauri::AppHandle, retry: bool) {
        if retry {
            self.failed.store(false, Ordering::Release)
        }
        if self.failed.load(Ordering::Acquire) {
            return;
        }
        self.requested.store(true, Ordering::Release);
        if self.running.swap(true, Ordering::AcqRel) {
            return;
        }
        tauri::async_runtime::spawn_blocking(move || {
            let service = app.state::<Self>();
            let db = app.state::<Store>();
            let graphs = app.state::<Graphs>();
            loop {
                service.requested.store(false, Ordering::Release);
                match service.batch(&db, &graphs) {
                    Ok(true) => {
                        std::thread::yield_now();
                        continue;
                    }
                    Ok(false) => {}
                    Err(_) => service.failed.store(true, Ordering::Release),
                }
                service.running.store(false, Ordering::Release);
                if service.failed.load(Ordering::Acquire)
                    || !service.requested.load(Ordering::Acquire)
                    || service.running.swap(true, Ordering::AcqRel)
                {
                    break;
                }
            }
        });
    }
    pub fn status(&self, db: &Store, cwd: &str) -> Result<Value> {
        let (total, pending): (usize, usize) = db
            .conn()?
            .query_row(
                "SELECT (SELECT count(*) FROM memory_documents WHERE root=?1),
                        (SELECT count(*) FROM embedding_queue WHERE root=?1)",
                [cwd],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(err)?;
        let indexed = total.saturating_sub(pending);
        let state = if self.failed.load(Ordering::Acquire) {
            "error"
        } else if total == 0 {
            "empty"
        } else if indexed < total {
            "building"
        } else {
            "ready"
        };
        Ok(json!({"state":state,"total":total,"indexed":indexed}))
    }
    pub fn search(
        &self,
        db: &Store,
        graphs: &Graphs,
        cwd: &str,
        q: &str,
        exclude: Option<&str>,
        mode: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        let mut status = self.status(db, cwd)?;
        let q = q.trim();
        let limit = limit.clamp(1, 100);
        let offset = if exclude.is_some() { 0 } else { offset };
        let meaning = mode == "meaning";
        let lexical = memory::Search::new(q, exclude.is_some());
        let exact = q.starts_with(['"', '«'])
            || q.chars().count() < 4
            || lexical.is_empty()
            || (exclude.is_some() && memory::asks_recent(q))
            || q.split_once('-').is_some_and(|(a, b)| {
                a.chars().all(char::is_alphanumeric) && b.chars().all(|c| c.is_ascii_digit())
            });
        // Read the current index after inference. Changes to privacy or outdated
        // markers while the encoder was working must also apply to lexical hits.
        if mode != "words"
            && !q.is_empty()
            && status["indexed"] != 0
            && status["state"] != "error"
            && (meaning || !exact)
        {
            let ranked = self
                .encode(graphs, &[q.chars().take(1200).collect()])
                .and_then(|v| {
                    ranked_page(db, cwd, &lexical, exclude, &v[0], meaning, offset, limit)
                });
            match ranked {
                Ok(mut result) => {
                    result["semantic"] = status;
                    return Ok(result);
                }
                Err(_) => status["state"] = json!("error"),
            }
        }
        let mut result = if exclude.is_some() {
            db.recall(cwd, q, exclude, limit)?
        } else {
            db.recall_page(cwd, q, None, limit, offset)?
        };
        result["semantic"] = status;
        Ok(result)
    }
}

#[derive(Clone, Copy)]
struct Neighbor {
    doc: i64,
    score: f32,
    start: usize,
}

fn nearest(
    conn: &Connection,
    cwd: &str,
    exclude: Option<&str>,
    embedding: &[f32],
    threshold: f32,
) -> Result<Vec<Neighbor>> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT d.id,e.data FROM memory_documents d JOIN embeddings e ON d.id=e.doc
         WHERE d.root=?1 AND (?2 IS NULL OR (d.task<>?2 AND d.task<>'')) AND e.model=?3",
        )
        .map_err(err)?;
    let mut rows = stmt.query(params![cwd, exclude, MODEL]).map_err(err)?;
    let mut matches = Vec::new();
    while let Some(row) = rows.next().map_err(err)? {
        let data = row.get_ref(1).map_err(err)?.as_blob().map_err(err)?;
        if let Some((score, start)) = best_segment(data, embedding) {
            if score.is_finite() && score >= threshold {
                matches.push(Neighbor {
                    score,
                    start,
                    doc: row.get(0).map_err(err)?,
                });
            }
        }
    }
    matches.sort_unstable_by(|a, b| b.score.total_cmp(&a.score).then(b.doc.cmp(&a.doc)));
    Ok(matches)
}

struct Hit {
    doc: i64,
    similar: Option<Neighbor>,
    lexical: bool,
}

// Pick the same candidates regardless of offset or page size. Preserve the
// order of both ranked lists and promote a document only once, even when it
// would otherwise be an exact hit many pages later.
fn blend(words: Vec<i64>, neighbors: Vec<Neighbor>, extra: usize) -> Vec<Hit> {
    let ids: HashSet<_> = words.iter().copied().collect();
    let mut promoted = HashSet::new();
    let mut ranked = Vec::with_capacity(words.len() + extra);
    let mut added = 0;
    for n in neighbors.into_iter().take(8) {
        let lexical = ids.contains(&n.doc);
        if !lexical {
            if added == extra {
                continue;
            }
            added += 1;
        }
        promoted.insert(n.doc);
        ranked.push(Hit {
            doc: n.doc,
            similar: Some(n),
            lexical,
        });
    }
    // A weak semantic-only hit shouldn't displace the best literal match.
    let anchor = ranked
        .iter()
        .take_while(|h| h.similar.is_some_and(|n| n.score > 0.60))
        .count();
    for (i, doc) in words.into_iter().enumerate() {
        if promoted.contains(&doc) {
            continue;
        }
        let entry = Hit {
            doc,
            similar: None,
            lexical: true,
        };
        if i == 0 {
            ranked.insert(anchor, entry)
        } else {
            ranked.push(entry)
        }
    }
    ranked
}

fn ranked_page(
    db: &Store,
    cwd: &str,
    search: &memory::Search,
    exclude: Option<&str>,
    embedding: &[f32],
    meaning: bool,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let conn = db.conn()?;
    let threshold = if meaning {
        0.32
    } else if exclude.is_some() {
        0.42
    } else {
        0.38
    };
    let neighbors = nearest(&conn, cwd, exclude, embedding, threshold)?;
    let ranked = if meaning {
        neighbors
            .into_iter()
            .map(|n| Hit {
                doc: n.doc,
                similar: Some(n),
                lexical: false,
            })
            .collect()
    } else {
        let words = search.ranked_ids(&conn, cwd, exclude)?;
        blend(words, neighbors, if exclude.is_some() { 2 } else { 4 })
    };
    let total: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM memory_documents WHERE root=?1",
            [cwd],
            |r| r.get(0),
        )
        .map_err(err)?;
    let count = ranked.len();
    let mut stmt = conn
        .prepare_cached(
            "SELECT task,slot,kind,title,time,activity,length(body),
        CASE WHEN ?3 IS NULL THEN body ELSE substr(body,?3,420) END
        FROM memory_documents WHERE id=?1 AND root=?2",
        )
        .map_err(err)?;
    let mut hits = Vec::new();
    for hit in ranked.into_iter().skip(offset).take(limit) {
        let start = hit.similar.filter(|_| !hit.lexical).map(|n| n.start + 1);
        let item = stmt
            .query_row(params![hit.doc, cwd, start], |r| {
                let mut item = memory::metadata(r)?;
                let snippet: String = r.get(7)?;
                item["excerpt"] = json!(if hit.lexical {
                    search.excerpt(&snippet)
                } else {
                    snippet
                });
                if let Some(n) = hit.similar {
                    item["similarity"] = json!(n.score);
                    if !hit.lexical {
                        item["offset"] = json!(n.start)
                    }
                }
                Ok(item)
            })
            .map_err(err)?;
        hits.push(item)
    }
    let end = offset.saturating_add(hits.len());
    Ok(
        json!({"hits":hits,"count":count,"total":total,"recent":false,"next":(end<count).then_some(end)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn fixture(messages: &[&str]) -> (Store, Value) {
        let db = Store::open(Path::new(":memory:")).unwrap();
        db.register("/a").unwrap();
        db.register("/b").unwrap();
        let data = json!({"projects":[
            {"id":"a","cwd":"/a","memo":[],"tasks":[{"id":"A-1","messages":
                messages.iter().map(|body|json!({"role":"assistant","text":body})).collect::<Vec<_>>()
            }]},
            {"id":"b","cwd":"/b","memo":[],"tasks":[{"id":"B-1","messages":[
                {"role":"assistant","text":"Повторное списание денег, касса чужого проекта"}
            ]}]}
        ]});
        db.write(data.clone()).unwrap();
        (db, data)
    }
    fn seed(db: &Store, root: &str, slot: usize, score: f32) {
        let mut bytes = vec![0u8; RECORD];
        bytes[4..8].copy_from_slice(&score.to_le_bytes());
        let count = db
            .conn()
            .unwrap()
            .execute(
                "INSERT INTO embeddings(doc,model,data)
            SELECT id,?1,?2 FROM memory_documents WHERE root=?3 AND slot=?4",
                params![MODEL, bytes, root, slot],
            )
            .unwrap();
        assert_eq!(count, 1)
    }
    fn queued(db: &Store) -> usize {
        db.conn()
            .unwrap()
            .query_row("SELECT count(*) FROM embedding_queue", [], |row| row.get(0))
            .unwrap()
    }
    #[test]
    fn queue_tracks_ingestion_edits_deletes_and_model_changes() {
        let (db, mut data) = fixture(&["Альфа", "Бета"]);
        assert_eq!(queued(&db), 3);
        seed(&db, "/a", 0, 0.8);
        seed(&db, "/b", 0, 0.9);
        assert_eq!(queued(&db), 1);
        db.write(data.clone()).unwrap();
        assert_eq!(queued(&db), 1);
        data["projects"][0]["tasks"][0]["messages"][0]["text"] = json!("Гамма");
        db.write(data.clone()).unwrap();
        assert_eq!(queued(&db), 2);
        data["projects"][0]["tasks"][0]["private"] = json!(true);
        db.write(data).unwrap();
        assert_eq!(queued(&db), 0);
        {
            let conn = db.conn().unwrap();
            conn.execute("UPDATE embeddings SET model='previous'", [])
                .unwrap();
            init(&conn).unwrap();
            init(&conn).unwrap();
        }
        assert_eq!(queued(&db), 1);
        let service = Semantic::default();
        assert_eq!(service.status(&db, "/b").unwrap()["indexed"], 0);
        assert_eq!(service.status(&db, "/a").unwrap()["state"], "empty");
    }

    #[test]
    fn hybrid_order_is_global_and_pagination_never_repeats_a_promoted_row() {
        let mut messages = vec!["касса"; 69];
        messages.push("оплата");
        let (db, _) = fixture(&messages);
        // All of 0,1,2 would otherwise fall on the second lexical page.
        for (i, score) in [(0, 0.97), (1, 0.88), (2, 0.65), (69, 0.95)] {
            seed(&db, "/a", i, score);
        }
        seed(&db, "/b", 0, 0.999);
        let search = memory::Search::new("касса", false);
        let mut query = [0.0; DIM];
        query[0] = 1.0;
        let page = |meaning, offset, limit| {
            ranked_page(&db, "/a", &search, None, &query, meaning, offset, limit).unwrap()
        };
        let ids = |v: &Value| {
            v["hits"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| {
                    assert_eq!(h["task"], "A-1");
                    h["index"].as_u64().unwrap()
                })
                .collect::<Vec<_>>()
        };
        let first = page(false, 0, 60);
        let second = page(false, 60, 60);
        assert_eq!(first["count"], 70);
        assert_eq!(first["next"], 60);
        assert_eq!(second["count"], 70);
        assert!(second["next"].is_null());
        let mut joined = ids(&first);
        joined.extend(ids(&second));
        assert_eq!(joined.len(), 70);
        assert_eq!(joined.iter().collect::<HashSet<_>>().len(), 70);
        assert_eq!(&joined[..4], [0, 69, 1, 2]);
        assert_eq!(joined, ids(&page(false, 0, 100)));
        assert_eq!(ids(&page(true, 0, 2)), [0, 69]);
        assert_eq!(ids(&page(true, 2, 2)), [1, 2]);
    }

    #[test]
    fn unavailable_encoder_uses_word_search_and_does_not_change_results() {
        let (db, _) = fixture(&["Касса и эквайринг"]);
        seed(&db, "/a", 0, 0.5);
        // A regular file cannot hold the encoder installation.
        let graphs = Graphs::new(std::env::current_exe().unwrap());
        let service = Semantic::default();
        for mode in ["meaning", "hybrid", "words"] {
            let result = service
                .search(&db, &graphs, "/a", "эквайринг", None, mode, 0, 5)
                .unwrap();
            assert_eq!(result["semantic"]["state"], "error");
            assert_eq!(result["hits"][0]["task"], "A-1");
            assert_eq!(result["count"], 1);
        }
    }

    #[cfg(bundled_graphify)]
    #[test]
    fn local_minilm_finds_double_payment_and_forgets_outdated_messages() {
        struct Temp(std::path::PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let temp = Temp(std::env::temp_dir().join(format!(
                "herness-mini-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            )));
        let graphs = Graphs::new(temp.0.clone());
        let (db, mut data) = fixture(&[
            "С банковской карты клиента дважды сняли деньги за один заказ.",
            "Заменили цвет кнопки в настройках.",
        ]);
        let service = Semantic::default();
        let index = || {
            assert!(service.batch(&db, &graphs).unwrap());
            assert!(!service.batch(&db, &graphs).unwrap());
            assert_eq!(queued(&db), 0);
        };
        index();
        let q = "Повторное списание средств";
        let search = |mode, exclude| {
            service
                .search(&db, &graphs, "/a", q, exclude, mode, 0, 6)
                .unwrap()
        };
        assert_eq!(search("words", None)["count"], 0);
        for mode in ["hybrid", "meaning"] {
            let matched = search(mode, None);
            assert_eq!(matched["semantic"]["state"], "ready");
            assert_eq!(matched["hits"][0]["task"], "A-1", "{matched}");
            assert_eq!(matched["hits"][0]["index"], 0);
            assert!(matched["hits"][0]["similarity"].as_f64().unwrap() >= 0.32);
            assert_eq!(search(mode, Some("A-1"))["count"], 0);
        }
        let entry = search("hybrid", Some("A-2"));
        assert_eq!(entry["hits"][0]["index"], 0, "{entry}");
        data["projects"][0]["tasks"][0]["outdated"] = json!({"assistant:0":{"by":"","at":1}});
        db.write(data.clone()).unwrap();
        assert_eq!(service.status(&db, "/a").unwrap()["indexed"], 1);
        assert_eq!(queued(&db), 0);
        assert!(search("meaning", None)["hits"]
            .as_array()
            .unwrap()
            .iter()
            .all(|h| h["index"] != 0));
        data["projects"][0]["tasks"][0]["outdated"] = json!({});
        db.write(data).unwrap();
        assert_eq!(queued(&db), 1);
        index();
        assert_eq!(search("hybrid", None)["hits"][0]["index"], 0);
    }
}
