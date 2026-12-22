//! Build with "node tests/link-harness.mjs --build" from the repository root.
//! Run .tools/link-bridge <temporary app data directory>. One JSON request per line.
#[path = "../src-tauri/src/link.rs"]
mod link;

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

fn output(value: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()
}

fn main() -> io::Result<()> {
    let dir = PathBuf::from(std::env::args_os().nth(1).expect("temporary app directory"));
    std::fs::create_dir_all(&dir)?;
    for line in io::stdin().lock().lines() {
        let result = match serde_json::from_str::<Value>(&line?) {
            Ok(req) if req["op"] == "watch" => {
                let generation = req["generation"].clone();
                link::watch(&dir, move |status| {
                    output(json!({"event":status,"generation":generation})).is_ok()
                })
            }
            Ok(req) if req["op"] == "lan" => {
                let generation = req["generation"].clone();
                link::configure_lan(
                    &dir,
                    req["peers"].clone(),
                    std::net::Ipv4Addr::LOCALHOST,
                    move |event| {
                        output(json!({"event":"lan","value":event,"generation":generation})).is_ok()
                    },
                )
            }
            Ok(req) => link::call(&dir, req),
            Err(_) => Err("Invalid request".to_owned()),
        };
        output(match result {
            Ok(value) => json!({"ok":true,"value":value}),
            Err(error) => json!({"ok":false,"error":error}),
        })?;
    }
    let _ = link::stop_lan();
    Ok(())
}
