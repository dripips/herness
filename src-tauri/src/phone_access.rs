//! Match a one-turn phone confirmation against both the active task and
//! the desktop's saved grant. Never consume a pending local desktop approval.
use crate::{Activity, Value};

pub(crate) fn claim(
    activity: &Activity,
    state: &Value,
    cwd: &str,
    task: &str,
    proof: &Value,
) -> bool {
    let n = &state["network"];
    if n["enabled"] != true
        || proof["access"] != "full"
        || proof["confirmFull"] != true
        || ["peer", "session", "key", "request"].iter().any(|k| {
            proof[k].as_str().is_none_or(|s| {
                s.len() != if *k == "peer" { 64 } else { 32 }
                    || !s.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
            })
        })
    {
        return false;
    }
    let Some(project) = state["projects"]
        .as_array()
        .and_then(|list| list.iter().find(|p| p["cwd"] == cwd))
    else {
        return false;
    };
    if !project["id"].is_string()
        || !project["tasks"].as_array().is_some_and(|tasks| {
            tasks.iter().any(|t| {
                t["id"] == task
                    && t["state"] == "active"
                    && t["phoneRun"] == *proof
                    && t["private"] != true
                    && t["remote"].is_null()
                    && t["portable"].is_null()
                    && t["pending"].is_null()
            })
        })
    {
        return false;
    }
    let Some(peer) = n["peers"].as_array().and_then(|peers| {
        peers
            .iter()
            .find(|p| p["id"] == proof["peer"] && p["session"] == proof["session"])
    }) else {
        return false;
    };
    if !peer["grants"].as_array().is_some_and(|grants| {
        grants.iter().any(|g| {
            g["key"] == proof["key"]
                && g["pid"] == project["id"]
                && g["companion"] == true
                && g["access"] == "project"
                && g["fullAccess"] == true
        })
    }) {
        return false;
    }
    let key = (&proof["session"], &proof["request"]);
    activity
        .phone_claims
        .lock()
        .is_ok_and(|mut used| used.insert((key.0.to_string(), key.1.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn full_requires_a_matching_active_request_and_cannot_spend_a_desktop_grant() {
        let activity = Activity::default();
        let local = ("/demo".to_owned(), "T".to_owned());
        activity.grants.lock().unwrap().insert(local.clone());
        let proof = json!({"peer":"a".repeat(64),"session":"b".repeat(32),"key":"c".repeat(32),"request":"d".repeat(32),"access":"full","confirmFull":true});
        let state = json!({"network":{"enabled":true,"peers":[{"id":proof["peer"],"session":proof["session"],"grants":[{"pid":"project","key":proof["key"],"companion":true,"access":"project","fullAccess":true}]}]},
            "projects":[{"id":"project","cwd":"/demo","tasks":[{"id":"T","state":"active","phoneRun":proof}]}]});
        for path in [
            "/network/enabled",
            "/network/peers/0/session",
            "/network/peers/0/grants/0/fullAccess",
            "/network/peers/0/grants/0/pid",
            "/network/peers/0/grants/0/key",
            "/network/peers/0/grants/0/access",
            "/projects/0/tasks/0/phoneRun/confirmFull",
            "/projects/0/tasks/0/state",
        ] {
            let mut denied = state.clone();
            *denied.pointer_mut(path).unwrap() = Value::Null;
            assert!(!claim(&activity, &denied, "/demo", "T", &proof), "{path}");
        }
        assert!(!claim(&activity, &state, "/other", "T", &proof));
        assert!(claim(&activity, &state, "/demo", "T", &proof));
        assert!(!claim(&activity, &state, "/demo", "T", &proof));
        assert!(activity.grants.lock().unwrap().contains(&local));
    }
}
