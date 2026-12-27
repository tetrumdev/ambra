#!/usr/bin/env bash
# Builds the native networking library before CocoaPods or Gradle links it.
set -euo pipefail
if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
  . "$HOME/.cargo/env"
fi
# Tailcat is built with Go, at the version in crates/ambra-net/tailcat/go.mod.
if [ "$EAS_BUILD_PLATFORM" = ios ] && ! go version 2>/dev/null | grep -q "go1.27.4"; then
  case "$(uname -m)" in arm64) go_arch=arm64 ;; *) go_arch=amd64 ;; esac
  mkdir -p "$HOME/.go-sdk"
  curl -sSfL "https://go.dev/dl/go1.27.4.darwin-$go_arch.tar.gz" | tar -C "$HOME/.go-sdk" -xz
  export PATH="$HOME/.go-sdk/go/bin:$PATH"
fi
bash scripts/build-network.sh "$EAS_BUILD_PLATFORM"
