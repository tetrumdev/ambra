fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        build_macos_reroute();
    }
    let mut windows = tauri_build::WindowsAttributes::new();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // Tauri links dialogs from Common Controls 6, which only loads through an app manifest.
        // The linker embeds Tauri's usual manifest in every executable, so unit test binaries
        // start too; tauri_build then leaves it out of the app's resources to avoid a second copy.
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        windows = tauri_build::WindowsAttributes::new_without_app_manifest();
    }
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("failed to run the Tauri build script");
}

/// Compiles `native_audio/reroute.m`, the Core Audio taps that time audio another app reroutes.
fn build_macos_reroute() {
    use std::{path::PathBuf, process::Command};
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    let object = out.join("reroute.o");
    let archive = out.join("libambra_reroute.a");
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("unsupported macOS architecture"),
    };
    let status = Command::new("xcrun")
        .args(["clang", "-arch", arch, "-fobjc-arc", "-std=c11", "-mmacosx-version-min=11.0", "-O2", "-c", "src/native_audio/reroute.m", "-o"])
        .arg(&object)
        .status()
        .expect("macOS builds require Xcode command line tools");
    assert!(status.success(), "could not compile the Core Audio reroute timing");
    let status = Command::new("xcrun").args(["ar", "crs"]).arg(&archive).arg(&object).status().expect("could not archive the reroute timing");
    assert!(status.success(), "could not archive the Core Audio reroute timing");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=ambra_reroute");
    // Objective-C @available checks call Clang's runtime, which rustc does not add.
    let resource = Command::new("xcrun").args(["clang", "--print-resource-dir"]).output().expect("could not locate the Clang runtime");
    assert!(resource.status.success(), "could not locate the Clang runtime");
    let runtime = PathBuf::from(String::from_utf8(resource.stdout).unwrap().trim()).join("lib/darwin/libclang_rt.osx.a");
    assert!(runtime.is_file(), "missing Clang runtime: {}", runtime.display());
    println!("cargo:rustc-link-arg={}", runtime.display());
    println!("cargo:rustc-link-lib=framework=CoreAudio");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rerun-if-changed=src/native_audio/reroute.m");
}
