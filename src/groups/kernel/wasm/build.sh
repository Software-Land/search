#!/bin/sh
# Reproducible WASM kernel build (Phase 5). Requires rustc with the
# wasm32-unknown-unknown target (rustup target add wasm32-unknown-unknown).
# No crates, no npm deps: single-file rustc cdylib build, then base64-embed
# the bytes as wasmBytes.ts (committed) so the shipped TS needs no .wasm
# file loading and works under CSPs that block instantiateStreaming/file
# fetch but allow WebAssembly.instantiate on bytes.
set -eu
cd "$(dirname "$0")"
rustc --target wasm32-unknown-unknown --crate-type cdylib \
  -C opt-level=3 -C lto=fat -C panic=abort -C strip=symbols \
  --edition 2021 -o kernel.wasm kernel.rs
node gen-bytes.mjs kernel.wasm wasmBytes.ts
echo "built kernel.wasm ($(wc -c < kernel.wasm) bytes) -> wasmBytes.ts"
