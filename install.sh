#!/bin/sh
set -eu

TOOL="blanc-store-d1-install"
EX_FAILURE=1
EX_USAGE=2
EX_CANCELLED=130
EX_TERMINATED=143

QUIET=0
WORK=
ANIMATE=0
OS=
ARCH=
ESC=$(printf '\033')
C_OFF=
C_BOLD=
C_GRAY=
C_BLUE=
C_GREEN=
C_RED=
C_BADGE=

usage() {
  cat <<'EOF'
Usage:
  sh install.sh [OPTION]...

Options:
  -q, --quiet             print only warnings and errors
  -h, --help              print this help and exit

Checks that this system is one that blanc-store-d1 is released for.

Environment:
  NO_COLOR           turn off color

Examples:
  sh install.sh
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
      --) shift; break ;;
      --*) usage_error "unknown option '$1'" ;;
      -?*) apply_short_options "${1#-}" ;;
      *) usage_error "unexpected argument '$1'" ;;
    esac
    shift
  done
  [ $# -eq 0 ] || usage_error "unexpected argument '$1'"
}

setup_style() {
  if [ -n "${TERM:-}" ] && [ "$TERM" != dumb ] && [ -t 2 ]; then
    ANIMATE=1
  fi
  if [ "$ANIMATE" = 1 ] && [ -z "${NO_COLOR:-}" ]; then
    C_OFF="${ESC}[0m"
    C_BOLD="${ESC}[1m"
    C_GRAY="${ESC}[90m"
    case ${COLORTERM:-} in
      truecolor|24bit)
        C_BLUE="${ESC}[38;2;92;159;212m"
        C_GREEN="${ESC}[38;2;63;185;80m"
        C_RED="${ESC}[38;2;229;83;75m"
        C_BADGE="${ESC}[1;97;48;2;38;75;150m" ;;
      *)
        C_BLUE="${ESC}[34m"
        C_GREEN="${ESC}[32m"
        C_RED="${ESC}[31m"
        C_BADGE="${ESC}[1;97;44m" ;;
    esac
  fi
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
  if [ -n "$WORK" ]; then
    rm -rf "$WORK"
  fi
}

check_tools() {
  for tool in tar awk sed sort head mktemp install uname; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is required but was not found" "install $tool and run this again"
  done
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

main() {
  parse_args "$@"
  setup_style
  trap cleanup EXIT
  trap 'exit $EX_CANCELLED' INT
  trap 'exit $EX_TERMINATED' TERM HUP
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/blanc-store-d1-install.XXXXXX") || fail "could not create a temporary directory" "check TMPDIR"

  intro
  step "Checking your system"
  check_tools
  detect_platform
  ok "$OS $ARCH"
  outro "Done."
}

main "$@"
