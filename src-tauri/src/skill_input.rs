//! Resolve explicitly selected Herness skills to the exact paths reported by Codex.
//! The webview can request IDs only. Neither paths nor skill text come from the caller.
use super::{json, Path, Server, Value};

const INVALID: &str = "Состав навыков изменился. Открой «Контекст» и проверь подборку заново.";

pub(super) fn resolve(
    server: &mut Server<'_>,
    cwd: &str,
    ids: &[String],
) -> Result<Vec<Value>, String> {
    if ids.len() > 5 || ids.iter().enumerate().any(|(i, id)| ids[..i].contains(id)) {
        return Err(INVALID.into());
    }
    let listing = server
        .call("skills/list", json!({"cwds":[cwd],"forceReload":true}))
        .map_err(|_| {
            "Codex не вернул список навыков. Проверь версию CLI или сними отметку в контексте."
                .to_string()
        })?;
    // Recheck local contents on both passes, including after a wait in the queue.
    let catalog = crate::skills::catalog(cwd)?;
    let entries = listing["data"][0]["skills"].as_array().ok_or(INVALID)?;
    ids.iter()
        .map(|name| {
            let item = catalog["items"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|v| v["id"] == name.as_str() && v["status"] == "installed")
                .ok_or(INVALID)?;
            let expected = Path::new(cwd).join(item["path"].as_str().ok_or(INVALID)?);
            explicit(name, &expected, entries)
        })
        .collect()
}

fn explicit(name: &str, expected: &Path, entries: &[Value]) -> Result<Value, String> {
    let mut matched = entries
        .iter()
        .filter(|e| e["name"] == name && e["enabled"] == true);
    let skill = matched.next().ok_or_else(|| {
        format!(
            "Codex не видит включённый {name}. Проверь настройки или сними отметку в контексте."
        )
    })?;
    let path = skill["path"].as_str().ok_or(INVALID)?;
    let resolved = Path::new(path);
    if matched.next().is_some()
        || skill["scope"] != "repo"
        || !resolved.is_absolute()
        || (resolved != expected && resolved.canonicalize().map_err(|_| INVALID)? != expected)
    {
        return Err(INVALID.into());
    }
    Ok(json!({"type":"skill","name":name,"path":path}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs, sync::atomic::AtomicBool};
    #[test]
    fn only_a_unique_enabled_project_skill_can_be_selected() {
        let id = "herness-regression";
        let path = env::current_dir().unwrap().join("SKILL.md");
        let entry = json!({"name":id,"path":path,"enabled":true,"scope":"repo"});
        let select = |items: &[Value]| explicit(id, &path, items);
        assert_eq!(
            select(std::slice::from_ref(&entry)).unwrap(),
            json!({"type":"skill","name":id,"path":path})
        );
        assert!(select(&[entry.clone(), entry.clone()]).is_err());
        assert!(select(&[]).is_err());
        for (key, value) in [
            ("path", json!("SKILL.md")),
            ("path", json!(path.with_file_name("other"))),
            ("scope", json!("user")),
            ("enabled", json!(false)),
            ("name", json!("other")),
        ] {
            let mut item = entry.clone();
            item[key] = value;
            assert!(select(&[item]).is_err());
        }
    }

    #[test]
    #[ignore = "requires local Codex CLI, checks skill discovery without launching a turn"]
    fn inspect_installed_codex_skills() {
        let tmp = env::temp_dir().join(format!(
            "herness-skill-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&tmp).unwrap();
        let root = tmp.canonicalize().unwrap();
        let cwd = root.to_str().unwrap();
        let data = crate::skills::catalog(cwd).unwrap();
        let mut ids = vec![];
        for item in data["items"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            crate::skills::install(cwd, id, item["sha256"].as_str().unwrap()).unwrap();
            ids.push(id.to_owned());
        }
        let cancel = AtomicBool::new(false);
        let mut sink = |_: Value| {};
        let mut server = Server::open(&cancel, &mut sink).unwrap();
        for group in ids.chunks(5) {
            let found = resolve(&mut server, cwd, group).unwrap();
            assert_eq!(found.len(), group.len());
        }
        assert_eq!(ids.len(), 8);
        let first = &ids[0];
        let path = root.join(".agents/skills").join(first).join("SKILL.md");
        fs::write(path, "---\nname: changed\ndescription: test\n---\n").unwrap();
        assert!(resolve(&mut server, cwd, &ids[..1]).is_err());
        drop(server);
        fs::remove_dir_all(tmp).unwrap();
    }
}
