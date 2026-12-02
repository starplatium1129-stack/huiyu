fn main() {
    println!("cargo::rerun-if-changed=src/build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Native TLS exports symbols. The executable needs no MSVC import
        // library or .exp sidecar; emitting them also produces linker stdout.
        println!("cargo::rustc-link-arg-bin=huiyu-runtime=/NOIMPLIB");
        println!("cargo::rustc-link-arg-bin=huiyu-runtime=/NOEXP");
    }
}
