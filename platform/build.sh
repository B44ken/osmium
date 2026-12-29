#!/bin/sh
# makes a release in dist/: sh platform/build.sh [darwin-arm64]
# or linux-x64 or linux-arm64, which need docker, for the window. nobody has tried darwin-x64 and windows-x64 yet
# to release: bun install --frozen-lockfile, run this for darwin-arm64, linux-x64 and linux-arm64, then
# gh release create vN dist/osmium-*. all three each time, as site/install downloads from the latest release
set -e
cd "$(dirname "$0")/.."
target="${1:-darwin-arm64}" shell=core/client/shell
file="osmium-$target.tar.gz" stage="$PWD/dist/$target" bun="bun-$target"
rm -rf dist/core "$stage"
mkdir -p "dist/$shell" "$stage"
# what a mac's tar adds would be ._ files on linux, and a warning about each. so this, and --no-xattrs below
export COPYFILE_DISABLE=1

# what core/paths.ts finds at `root` inside the executable
bun build $shell/client.ts core/client/editor/client.ts --target browser --root . --outdir dist
touch dist/core/client/editor/client.css   # its styles are in its script, but paths.ts reads both
cp -R $shell/icons $shell/sw.js $shell/manifest.webmanifest "dist/$shell"
# an x64 linux gets bun's baseline build, which also runs without avx2
[ "$target" != linux-x64 ] || bun="$bun-baseline"
bun build core/cmd/osm.ts --compile --target "$bun" --outfile "$stage/osm" --minify --format esm --bytecode \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig --asset dist/core --asset osm.yaml --asset package.json --asset bun.lock

case "$target" in
darwin-*)
    ARCH="$(echo "${target#*-}" | sed 's|x64|x86_64|')" sh platform/mac/mkapp "$stage/Osmium.app" "$stage/osm"
    rm "$stage/osm" ;;
linux-*)
    # the window. debian 12 is the oldest with webkitgtk-6.0, and what is linked there also runs on anything newer.
    # it goes in and out through pipes, as docker may not see this folder
    tar -c --no-xattrs --exclude build -C platform/linux . | docker run --rm -i --platform "$(echo "$target" | sed 's|-|/|; s|x64|amd64|')" debian:12 sh -ec '
        mkdir /linux && tar -x -C /linux && exec 3>&1 >&2 && export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq
        apt-get install -qq --no-install-recommends gcc libc6-dev pkg-config libgtk-4-dev libwebkitgtk-6.0-dev >/dev/null
        sh /linux/build.sh /osmium && cat /osmium >&3' > "$stage/osmium"
    chmod +x "$stage/osmium"
    # what site/install puts in the app menu
    cp platform/linux/com.brad.osmium.desktop "$stage"
    cp $shell/icons/icon-512.png "$stage/com.brad.osmium.png" ;;
esac
cd dist
tar --numeric-owner --no-xattrs -czf "$file" -C "$stage" .
shasum -a 256 "$file" > "$file.sha256"
rm -rf core "$stage"
echo "dist/$file"
