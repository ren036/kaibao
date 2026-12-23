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

xcodebuild -version
xcodebuild -quiet -project ios/App/App.xcodeproj -scheme App \
  -configuration Release -destination 'generic/platform=iOS' \
  -derivedDataPath "$PWD/build" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="${GITHUB_RUN_NUMBER:-1}" build

app=build/Build/Products/Release-iphoneos/App.app
plutil -lint "$app/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = com.ren036.kaibao
xcrun lipo "$app/App" -verify_arch arm64
grep -q '"LiveUpdatePlugin"' "$app/capacitor.config.json"
for file in index.html worker.js save.js updates.js version.js vendor/libarchive.wasm vendor/pdf/pdf.worker.min.js; do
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
