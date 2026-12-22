// A reproducible allowlist: never package installed dependencies, server data,
// account files or the rest of the user's checkout in the SSH payload.
fn bundle_relay() -> std::io::Result<()> {
    let output = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let mut archive = tar::Builder::new(std::fs::File::create(output.join("relay.tar"))?);
    for name in [
        "server.mjs",
        "auth.mjs",
        "events.mjs",
        "package.json",
        "package-lock.json",
        "nginx-ip.conf.example",
        "LICENSE",
    ] {
        let path = if name == "LICENSE" {
            "../LICENSE".into()
        } else {
            format!("../relay/{name}")
        };
        println!("cargo::rerun-if-changed={path}");
        let bytes = std::fs::read_to_string(path)?
            .replace("\r\n", "\n")
            .into_bytes();
        let mut header = tar::Header::new_ustar();
        header.set_mode(0o644);
        header.set_size(bytes.len() as u64);
        archive.append_data(&mut header, name, bytes.as_slice())?;
    }
    archive.finish()
}

fn main() {
    bundle_relay().expect("Cannot package Herness Relay");
    println!("cargo::rustc-check-cfg=cfg(bundled_graphify)");
    let target = match (
        std::env::var("CARGO_CFG_TARGET_OS").as_deref(),
        std::env::var("CARGO_CFG_TARGET_ARCH").as_deref(),
    ) {
        (Ok("macos"), Ok("aarch64")) => Some("mac.zip"),
        (Ok("windows"), Ok("x86_64")) => Some("win.zip"),
        _ => None,
    };
    if let Some(name) = target {
        let zip = std::path::Path::new("../.tools/graph-bundles").join(name);
        println!("cargo::rerun-if-changed={}", zip.display());
        if zip.is_file() {
            println!("cargo::rustc-cfg=bundled_graphify");
            println!(
                "cargo::rustc-env=GRAPHIFY_ARCHIVE={}",
                zip.canonicalize().unwrap().display()
            );
        } else if std::env::var("PROFILE").as_deref() == Ok("release") {
            panic!("Missing embedded Graphify. Run python3 scripts/graph-runtime.py {} before the release build.",name.trim_end_matches(".zip"));
        } else {
            println!("cargo::warning=Graphify archive absent. Prepare scripts/graph-runtime.py before packaging.");
        }
    }
    tauri_build::build()
}
