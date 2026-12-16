#!/bin/sh
set -eu

executable=$1
shift

if [ "${executable##*/}" = "AMBRA" ]; then
  script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
  source_dir=$(dirname "$script_dir")
  executable_dir=$(CDPATH= cd -- "$(dirname -- "$executable")" && pwd)
  executable_path="$executable_dir/${executable##*/}"
  bundle_path="$executable_dir/AMBRA Dev.app"
  bundle_executable="$bundle_path/Contents/MacOS/AMBRA"

  mkdir -p "$bundle_path/Contents/MacOS" "$bundle_path/Contents/Resources"
  rm -f "$bundle_path/Contents/MacOS/ambra-server"
  cp "$source_dir/Info.plist" "$bundle_path/Contents/Info.plist"
  ln -f "$executable_path" "$bundle_executable"

  # Docks and app switchers read the icon from the bundle, not the runtime Dock tile.
  # The release bundler adds the same key and file name.
  /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string icon" "$bundle_path/Contents/Info.plist"
  bundle_icon="$bundle_path/Contents/Resources/icon.icns"
  if ! cmp -s "$source_dir/icons/macIcon.icns" "$bundle_icon"; then
    cp "$source_dir/icons/macIcon.icns" "$bundle_icon"
    # LaunchServices caches bundle icons; re-register so the new one shows.
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$bundle_path"
  fi

  /usr/bin/codesign \
    --force \
    --sign - \
    --identifier com.tetrum.ambra \
    "$bundle_path"

  exec "$bundle_executable" "$@"
fi

exec "$executable" "$@"
