#!/bin/sh
set -eu

REPO="zion-off/blanc-d1"
WEB="${BLANC_D1_DOWNLOAD_URL:-https://github.com}"
MIRROR="${BLANC_D1_DOWNLOAD_URL:-}"
PREFIX="${BLANC_D1_PREFIX:-}"
RELEASE="${BLANC_D1_RELEASE:-}"
TOOL="blanc-store-d1-install"
PROGRAM="blanc-store-d1"
EX_FAILURE=1
EX_USAGE=2
EX_CANCELLED=130
EX_TERMINATED=143

QUIET=0
VERBOSE=0
WORK=
DOWNLOAD_PID=
CURSOR_HIDDEN=0
ANIMATE=0
HTTP=
USE_GH=0
OS=
ARCH=
BIN=
ESC=$(printf '\033')
C_OFF=
C_BOLD=
C_DIM=
C_GRAY=
C_BLUE=
C_GREEN=
C_AMBER=
C_RED=
C_BADGE=

usage() {
  cat <<'EOF'
Usage:
  sh install.sh [OPTION]...

Options:
      --prefix DIR        install under DIR (default ~/.local)
      --release VERSION   install this release instead of the latest
  -q, --quiet             print only warnings and errors
  -v, --verbose           print every address that is fetched
  -h, --help              print this help and exit

Installs the latest release of blanc-store-d1, the program that lets blanc keep
its lists in Cloudflare D1. Run it again to update.

When the gh CLI is signed in to github.com, or has a token in GH_TOKEN or
GITHUB_TOKEN, releases are read and downloaded with it. Otherwise, or when gh
fails, they are downloaded without authentication.

Environment:
  BLANC_D1_PREFIX    same as --prefix
  BLANC_D1_RELEASE   same as --release
  BLANC_D1_DOWNLOAD_URL
                     where releases are downloaded from (default https://github.com)
  NO_COLOR           turn off color

Examples:
  curl -fsSL https://raw.githubusercontent.com/zion-off/blanc-d1/main/install.sh | sh
  sh install.sh --prefix /usr/local
EOF
}

usage_error() {
  printf '%s: %s; try '\''sh install.sh --help'\''\n' "$TOOL" "$1" >&2
  exit "$EX_USAGE"
}

apply_short_options() {
  chars=$1
  while [ -n "$chars" ]; do
    rest=${chars#?}
    c=${chars%"$rest"}
    case $c in
      h) usage; exit 0 ;;
      q) QUIET=1 ;;
      v) VERBOSE=1 ;;
      *) usage_error "unknown option '-$c'" ;;
    esac
    chars=$rest
  done
}

parse_args() {
  while [ $# -gt 0 ]; do
    case $1 in
      -h|--help) usage; exit 0 ;;
      -q|--quiet) QUIET=1 ;;
      -v|--verbose) VERBOSE=1 ;;
      --prefix)
        [ $# -ge 2 ] || usage_error "option '--prefix' needs a value"
        PREFIX=$2
        shift ;;
      --prefix=*) PREFIX=${1#--prefix=} ;;
      --release)
        [ $# -ge 2 ] || usage_error "option '--release' needs a value"
        RELEASE=$2
        shift ;;
      --release=*) RELEASE=${1#--release=} ;;
      --) shift; break ;;
      --*) usage_error "unknown option '$1'" ;;
      -?*) apply_short_options "${1#-}" ;;
      *) usage_error "unexpected argument '$1'" ;;
    esac
    shift
  done
  [ $# -eq 0 ] || usage_error "unexpected argument '$1'"
  if [ -z "$PREFIX" ]; then
    [ -n "${HOME:-}" ] || usage_error "HOME is not set; pass --prefix"
    PREFIX=$HOME/.local
  fi
  RELEASE=${RELEASE#v}
  BIN=$PREFIX/bin
}

setup_style() {
  if [ -n "${TERM:-}" ] && [ "$TERM" != dumb ] && [ -t 2 ]; then
    ANIMATE=1
  fi
  if [ "$ANIMATE" = 1 ] && [ -z "${NO_COLOR:-}" ]; then
    C_OFF="${ESC}[0m"
    C_BOLD="${ESC}[1m"
    C_DIM="${ESC}[2m"
    C_GRAY="${ESC}[90m"
    case ${COLORTERM:-} in
      truecolor|24bit)
        C_BLUE="${ESC}[38;2;92;159;212m"
        C_GREEN="${ESC}[38;2;63;185;80m"
        C_AMBER="${ESC}[38;2;249;167;62m"
        C_RED="${ESC}[38;2;229;83;75m"
        C_BADGE="${ESC}[1;97;48;2;38;75;150m" ;;
      *)
        C_BLUE="${ESC}[34m"
        C_GREEN="${ESC}[32m"
        C_AMBER="${ESC}[33m"
        C_RED="${ESC}[31m"
        C_BADGE="${ESC}[1;97;44m" ;;
    esac
  fi
}

tilde() {
  home=${HOME:-}
  if [ -n "$home" ]; then
    case $1 in
      "$home"/*) printf '~%s' "${1#"$home"}"; return 0 ;;
    esac
  fi
  printf '%s' "$1"
}

shell_path() {
  shown=$(tilde "$1")
  case $shown in
    "~"/*) printf '%sHOME%s' '$' "${shown#\~}" ;;
    *) printf '%s' "$shown" ;;
  esac
}

line() {
  printf '%s\n' "$1" >&2
}

quiet() {
  [ "$QUIET" = 1 ]
}

gutter() {
  line "  ${C_GRAY}│${C_OFF}"
}

intro() {
  if quiet; then
    return 0
  fi
  line "  ${C_GRAY}┌${C_OFF}  ${C_BADGE} blanc-store-d1 ${C_OFF}  install"
}

step() {
  if quiet; then
    return 0
  fi
  gutter
  line "  ${C_BLUE}●${C_OFF}  ${C_BOLD}$1${C_OFF}"
}

ok() {
  if quiet; then
    return 0
  fi
  line "  ${C_GRAY}│${C_OFF}  ${C_GREEN}✔${C_OFF}  $1"
}

debug() {
  [ "$VERBOSE" = 1 ] || return 0
  line "  ${C_GRAY}│${C_OFF}  ${C_DIM}·  $1${C_OFF}"
}

warn() {
  if quiet; then
    line "$TOOL: warning: $1"
    [ -z "${2:-}" ] || line "  $2"
    return 0
  fi
  line "  ${C_GRAY}│${C_OFF}  ${C_AMBER}▲${C_OFF}  ${C_AMBER}$1${C_OFF}"
  [ -z "${2:-}" ] || line "  ${C_GRAY}│     -> $2${C_OFF}"
}

fail() {
  if quiet; then
    line "$TOOL: $1"
    [ -z "${2:-}" ] || line "  $2"
  else
    line "  ${C_GRAY}│${C_OFF}  ${C_RED}■${C_OFF}  ${C_RED}$1${C_OFF}"
    [ -z "${2:-}" ] || line "  ${C_GRAY}│     -> $2${C_OFF}"
    gutter
    line "  ${C_GRAY}└${C_OFF}  Stopped. Fix the problem above and run this again."
  fi
  exit "$EX_FAILURE"
}

outro() {
  if quiet; then
    return 0
  fi
  gutter
  line "  ${C_GRAY}└${C_OFF}  $1"
}

cleanup() {
  if [ -n "$DOWNLOAD_PID" ]; then
    kill "$DOWNLOAD_PID" 2>/dev/null || true
  fi
  if [ "$CURSOR_HIDDEN" = 1 ]; then
    printf '%s[?25h' "$ESC" >&2
  fi
  if [ -n "$WORK" ]; then
    rm -rf "$WORK"
  fi
}

frame() {
  case $(($1 % 10)) in
    0) printf '⠋' ;;
    1) printf '⠙' ;;
    2) printf '⠹' ;;
    3) printf '⠸' ;;
    4) printf '⠼' ;;
    5) printf '⠴' ;;
    6) printf '⠦' ;;
    7) printf '⠧' ;;
    8) printf '⠇' ;;
    9) printf '⠏' ;;
  esac
}

run_slow() {
  label=$1
  shift
  "$@" >"$WORK/stdout" 2>"$WORK/stderr" &
  DOWNLOAD_PID=$!
  if [ "$ANIMATE" = 1 ] && ! quiet; then
    printf '%s[?25l' "$ESC" >&2
    CURSOR_HIDDEN=1
    i=0
    while kill -0 "$DOWNLOAD_PID" 2>/dev/null; do
      printf '\r%s[K  %s│%s  %s%s%s  %s' "$ESC" "$C_GRAY" "$C_OFF" "$C_BLUE" "$(frame "$i")" "$C_OFF" "$label" >&2
      i=$((i + 1))
      sleep 0.1
    done
    printf '\r%s[K%s[?25h' "$ESC" "$ESC" >&2
    CURSOR_HIDDEN=0
  fi
  if wait "$DOWNLOAD_PID"; then
    status=0
  else
    status=$?
  fi
  DOWNLOAD_PID=
  return "$status"
}

last_error() {
  if [ -s "$WORK/stderr" ]; then
    head -n 1 "$WORK/stderr"
  else
    printf 'the request failed'
  fi
}

download() {
  label=$1
  url=$2
  out=$3
  debug "GET $url"
  case $HTTP in
    curl) set -- curl -fsSL --retry 2 --connect-timeout 15 -o "$out" ;;
    wget) set -- wget -q --tries=3 --timeout=15 -O "$out" ;;
  esac
  run_slow "$label" "$@" "$url"
}

check_tools() {
  for tool in tar awk sed sort head mktemp install uname; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is required but was not found" "install $tool and run this again"
  done
  if command -v curl >/dev/null 2>&1; then
    HTTP=curl
  elif command -v wget >/dev/null 2>&1; then
    HTTP=wget
  else
    fail "curl or wget is required but neither was found" "install curl and run this again"
  fi
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    fail "sha256sum or shasum is required to check the download" "install one of them and run this again"
  fi
}

detect_platform() {
  case $(uname -s) in
    Linux) OS=linux ;;
    Darwin) OS=darwin ;;
    *) fail "unsupported system $(uname -s)" "blanc-store-d1 releases are built for Linux and macOS" ;;
  esac
  case $(uname -m) in
    x86_64|amd64) ARCH=amd64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    *) fail "unsupported architecture $(uname -m)" "blanc-store-d1 releases are built for amd64 and arm64" ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

detect_github_auth() {
  [ -z "$MIRROR" ] || return 0
  command -v gh >/dev/null 2>&1 || return 0
  gh auth token --hostname github.com >/dev/null 2>&1 || return 0
  USE_GH=1
  ok "using your gh sign-in"
}

gh_failed() {
  warn "gh failed: $(last_error)" "continuing without authentication"
  USE_GH=0
}

resolve_latest_with_gh() {
  debug "gh release view --repo github.com/$REPO"
  run_slow "finding the latest release…" gh release view --repo "github.com/$REPO" --json tagName --jq .tagName || return 1
  final=$WEB/$REPO/releases/tag/$(cat "$WORK/stdout")
}

resolve_latest_without_auth() {
  url=$WEB/$REPO/releases/latest
  debug "GET $url"
  case $HTTP in
    curl) set -- curl -fsSL --retry 2 --connect-timeout 15 -o /dev/null -w '%{url_effective}' "$url" ;;
    wget) set -- wget -S --tries=3 --timeout=15 -O /dev/null "$url" ;;
  esac
  run_slow "finding the latest release…" "$@" ||
    fail "could not find the latest release: $(last_error)" "check your connection, or pass --release"
  case $HTTP in
    curl) final=$(cat "$WORK/stdout") ;;
    wget) final=$(awk '$1 == "Location:" { u = $2 } END { print u }' "$WORK/stderr") ;;
  esac
}

resolve_latest() {
  if [ "$USE_GH" = 1 ] && ! resolve_latest_with_gh; then
    gh_failed
  fi
  [ "$USE_GH" = 1 ] || resolve_latest_without_auth
  debug "the latest release is at $final"
  LATEST=$(printf '%s\n' "$final" | sed -n 's|.*/releases/tag/v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$|\1|p')
  [ -n "$LATEST" ] || fail "no release of blanc was found" "see https://github.com/$REPO/releases, or pass --release"
}

fetch_asset() {
  if [ "$USE_GH" = 1 ]; then
    debug "gh release download v$1 --pattern $2"
    run_slow "downloading $2…" gh release download "v$1" --repo "github.com/$REPO" --pattern "$2" --output "$3" --clobber && return 0
    gh_failed
  fi
  download "downloading $2…" "$WEB/$REPO/releases/download/v$1/$2" "$3"
}

fetch_archive() {
  version=$1
  fetch_asset "$version" checksums.txt "$WORK/checksums.txt" ||
    fail "could not download the checksums of release v$version: $(last_error)" "check that the release exists at https://github.com/$REPO/releases and that you are connected"
  archive=$(awk -v suffix="_${OS}_${ARCH}.tar.gz" 'index($2, "blanc-store-d1_") == 1 && substr($2, length($2) - length(suffix) + 1) == suffix { print $2; exit }' "$WORK/checksums.txt")
  [ -n "$archive" ] || fail "release v$version has no build for $OS $ARCH" "see https://github.com/$REPO/releases/tag/v$version"
  fetch_asset "$version" "$archive" "$WORK/$archive" ||
    fail "could not download $archive: $(last_error)" "check your connection and run this again"
  want=$(awk -v archive="$archive" '$2 == archive { print $1 }' "$WORK/checksums.txt")
  got=$(sha256 "$WORK/$archive")
  debug "sha256 want $want got $got"
  [ "$want" = "$got" ] || fail "the checksum of $archive does not match" "run this again; if it keeps failing, report it at https://github.com/$REPO/issues"
  mkdir -p "$WORK/$archive.d"
  tar -xzf "$WORK/$archive" -C "$WORK/$archive.d" || fail "could not unpack $archive" "run this again"
  UNPACKED=$WORK/$archive.d/${archive%.tar.gz}
  [ -d "$UNPACKED" ] || fail "$archive has an unexpected layout" "report this at https://github.com/$REPO/issues"
}

place_files() {
  for file in "$UNPACKED"/*; do
    [ -f "$file" ] || continue
    base=${file##*/}
    if [ -x "$file" ]; then
      mkdir -p "$BIN" || fail "could not create $(tilde "$BIN")" "check that you may write there, or pass --prefix"
      install -m 0755 "$file" "$BIN/$base" || fail "could not install $(tilde "$BIN/$base")" "check that you may write there, or pass --prefix"
      ok "installed $(tilde "$BIN/$base")"
    fi
  done
}

installed_version() {
  [ -x "$BIN/$PROGRAM" ] || return 0
  "$BIN/$PROGRAM" --version 2>/dev/null || return 0
}

install_program() {
  if [ -n "$RELEASE" ]; then
    program_version=$RELEASE
    ok "release v$program_version"
  else
    resolve_latest
    program_version=$LATEST
    ok "latest release v$program_version"
  fi

  program_current=$(installed_version)
  if [ "$program_current" = "$program_version" ]; then
    step "Installing $PROGRAM $program_version"
    ok "$PROGRAM $program_version is already installed in $(tilde "$BIN")"
    return 0
  fi
  if [ -n "$program_current" ]; then
    step "Updating $PROGRAM $program_current -> $program_version"
  else
    step "Installing $PROGRAM $program_version"
  fi
  fetch_archive "$program_version"
  place_files
}

check_path() {
  case ":${PATH:-}:" in
    *":$BIN:"*) ;;
    *)
      step "Setting up your shell"
      warn "$(tilde "$BIN") is not on your PATH" "add it to your shell profile: export PATH=\"$(shell_path "$BIN"):\$PATH\""
      PATH_MISSING=1 ;;
  esac
  found=$(command -v "$PROGRAM" 2>/dev/null || true)
  if [ -n "$found" ] && [ "$found" != "$BIN/$PROGRAM" ]; then
    warn "another $PROGRAM at $found comes first on your PATH" "remove it, or put $(tilde "$BIN") before it"
  fi
}

main() {
  parse_args "$@"
  setup_style
  trap cleanup EXIT
  trap 'exit $EX_CANCELLED' INT
  trap 'exit $EX_TERMINATED' TERM HUP
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/blanc-store-d1-install.XXXXXX") || fail "could not create a temporary directory" "check TMPDIR"
  PATH_MISSING=0

  intro
  step "Checking your system"
  check_tools
  detect_platform
  ok "$OS $ARCH"
  detect_github_auth
  install_program
  check_path
  if [ "$PATH_MISSING" = 1 ]; then
    outro "Done. Restart your shell, then set backend = \"d1\" in your blanc configuration."
  else
    outro "Done. Set backend = \"d1\" in your blanc configuration."
  fi
}

main "$@"
