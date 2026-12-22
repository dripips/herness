fn main() {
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
