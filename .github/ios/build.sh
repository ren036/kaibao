#!/usr/bin/env bash
set -euo pipefail

version=1.0.0
if [[ "${GITHUB_REF_TYPE:-}" == tag && "${GITHUB_REF_NAME}" =~ ^v([0-9]+\.[0-9]+\.[0-9]+) ]]; then
  version="${BASH_REMATCH[1]}"
fi

assets=ios/App/App/Assets.xcassets
icon=www/assets/icon-512.png
sips -z 1024 1024 "$icon" --out "$assets/AppIcon.appiconset/AppIcon-512@2x.png"
for image in "$assets"/Splash.imageset/*.png; do
  sips -p 2732 2732 --padColor EEEDF6 "$icon" --out "$image"
done

# cap add generates the delegate on each clean build. Relay UIKit warnings
# to the active archive job without exposing a new native bridge method.
delegate=ios/App/App/AppDelegate.swift
if ! grep -q 'kaibao-memory-warning' "$delegate"; then
  cat >> "$delegate" <<'SWIFT'

import WebKit
extension AppDelegate {
    func applicationDidReceiveMemoryWarning(_ application: UIApplication) {
        for case let scene as UIWindowScene in application.connectedScenes {
            for window in scene.windows {
                guard let root = window.rootViewController as? CAPBridgeViewController else { continue }
                root.webView?.evaluateJavaScript("window.dispatchEvent(new Event('kaibao-memory-warning')); void 0", completionHandler: nil)
            }
        }
    }
}
SWIFT
fi

node configure-native.mjs
cp Podfile ios/App/Podfile
pod install --project-directory=ios/App
export IPHONEOS_DEPLOYMENT_TARGET=15.0
cargo +stable build --manifest-path stream/Cargo.toml --locked --release \
  --target-dir stream/target --target aarch64-apple-ios
cp stream/target/aarch64-apple-ios/release/libkaibao_stream.a ios/App/KaibaoNative/
xcrun lipo ios/App/KaibaoNative/libkaibao_stream.a -verify_arch arm64
xcodebuild -version
xcodebuild -quiet -workspace ios/App/App.xcworkspace -scheme App \
  -configuration Release -destination 'generic/platform=iOS' \
  -derivedDataPath "$PWD/build" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="${GITHUB_RUN_NUMBER:-1}" build

app=build/Build/Products/Release-iphoneos/App.app
plutil -lint "$app/Info.plist"
plutil -lint "$app/PrivacyInfo.xcprivacy"
extension="$app/PlugIns/KaibaoShare.appex"
plutil -lint "$extension/Info.plist"
test "$(plutil -extract NSExtension.NSExtensionPointIdentifier raw "$extension/Info.plist")" = com.apple.share-services
test "$(plutil -extract CFBundleIdentifier raw "$extension/Info.plist")" = com.ren036.kaibao.share
xcrun lipo "$extension/KaibaoShare" -verify_arch arm64
test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = com.ren036.kaibao
xcrun lipo "$app/App" -verify_arch arm64
grep -q '"LiveUpdatePlugin"' "$app/capacitor.config.json"
test -d "$app/SJVideoPlayer.bundle"
test -d "$app/SJBaseVideoPlayerResources.bundle"
for file in index.html memory.js worker.js save.js native-store.js native-video.js updates.js version.js vendor/libarchive.wasm vendor/pdf/pdf.worker.min.js; do
  test -s "$app/public/$file"
done

staging=$(mktemp -d)
mkdir "$staging/Payload"
ditto "$app" "$staging/Payload/App.app"
ipa="${RUNNER_TEMP:-$PWD/build}/Kaibao-unsigned.ipa"
ditto -c -k --norsrc --keepParent "$staging/Payload" "$ipa"
unzip -tq "$ipa"
unzip -Z1 "$ipa" | grep -Fx 'Payload/App.app/App'
shasum -a 256 "$ipa"
