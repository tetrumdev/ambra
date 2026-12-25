fn main() {
    // ARCH=arm does not identify the ARM ISA, and rustc does not emit a v7 cfg feature.
    println!(
        "cargo:rustc-env=AMBRA_SERVER_TARGET={}",
        std::env::var("TARGET").expect("TARGET")
    );
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // macOS asks for a plugin's permissions in the name of the server that started it.
        let plist = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR")).join("Info.plist");
        println!("cargo:rustc-link-arg-bins=-Wl,-sectcreate,__TEXT,__info_plist,{}", plist.display());
        println!("cargo:rerun-if-changed=Info.plist");
    }
}
