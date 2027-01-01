#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-$HOME/Android/Sdk}
tools="$sdk/build-tools/36.0.0"
platform="$sdk/platforms/android-36/android.jar"
llvm="$sdk/ndk/27.3.13750724/toolchains/llvm/prebuilt/linux-x86_64"
mkdir -p build
out="$PWD/build"
fetch() {
  if [[ ! -f "$1" ]]; then
    curl -fsSL --retry 3 "$2" -o "$1.part"
    mv "$1.part" "$1"
  fi
  echo "$3  $1" | sha256sum -c
}
fetch build/node-24.20.0-0.zip https://github.com/digidem/nodejs-mobile/releases/download/v24.20.0-0/nodejs-mobile-android-24.20.0-0.zip f5ffbaf4f2679fa9180b0758c637c2f8fc8828300f95129badf213a028fb37bb
fetch build/node-24.20.0-0-license https://raw.githubusercontent.com/digidem/nodejs-mobile/v24.20.0-0/LICENSE c373dabed995013e091b1908996a69a1647ef19d400e6c1fd4b7fb06d8bc0f66
# Host-side JVM tests only. Android provides org.json on the device.
fetch build/json.jar https://repo.maven.apache.org/maven2/org/json/json/20250517/json-20250517.jar 3ea61b2a06e31edf1c91134fe9106b0ebb16628be169f3db75bc7a2b06b45796
mkdir -p build/tests
javac --release 17 -cp build/json.jar -d build/tests src/WakePolicy.java src/FarmingStatus.java src/ControlPlane.java src/AndroidRelease.java tests/*.java
java -ea -cp build/tests:build/json.jar com.jamezrin.lurkloot.FarmingStatusTest
java -ea -cp build/tests:build/json.jar com.jamezrin.lurkloot.WakePolicyTest
java -ea -cp build/tests:build/json.jar com.jamezrin.lurkloot.AndroidReleaseTest
rm -rf build/libnode
unzip -qo build/node-24.20.0-0.zip -d build/libnode
rm -rf build/{assets,classes,lib,generated}
mkdir -p build/{assets,classes,generated}
pnpm --filter @lurkloot/app-ui build
cp -r ../app-ui/dist build/assets/app
cp src/start.cjs build/assets/
cp ../../LICENSE ../../LICENSES/Apache-2.0.txt build/assets/
cp build/node-24.20.0-0-license build/assets/node-license
cp "$llvm/NOTICE" build/assets/ndk-notice
(cd ../cli && pnpm exec esbuild src/index.ts --bundle --platform=node --format=cjs --target=node24 \
  --main-fields=module,main --alias:string-width=../android/src/terminal-width.mjs --external:impit --external:bufferutil --external:utf-8-validate \
  --define:__LURKLOOT_ANDROID__=true --define:import.meta.url=__lurklootModuleUrl --banner:js='const __lurklootModuleUrl = require("node:url").pathToFileURL(__filename).href;' \
  --metafile="$out/meta.json" --outfile="$out/assets/cli.cjs")
node notices.mjs
node smoke.mjs
for abi in arm64-v8a x86_64; do
  triple=aarch64-linux-android
  if [[ "$abi" == x86_64 ]]; then triple=x86_64-linux-android; fi
  dir=build/lib/$abi
  mkdir -p "$dir"
  cp "build/libnode/bin/$abi/libnode.so" "$llvm/sysroot/usr/lib/$triple/libc++_shared.so" "$dir/"
  "$llvm/bin/${triple}29-clang++" -std=c++20 -shared -fPIC -O2 -Wl,-z,max-page-size=16384 \
    -Ibuild/libnode/include/node src/bridge.cpp -L"$dir" -lnode -o "$dir/libengine.so"
done
# CI hands the aligned APK to a separate signing job. The local debug
# package stays independently installable and never needs the alpha key.
link_args=()
label=LurkLoot
if [[ "${ANDROID_CI:-}" == true ]]; then
  version=$(node -p "require('../../package.json').version")
  code=$(java -cp build/tests:build/json.jar com.jamezrin.lurkloot.VersionCode "$version")
  package=com.jamezrin.lurkloot.alpha
  label="LurkLoot Alpha"
  if [[ -n "${ANDROID_TEST_RUN:-}" ]]; then
    package=com.jamezrin.lurkloot.test
    label="LurkLoot Test"
    [[ "$ANDROID_TEST_RUN" =~ ^[1-9][0-9]*$ ]] || exit 1
    version="$version-test.$ANDROID_TEST_RUN"
  fi
  link_args=(--rename-manifest-package "$package"
    --replace-version --version-code "$code" --version-name "$version")
fi
cp -r res build/generated/res
mkdir -p build/generated/res/values
printf '<resources><string name="app_name">%s</string></resources>\n' "$label" > build/generated/res/values/app.xml
cp build/assets/app/icon-128.png build/generated/res/drawable/icon.png
"$tools/aapt2" compile --dir build/generated/res -o build/res.zip
"$tools/aapt2" link -I "$platform" --manifest AndroidManifest.xml --java build/generated \
  "${link_args[@]}" -A build/assets -o build/base.apk build/res.zip
javac --release 17 -classpath "$platform" -d build/classes src/*.java build/generated/com/jamezrin/lurkloot/R.java
"$tools/d8" --min-api 29 --lib "$platform" --output build build/classes/com/jamezrin/lurkloot/*.class
(cd build && zip -qr base.apk classes.dex lib)
"$tools/zipalign" -P 16 -f 4 build/base.apk build/aligned.apk
bash check-pages.sh build/aligned.apk
# Check the compiled manifest. Adding dataSync back would restore the time cap.
"$tools/aapt2" dump xmltree build/aligned.apk --file AndroidManifest.xml > build/manifest.txt
grep -Fq 'android.permission.FOREGROUND_SERVICE_SPECIAL_USE' build/manifest.txt
grep -Fq 'android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE' build/manifest.txt
grep -Eq 'android:foregroundServiceType.*=0x40000000$' build/manifest.txt
if [[ "${ANDROID_CI:-}" == true ]]; then
  "$tools/aapt2" dump badging build/aligned.apk > build/badging.txt
  grep -F "package: name='$package' versionCode='$code' versionName='$version'" build/badging.txt
  grep -F "launchable-activity: name='com.jamezrin.lurkloot.MainActivity'" build/badging.txt
  exit 0
fi
if [[ ! -f build/debug.p12 ]]; then
  keytool -genkeypair -keystore build/debug.p12 -storepass android -alias debug -keyalg RSA \
    -validity 3650 -dname "CN=LurkLoot Local Test"
fi
"$tools/apksigner" sign --ks build/debug.p12 --ks-pass pass:android --out build/lurkloot.apk build/aligned.apk
"$tools/apksigner" verify build/lurkloot.apk
