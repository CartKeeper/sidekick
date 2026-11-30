#!/bin/sh
# Post-build steps for the macOS app bundle.
#
#   sh scripts/mac-app.sh finalize   # after electron-builder: fix Info.plist and sign
#   sh scripts/mac-app.sh install    # copy the finalized bundle into /Applications
set -eu

# electron-builder builds for Node's arch and names the output folder after it:
# release/mac on Intel, release/mac-arm64 on Apple Silicon.
case "$(node -p process.arch)" in
  arm64) APP=release/mac-arm64/Sidekick.app ;;
  *) APP=release/mac/Sidekick.app ;;
esac

if [ ! -d "$APP" ]; then
  echo "mac-app: no app bundle at $APP (run electron-builder --mac first)" >&2
  exit 1
fi

case "${1:-}" in
  finalize)
    plutil -remove ElectronAsarIntegrity "$APP/Contents/Info.plist" 2>/dev/null || true
    # mac.identity is null, so electron-builder skips signing, and the plist edit
    # breaks Electron's original signature. Apple Silicon won't run a bundle with
    # a broken signature, so re-sign it ad hoc.
    codesign --force --deep --sign - "$APP"
    codesign --verify --deep --strict "$APP"
    echo "mac-app: finalized $APP"
    ;;
  install)
    rm -rf /Applications/Sidekick.app
    # ditto keeps the framework symlinks inside the bundle intact.
    ditto "$APP" /Applications/Sidekick.app
    xattr -cr /Applications/Sidekick.app
    echo "mac-app: installed /Applications/Sidekick.app"
    ;;
  *)
    echo "usage: sh scripts/mac-app.sh finalize|install" >&2
    exit 2
    ;;
esac
