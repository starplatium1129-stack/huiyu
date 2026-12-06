fn main() {
    println!("cargo::rerun-if-changed=src/build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Native TLS exports symbols. Runtime and test executables need no
        // MSVC import library or .exp sidecar. Emitting them also produces linker stdout.
        println!("cargo::rustc-link-arg=/NOIMPLIB");
        println!("cargo::rustc-link-arg=/NOEXP");
    }
}
