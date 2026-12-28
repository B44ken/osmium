#!/bin/sh
# installs or updates osmium on a mac: curl -fsSL https://osm.boratto.ca/install.sh | sh
# OSM_DIR picks the folder for the code. no sudo, and safe to run again.

say() { printf '%s\n' "$*"; }
die() { printf '\n%s\n' "$*" >&2; exit 1; }

# all in a function, called by the last line, so a download that is cut off runs nothing
main() {
  set -eu
  repo=https://github.com/B44ken/osmium.git
  bin="$HOME/.local/bin/osm"
  app="$HOME/Applications/Osmium.app"

  # look at everything first, so a missing tool leaves nothing half done
  [ "$(uname -s)" = Darwin ] || die "this script is for macs. for windows, see https://osm.boratto.ca"
  macos=$(sw_vers -productVersion)
  [ "${macos%%.*}" -ge 26 ] || die "osmium needs macos 26 or newer, and this is $macos."
  # git and swiftc are only stand-ins that open a dialog until these are installed
  xcode-select -p >/dev/null 2>&1 || die "osmium needs apple's command line tools (git and swift). run this, then try again:
  xcode-select --install"
  sdk=$(xcrun --sdk macosx --show-sdk-version 2>/dev/null) || sdk=0
  [ "${sdk%%.*}" -ge 26 ] || die "apple's command line tools are too old to build for macos 26. update them in system settings > general > software update, then try again."
  node=$(node -p 'process.versions.node' 2>/dev/null) || node=0
  [ "${node%%.*}" -ge 22 ] || die "osmium needs node 22 or newer. get it from https://nodejs.org, or run this, then try again:
  brew install node"

  # an osm that is already here: ours says where the code is, and anyone else's is left alone
  dir="${OSM_DIR:-}"
  if [ -L "$bin" ]; then
    old=$(readlink "$bin")
    case "$old" in
      */core/cmd/osm.ts) old="${old%/core/cmd/osm.ts}" ;;
      *) die "$bin is already a link to $old. move it away, then try again." ;;
    esac
    if [ -z "$dir" ] && [ -d "$old" ]; then dir="$old"; fi
  elif [ -e "$bin" ]; then
    die "$bin already exists and isn't osmium's. move it away, then try again."
  fi
  dir="${dir:-$HOME/.local/share/osmium}"
  case "$dir" in /*) ;; *) dir="$PWD/$dir" ;; esac

  PATH="$PATH:${BUN_INSTALL:-$HOME/.bun}/bin"
  if ! command -v bun >/dev/null 2>&1; then
    say "osmium runs on bun, which isn't here. installing it from https://bun.sh/install"
    script=$(curl -fsSL https://bun.sh/install) || die "could not download bun. see https://bun.sh"
    bash -c "$script" </dev/null
    command -v bun >/dev/null 2>&1 || die "bun did not install. see https://bun.sh"
  fi
  bun -e 'process.exit(Bun.semver.satisfies(Bun.version, ">=1.4.0") ? 0 : 1)' || die "osmium needs bun 1.4 or newer, and this is $(bun --version). run this, then try again:
  bun upgrade"

  if [ -e "$dir/.git" ]; then
    [ -f "$dir/core/cmd/osm.ts" ] || die "$dir is a git repository, but not a whole osmium. move it away, or set OSM_DIR to another folder."
    say "updating $dir"
    git -C "$dir" pull --ff-only || die "could not update $dir; git says why above. your changes there are as you left them."
  else
    if [ -e "$dir" ] && [ -n "$(ls -A "$dir")" ]; then die "$dir already exists and isn't osmium. move it away, or set OSM_DIR to another folder."; fi
    say "downloading osmium to $dir"
    git clone "$repo" "$dir"
  fi

  say "installing dependencies (about 1 gb)"
  (cd "$dir" && bun install --frozen-lockfile </dev/null)

  if [ -e "$app" ]; then say "replacing $app with a new build"; else say "building $app"; fi
  mkdir -p "$HOME/Applications"
  "$dir/platform/mac/mkapp" "$app"

  mkdir -p "$HOME/.local/bin"
  if [ -L "$bin" ] && [ "$(readlink "$bin")" != "$dir/core/cmd/osm.ts" ]; then say "pointing $bin at $dir (it was $(readlink "$bin"))"; fi
  ln -sfn "$dir/core/cmd/osm.ts" "$bin"

  say ""
  say "done. open osmium from ~/Applications, or run: osm term"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*)
      first=$(command -v osm || true)
      [ "$first" = "$bin" ] || say "but $first comes before $bin on your PATH, so \`osm\` runs that one."
      ;;
    *)
      line='export PATH="$HOME/.local/bin:$PATH"'
      case "${SHELL:-}" in
        */zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
        */bash) profile="$HOME/.bash_profile" ;;
        *) profile= ;;
      esac
      if [ -z "$profile" ]; then say "to use \`osm\`, add ~/.local/bin to your PATH."
      else
        if ! grep -qsF "$line" "$profile"; then
          printf '\n# osmium\n%s\n' "$line" >> "$profile"
          say "added ~/.local/bin to your PATH in $profile"
        fi
        say "open a new terminal before using \`osm\`."
      fi
      ;;
  esac
}

main "$@"
