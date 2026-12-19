#!/usr/bin/env bash
# Check the actual packaged libraries. ZIP alignment alone cannot fix ELF
# segments built for 4 KB pages, even with extractNativeLibs enabled.
set -euo pipefail
apk=${1:?expected APK}
sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
readelf="$sdk/ndk/27.3.13750724/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf"
"$sdk/build-tools/36.0.0/zipalign" -c -P 16 4 "$apk"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -q "$apk" 'lib/*/*.so' -d "$tmp"
for abi in arm64-v8a x86_64; do
  for lib in node engine c++_shared; do
    test -s "$tmp/lib/$abi/lib$lib.so"
  done
done
for file in "$tmp"/lib/*/*.so; do
  "$readelf" -lW "$file" > "$tmp/headers"
  loads=0
  while read -r type offset address rest; do
    [[ "$type" == LOAD ]] || continue
    alignment=${rest##* }
    if (( alignment < 16384 || (address - offset) % 16384 != 0 )); then
      echo "Incompatible 16 KB LOAD segment in ${file#"$tmp/"} at $offset ($alignment)" >&2
      exit 1
    fi
    loads=$((loads + 1))
  done < "$tmp/headers"
  test "$loads" -gt 0
  echo "16 KB compatible: ${file#"$tmp/"}"
done
