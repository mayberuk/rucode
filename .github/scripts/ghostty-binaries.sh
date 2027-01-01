#!/usr/bin/env bash
# Fails unless the committed libghostty-vt files are what the pinned revision gives: web and Android are built
# again from source, iOS is compared with Ghostty's own release. Linux only.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
module=apps/mobile/modules/t3-terminal
android=$module/android/src/main/jniLibs
web=packages/terminal-ghostty/src/vendor
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
failed=0
differs() {
  echo "::error file=$1::$1 is not what the pinned Ghostty revision gives. $2"
  failed=1
}

# Zig 0.17.0's build runner crashes ("General protection exception") while it unpacks packages on a runner
# with few cores, so the ones libghostty-vt needs are unpacked first. The build does not check a package that is
# already there, so each hash must be the pinned one, and only the files `zig fetch` hashed are unpacked.
unpack_packages() {
  local revision source zig url archive hash cache="$scratch/zig-cache"
  revision="$(tr -d '[:space:]' < native/libghostty-vt/VERSION)"
  source="$HOME/.cache/t3code/ghostty-${revision:0:8}"
  zig="$HOME/.cache/t3code/zig-0.17.0/zig"
  if [[ ! -x "$zig" ]]; then
    mkdir -p "$(dirname "$zig")"
    curl -fsSL --retry 3 "https://ziglang.org/download/0.17.0/zig-$(uname -m)-linux-0.17.0.tar.xz" |
      tar -xJ --strip-components=1 -C "$(dirname "$zig")"
  fi
  if [[ ! -d "$source/.git" ]]; then
    git clone --quiet --filter=blob:none --no-checkout https://github.com/ghostty-org/ghostty.git "$source"
    git -C "$source" fetch --quiet --depth=1 origin "$revision"
    git -C "$source" checkout --quiet --detach "$revision"
  fi
  git -C "$source" diff --quiet "$revision" -- '*build.zig.zon' || {
    echo "::error::The package list in $source is not the pinned one."
    exit 1
  }
  for url in $(git -C "$source" grep -hoE 'https://deps\.files\.ghostty\.org/(aro|highway|translate_c|uucode|wuffs)-[^"]+' -- '*build.zig.zon' | sort -u); do
    archive="$scratch/${url##*/}"
    curl -fsSL --retry 3 "$url" -o "$archive"
    hash="$(ZIG_GLOBAL_CACHE_DIR="$cache" "$zig" fetch "$archive")"
    git -C "$source" grep -A1 -hF "\"$url\"" -- '*build.zig.zon' | grep -F ".hash = \"$hash\"" >/dev/null || {
      echo "::error::$url is not the package Ghostty pins."
      exit 1
    }
    [[ ! -d "$source/zig-pkg/$hash" ]] || find "$source/zig-pkg/$hash" -delete
    mkdir -p "$source/zig-pkg/$hash"
    tar -xzf "$cache/p/$hash.tar.gz" -C "$source/zig-pkg/$hash" --strip-components=2
  done
}
export GHOSTTY_ZIG="$HOME/.cache/t3code/zig-0.17.0/zig"
unpack_packages

# "web-ios" or one Android ABI. The Android build script rejects anything else.
target="${1-all}"

if [[ "$target" == web-ios || "$target" == all ]]; then
  ios="$module/scripts/vendor-libghostty-vt-ios.sh"
  version="$(sed -n 's/^version=//p' "$ios")"
  revision="$(tr -d '[:space:]' < native/libghostty-vt/VERSION)"
  [[ "$(sed -n 's/^revision=//p' "$ios")" == "$revision" ]] || differs "$ios" "It pins another revision than native/libghostty-vt/VERSION."
  # A release tag is the only link between the iOS download and the revision the other two are built from.
  tagged="$(git ls-remote https://github.com/ghostty-org/ghostty.git "refs/tags/vt-$version" "refs/tags/vt-$version^{}" | tail -1 | cut -f1)"
  [[ "$tagged" == "$revision" ]] || differs native/libghostty-vt/VERSION "Ghostty's tag vt-$version is $tagged."

  curl -fsSL --retry 3 "https://release.files.ghostty.org/libghostty-vt/$version/ghostty-vt-$version.xcframework.zip" -o "$scratch/ios.zip"
  echo "$(sed -n 's/^sha256=//p' "$ios")  $scratch/ios.zip" | sha256sum -c -
  unzip -q "$scratch/ios.zip" 'ghostty-vt.xcframework/ios-*' -d "$scratch/ios"
  diff -r --exclude Info.plist "$scratch/ios/ghostty-vt.xcframework" "$module/Vendor/libghostty-vt/ghostty-vt.xcframework" ||
    differs "$module/Vendor/libghostty-vt" "Run scripts/vendor-libghostty-vt-ios.sh."

  cp -R "$web" "$scratch/web"
  bash apps/web/scripts/build-libghostty-wasm.sh
  for file in "$web"/*.wasm; do
    cmp "$scratch/web/$(basename "$file")" "$file" || differs "$file" "Run apps/web/scripts/build-libghostty-wasm.sh."
  done
fi

if [[ "$target" != web-ios ]]; then
  if [[ -z "${ANDROID_NDK_HOME:-}" ]] || ! grep -q '^Pkg.Revision = 28\.2\.13676358$' "$ANDROID_NDK_HOME/source.properties"; then
    curl -fsSL --retry 3 https://dl.google.com/android/repository/android-ndk-r28c-linux.zip -o "$scratch/ndk.zip"
    # SHA-1 is what Google publishes for it (dl.google.com/android/repository/repository2-3.xml).
    echo "a7b54a5de87fecd125a17d54f73c446199e72a64  $scratch/ndk.zip" | sha1sum -c -
    unzip -q "$scratch/ndk.zip" -d "$scratch"
    export ANDROID_NDK_HOME="$scratch/android-ndk-r28c"
  fi

  cp -R "$android" "$scratch/android"
  bash "$module/scripts/build-libghostty-android.sh" "$target"

  # The compiler's name in .comment depends on the machine that built it (macOS or Linux), the code does not.
  objcopy="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -name llvm-objcopy -print -quit)"
  for file in "$android"/*/libghostty-vt.so; do
    abi="$(basename "$(dirname "$file")")"
    [[ "$target" == all || "$abi" == "$target" ]] || continue
    "$objcopy" --remove-section .comment "$scratch/android/$abi/libghostty-vt.so" "$scratch/committed"
    "$objcopy" --remove-section .comment "$file" "$scratch/built"
    cmp "$scratch/committed" "$scratch/built" || differs "$file" "Run $module/scripts/build-libghostty-android.sh."
  done
fi

[[ -z "$(git status --porcelain -- native/libghostty-vt)" ]] || differs native/libghostty-vt "The headers differ."
exit "$failed"
