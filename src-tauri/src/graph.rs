//! Structural context lives outside worktrees. Never import from the selected project.
use crate::store::{err, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{fs, io::Write};

#[cfg(bundled_graphify)]
static DIST: &[u8] = include_bytes!(env!("GRAPHIFY_ARCHIVE"));
#[cfg(not(bundled_graphify))]
static DIST: &[u8] = &[];

const WORKER: &str = include_str!("graph_worker.py");
#[cfg(windows)]
const INTERPRETER: &str = "python.exe";
#[cfg(not(windows))]
const INTERPRETER: &str = "bin/python3.13";

fn prepare_runtime(base: &Path) -> Result<PathBuf> {
    static INSTALL: Mutex<()> = Mutex::new(());
    let _guard = INSTALL.lock().map_err(err)?;
    if DIST.is_empty() {
        return Err("В этой сборке отсутствует встроенная среда Graphify.".into());
    }
    let final_dir = base.join(concat!("graphify-", env!("CARGO_PKG_VERSION")));
    let python = final_dir.join(INTERPRETER);
    if python.is_file() {
        return Ok(python);
    }
    let temp = base.join(format!(
        "install-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    fs::create_dir_all(&temp).map_err(err)?;
    let result = (|| -> Result<()> {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(DIST)).map_err(err)?;
        for i in 0..archive.len() {
            let mut item = archive.by_index(i).map_err(err)?;
            if item.is_dir() {
                continue;
            }
            let path = temp.join(item.enclosed_name().ok_or("Недопустимый путь в архиве")?);
            fs::create_dir_all(path.parent().ok_or("Неверное имя файла")?).map_err(err)?;
            let mut out = fs::File::create_new(&path).map_err(err)?;
            std::io::copy(&mut item, &mut out).map_err(err)?;
        }
        let exe = temp.join(INTERPRETER);
        if !exe.is_file() {
            return Err("Встроенный Python не найден".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).map_err(err)?;
        }
        fs::rename(&temp, &final_dir).map_err(err)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&temp);
    }
    result?;
    Ok(python)
}

#[derive(Deserialize)]
struct Node {
    id: String,
    label: String,
    file: String,
    line: usize,
}
#[derive(Deserialize)]
struct Edge {
    source: String,
    target: String,
    relation: String,
}
#[derive(Deserialize)]
struct Graph {
    version: String,
    files: usize,
    skipped: usize,
    #[serde(default)]
    source_hash: String,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
}
struct Snapshot {
    graph: Graph,
    updated: u64,
    by_id: HashMap<String, usize>,
}
fn tokens(q: &str) -> Vec<String> {
    let mut keys = Vec::new();
    for term in q.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let s = term.to_lowercase();
        if s.chars().count() < 3
            || s.len() > 100
            || matches!(
                s.as_str(),
                "the"
                    | "and"
                    | "for"
                    | "как"
                    | "что"
                    | "мне"
                    | "для"
                    | "при"
                    | "или"
                    | "этот"
                    | "это"
                    | "где"
                    | "нужно"
                    | "надо"
                    | "уже"
                    | "проект"
                    | "проверь"
                    | "сделай"
                    | "добавь"
                    | "есть"
                    | "новый"
                    | "все"
                    | "там"
            )
        {
            continue;
        }
        if !keys.contains(&s) {
            keys.push(s)
        }
        if keys.len() == 20 {
            break;
        }
    }
    keys
}
impl Snapshot {
    fn load(path: &Path) -> Result<Self> {
        let meta = path.metadata().map_err(err)?;
        if meta.len() > 96 * 1024 * 1024 {
            return Err("Граф превышает 96 МБ.".into());
        }
        let graph: Graph = serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err)?;
        let updated = meta
            .modified()
            .map_err(err)?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let by_id = graph
            .nodes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.id.clone(), i))
            .collect();
        Ok(Self {
            graph,
            updated,
            by_id,
        })
    }
    fn lookup(&self, query: &str, limit: usize, overview: bool) -> Value {
        let g = &self.graph;
        let keys = tokens(query);
        let mut scored = Vec::new();
        if !keys.is_empty() || overview {
            let mut degree = vec![0usize; g.nodes.len()];
            for e in &g.edges {
                for id in [&e.source, &e.target] {
                    if let Some(i) = self.by_id.get(id) {
                        degree[*i] += 1;
                    }
                }
            }
            for (i, n) in g.nodes.iter().enumerate() {
                let label = n.label.to_lowercase();
                let file = n.file.to_lowercase();
                let score: usize = keys
                    .iter()
                    .map(|s| {
                        if label == *s {
                            15
                        } else if label.starts_with(s) {
                            8
                        } else if label.contains(s) {
                            5
                        } else if file.contains(s) {
                            3
                        } else {
                            0
                        }
                    })
                    .sum();
                if score > 0 || overview {
                    scored.push((score, degree[i], i))
                }
            }
            scored.sort_unstable_by_key(|v| (std::cmp::Reverse(v.0), std::cmp::Reverse(v.1), v.2));
        }
        let mut hits = Vec::new();
        for (_, _, i) in scored.iter().take(limit.min(24)) {
            let n = &g.nodes[*i];
            let mut links = Vec::new();
            let mut seen = HashSet::new();
            for e in &g.edges {
                let (peer, dir) = if e.source == n.id {
                    (&e.target, "out")
                } else if e.target == n.id {
                    (&e.source, "in")
                } else {
                    continue;
                };
                if !seen.insert(peer) {
                    continue;
                }
                if let Some(idx) = self.by_id.get(peer) {
                    let m = &g.nodes[*idx];
                    links.push(json!({"label":m.label,"file":m.file,"line":m.line,"relation":e.relation,"direction":dir}));
                    if links.len() >= 5 {
                        break;
                    }
                }
            }
            hits.push(json!({"label":n.label,"file":n.file,"line":n.line,"links":links}));
        }
        json!({"ready":true,"version":g.version,"files":g.files,"nodes":g.nodes.len(),"edges":g.edges.len(),
               "skipped":g.skipped,"updated":self.updated,"hits":hits})
    }
}

#[derive(Default)]
struct Cache {
    last: Option<(String, Arc<Snapshot>)>,
    generation: u64,
}
pub struct Graphs {
    base: PathBuf,
    serial: Mutex<()>,
    cache: Mutex<Cache>,
}
impl Graphs {
    pub fn encoder(&self) -> Result<Command> {
        let exe = prepare_runtime(&self.base)?;
        let model = self
            .base
            .join(concat!("graphify-", env!("CARGO_PKG_VERSION")))
            .join("models/semantic");
        if !model.join("model.onnx").is_file() {
            return Err("Нет встроенной модели".into());
        }
        let mut cmd = Command::new(exe);
        cmd.env_clear();
        for key in [
            "SYSTEMROOT",
            "WINDIR",
            "SystemDrive",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "LC_ALL",
        ] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.current_dir(&self.base)
            .args([
                "-I",
                "-B",
                "-X",
                "utf8",
                "-u",
                "-c",
                include_str!("embedding_worker.py"),
            ])
            .arg(model);
        Ok(cmd)
    }
    pub fn new(base: PathBuf) -> Self {
        Self {
            base,
            serial: Mutex::new(()),
            cache: Mutex::new(Cache::default()),
        }
    }
    fn workspace(&self, cwd: &str) -> PathBuf {
        self.base.join("projects").join(
            Sha256::digest(cwd.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
        )
    }
    fn load(&self, cwd: &str, refresh: bool) -> Result<Arc<Snapshot>> {
        let generation = {
            let cache = self.cache.lock().map_err(err)?;
            if let Some((path, g)) = &cache.last {
                if !refresh && path == cwd {
                    return Ok(g.clone());
                }
            }
            cache.generation
        };
        // The worker replaces graph.json atomically. Keep the previous snapshot
        // readable throughout disk I/O, parsing and destruction of the old graph.
        let entry = Arc::new(Snapshot::load(&self.workspace(cwd).join("graph.json"))?);
        let _previous = {
            let mut cache = self.cache.lock().map_err(err)?;
            // A cold read may have started before another thread published a refresh.
            if !refresh && cache.generation != generation {
                return Ok(entry);
            }
            cache.generation += 1;
            cache.last.replace((cwd.to_owned(), entry.clone()))
        };
        Ok(entry)
    }
    pub fn search(&self, cwd: &str, query: &str, limit: usize, overview: bool) -> Value {
        self.load(cwd, false)
            .map(|g| g.lookup(query, limit, overview))
            .unwrap_or_else(|_| json!({"ready":false,"hits":[]}))
    }
    pub fn refresh(&self, cwd: &str) -> Result<Value> {
        let _lock = self.serial.lock().map_err(err)?;
        self.worker(cwd, None)?;
        Ok(self.load(cwd, true)?.lookup("", 0, false))
    }

    // Explicit desktop preview only. Neither graph searches nor the agent's
    // memory tool should ever request source text.
    pub fn snippet(&self, cwd: &str, file: &str, line: usize, label: &str) -> Result<Value> {
        const STALE: &str = "Карта устарела. Обнови Graphify и открой узел заново.";
        const UNAVAILABLE: &str = "Фрагмент недоступен. Проверь файл и правила исключений.";
        if line == 0
            || label.is_empty()
            || file.len() > 1024
            || file.contains(['\\', ':'])
            || file.chars().any(char::is_control)
            || file.split('/').any(|p| p.is_empty() || p.starts_with('.'))
            || crate::store::sensitive(file)
        {
            return Err(UNAVAILABLE.into());
        }
        let current = self.load(cwd, false).map_err(|_| STALE)?;
        let graph = &current.graph;
        if graph.source_hash.len() != 64
            || !graph.source_hash.bytes().all(|c| c.is_ascii_hexdigit())
            || !graph
                .nodes
                .iter()
                .any(|n| n.file == file && n.line == line && n.label == label)
        {
            return Err(STALE.into());
        }
        let bytes = self
            .worker(cwd, Some((file, line, &graph.source_hash)))
            .map_err(|_| UNAVAILABLE)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?;
        if value["error"] == "stale" {
            return Err(STALE.into());
        }
        let start = value["start"].as_u64().ok_or(UNAVAILABLE)?;
        let end = value["end"].as_u64().ok_or(UNAVAILABLE)?;
        let text = value["text"].as_str().ok_or(UNAVAILABLE)?;
        if start == 0
            || start > line as u64
            || end < line as u64
            || end - start >= 9
            || text.split('\n').count() as u64 != end - start + 1
            || text.chars().count() > 800
            || crate::store::sensitive(text)
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(json!({"file":file, "start":start, "end":end, "text":text}))
    }

    fn worker(&self, cwd: &str, preview: Option<(&str, usize, &str)>) -> Result<Vec<u8>> {
        let python = prepare_runtime(&self.base)?;
        let out = self.workspace(cwd);
        if preview.is_none() {
            fs::create_dir_all(&out).map_err(err)?;
        }
        let mut cmd = Command::new(python);
        cmd.env_clear();
        for k in [
            "SYSTEMROOT",
            "WINDIR",
            "SystemDrive",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "LC_ALL",
        ] {
            if let Some(v) = std::env::var_os(k) {
                cmd.env(k, v);
            }
        }
        cmd.env("HOME", &out).env("USERPROFILE", &out);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.current_dir(&out)
            .args(["-I", "-B", "-X", "utf8", "-"])
            .arg(cwd)
            .arg(&out)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let timeout = if let Some((file, line, hash)) = preview {
            cmd.arg("--snippet")
                .arg(file)
                .arg(line.to_string())
                .arg(hash)
                .stdout(Stdio::piped());
            Duration::from_secs(15)
        } else {
            Duration::from_secs(240)
        };
        let mut child = cmd.spawn().map_err(err)?;
        let start = Instant::now();
        if let Some(mut input) = child.stdin.take() {
            if input.write_all(WORKER.as_bytes()).is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Не удалось запустить обработчик Graphify.".into());
            }
        }
        loop {
            if let Some(status) = child.try_wait().map_err(err)? {
                if !status.success() {
                    return Err(format!(
                        "Graphify не смог обновить карту ({}). Проверь доступность папки.",
                        status.code().unwrap_or(-1)
                    ));
                }
                break;
            }
            if start.elapsed() > timeout {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Превышено время индексации Graphify.".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        // A preview response is at most 800 UTF-8 characters plus the two
        // line numbers. No source text is written to a temporary file.
        Ok(child.wait_with_output().map_err(err)?.stdout)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_is_scoped_and_follows_graph_edges() {
        let base = std::env::temp_dir().join(format!(
            "herness-map-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let service = Graphs::new(base.clone());
        let project = service.workspace("a");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("graph.json"),json!({"version":"test","files":2,"skipped":0,
        "nodes":[{"id":"A","label":"saveOrder","file":"a.js","line":3},{"id":"B","label":"db","file":"b.js","line":9}],
        "edges":[{"source":"A","target":"B","relation":"calls"}]}).to_string()).unwrap();
        let data = service.search("a", "Где saveOrder?", 3, false);
        assert_eq!(data["hits"][0]["links"][0]["label"], "db");
        // Old snapshots still support graph lookups but cannot authorize a preview.
        assert!(service.snippet("a", "a.js", 3, "saveOrder").is_err());
        assert_eq!(service.search("b", "saveOrder", 3, false)["ready"], false);
        // A failed refresh must leave the last usable snapshot available for recall.
        fs::write(project.join("graph.json"), b"invalid").unwrap();
        assert!(service.load("a", true).is_err());
        assert_eq!(service.search("a", "saveOrder", 3, false), data);
        fs::remove_dir_all(&base).unwrap();
    }
    #[cfg(bundled_graphify)]
    #[test]
    fn actual_bundled_graphify_without_local_install() {
        let base = std::env::temp_dir().join(format!(
            "herness-built-in-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let root = base.join("Проект с пробелами");
        fs::create_dir_all(&root).unwrap();
        let cwd = root.to_str().unwrap();
        let service = Graphs::new(base.join("cache"));
        fs::write(root.join("orders.py"), "def find_order():\n    return 17\n").unwrap();
        let stats = service.refresh(cwd).unwrap();
        assert_eq!(stats["files"], 1);
        assert!(stats["nodes"].as_u64().unwrap() >= 2);
        let hits = service.search(cwd, "find_order", 2, false);
        assert!(!hits.to_string().contains("return 17"));
        let label = hits["hits"][0]["label"].as_str().unwrap();
        let line = hits["hits"][0]["line"].as_u64().unwrap() as usize;
        let preview = || service.snippet(cwd, "orders.py", line, label);
        assert_eq!(
            preview().unwrap(),
            json!({"file":"orders.py","start":1,"end":2,"text":"def find_order():\n    return 17"})
        );
        assert!(service.snippet(cwd, "orders.py", line + 1, label).is_err());
        assert!(service.snippet(cwd, "orders.py", line, "another").is_err());
        assert!(service.snippet(cwd, "../orders.py", line, label).is_err());
        assert!(service.snippet("other", "orders.py", line, label).is_err());
        fs::write(root.join(".gitignore"), "orders.py\n").unwrap();
        assert!(preview().is_err());
        fs::remove_file(root.join(".gitignore")).unwrap();
        fs::write(
            root.join("orders.py"),
            "def locate_payment():\n    return 1\n",
        )
        .unwrap();
        assert!(!preview().unwrap_err().contains("locate_payment"));
        service.refresh(cwd).unwrap();
        assert!(preview().is_err());
        assert!(service.search(cwd, "find_order", 2, false)["hits"]
            .as_array()
            .unwrap()
            .is_empty());
        assert!(
            service.search(cwd, "locate_payment", 2, false)["hits"]
                .as_array()
                .unwrap()
                .len()
                > 0
        );
        assert_eq!(root.read_dir().unwrap().count(), 1);
        fs::remove_dir_all(&base).unwrap();
    }
}
