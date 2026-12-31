#!/bin/bash
# Builds the matcher with the compiler of the Android NDK, version 27. Run it after a change to matcher.c, and commit the result
set -eu
cd "$(dirname "$0")"
tools=$(ls -d "${ANDROID_NDK_HOME:?Set it to the folder of the Android NDK}"/toolchains/llvm/prebuilt/*/bin)
object=$(mktemp)
trap 'rm "$object"' EXIT
"$tools/clang" --target=wasm32 -Os -Wall -Werror -ffreestanding -fno-builtin -nostdlib -c matcher.c -o "$object"
"$tools/wasm-ld" --no-entry --strip-all "$object" -o ../android/src/main/assets/receive-matcher.wasm
