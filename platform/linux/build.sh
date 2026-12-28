#!/bin/sh
# builds platform/linux/build/osmium and adds it to the app menu. `osm` runs this too, when the window's source has changed
set -e
cd "$(dirname "$0")"
root=$(cd ../.. && pwd)
libs="gtk4 webkitgtk-6.0 libsoup-3.0"
if ! command -v cc >/dev/null || ! pkg-config --exists $libs 2>/dev/null; then
    echo "osmium: its window needs a C compiler, gtk4 and webkitgtk-6.0
  debian, ubuntu:  sudo apt install gcc libc6-dev pkg-config libgtk-4-dev libwebkitgtk-6.0-dev
  fedora:          sudo dnf install gcc pkgconf-pkg-config gtk4-devel webkitgtk6.0-devel
  arch:            sudo pacman -S gcc pkgconf gtk4 webkitgtk-6.0" >&2
    exit 1
fi
bun=$(command -v bun) || { echo "osmium: bun is not on PATH" >&2; exit 1; }

# built beside the old one, which stays as it is if this fails
mkdir -p build
cc -O2 -Wall -Wno-unused-parameter osmium.c -o build/osmium.new $(pkg-config --cflags --libs $libs)
# desktop launchers may start apps with a bare PATH, so this notes the one of your terminal
printf '#!/bin/sh\nPATH="%s" exec "%s" "%s/core/cmd/osm.ts" "$@"\n' "$PATH" "$bun" "$root" > build/osm
chmod +x build/osm
mv build/osmium.new build/osmium
# without its sandbox webkit dies on start, so no window is better than that one
if ! build/osmium --sandbox 2>/dev/null; then
    rm build/osmium
    echo "osmium: this system does not let its window use a sandbox (ubuntu 23.10 and newer). allow it once, then run this again:
  printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile osmium \"$PWD/build/osmium\" flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/osmium && sudo apparmor_parser -r /etc/apparmor.d/osmium" >&2
    exit 1
fi

data="${XDG_DATA_HOME:-$HOME/.local/share}"
mkdir -p "$data/applications" "$data/icons/hicolor/512x512/apps"
cp "$root/core/client/shell/icons/icon-512.png" "$data/icons/hicolor/512x512/apps/com.brad.osmium.png"
cat > "$data/applications/com.brad.osmium.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Osmium
Comment=terminal, editor and agents
Exec="$PWD/build/osmium" %F
Icon=com.brad.osmium
Terminal=false
Categories=Development;TextEditor;
StartupWMClass=com.brad.osmium
StartupNotify=true
MimeType=text/plain;text/markdown;text/html;text/css;text/csv;text/xml;text/x-python;text/x-csrc;text/x-chdr;text/x-c++src;text/x-c++hdr;text/x-java;text/x-go;text/rust;text/javascript;text/typescript;text/vnd.trolltech.linguist;text/x-log;application/javascript;application/json;application/toml;application/x-yaml;application/yaml;application/xml;application/x-shellscript;application/x-zerosize;
DESKTOP
if command -v update-desktop-database >/dev/null; then update-desktop-database "$data/applications" || true; fi
echo "installed $PWD/build/osmium"
