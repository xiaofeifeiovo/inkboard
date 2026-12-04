//! Drops the wasm `name` section (≈40 % of the binary) from the shipped module.
//! wasm-bindgen only relies on exports and its own custom sections, which `--strip-all` keeps.
fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32")
        && std::env::var("PROFILE").as_deref() == Ok("release")
    {
        println!("cargo::rustc-link-arg-cdylib=--strip-all");
    }
}
