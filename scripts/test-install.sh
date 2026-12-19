#!/bin/sh
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/blanc-store-d1-install-test.XXXXXX")
SERVER_PID=
INSTALL_SHELL=${INSTALL_SHELL:-sh}
FAILURES=0
CHECKS=0

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

log() {
  printf 'test-install: %s\n' "$1" >&2
}

pass() {
  CHECKS=$((CHECKS + 1))
}

flunk() {
  CHECKS=$((CHECKS + 1))
  FAILURES=$((FAILURES + 1))
  printf '  FAIL %s\n' "$1" >&2
  if [ -f "$ERR" ]; then
    sed 's/^/    | /' "$ERR" >&2
  fi
}

expect_status() {
  if [ "$STATUS" = "$1" ]; then pass; else flunk "$CASE: exit status $STATUS, want $1"; fi
}

expect_in() {
  if grep -qF -- "$2" "$1"; then pass; else flunk "$CASE: missing '$2' in $(basename "$1")"; fi
}

expect_not_in() {
  if grep -qF -- "$2" "$1"; then flunk "$CASE: unexpected '$2' in $(basename "$1")"; else pass; fi
}

expect_file() {
  if [ -e "$1" ]; then pass; else flunk "$CASE: missing file ${1#"$WORK"/}"; fi
}

expect_no_file() {
  if [ -e "$1" ]; then flunk "$CASE: unexpected file ${1#"$WORK"/}"; else pass; fi
}

expect_equal() {
  if [ "$1" = "$2" ]; then pass; else flunk "$CASE: got '$1', want '$2'"; fi
}

new_home() {
  HOME_DIR=$WORK/home-$1
  rm -rf "$HOME_DIR"
  mkdir -p "$HOME_DIR"
  BIN=$HOME_DIR/.local/bin
}

run_install() {
  OUT=$WORK/out
  ERR=$WORK/err
  if env -u XDG_CONFIG_HOME -u GITHUB_TOKEN HOME="$HOME_DIR" NO_COLOR=1 BLANC_D1_API_URL="$API" PATH="${STUB_PATH:-$PATH}" \
    "$INSTALL_SHELL" "$ROOT/install.sh" "$@" </dev/null >"$OUT" 2>"$ERR"; then
    STATUS=0
  else
    STATUS=$?
  fi
}

build_archives() {
  GOOS=$(go env GOOS)
  GOARCH=$(go env GOARCH)
  log "building archives for $GOOS/$GOARCH"
  for version in 9.9.9 9.10.0; do
    make -s -C "$ROOT" package VERSION=$version DIST="$WORK/dist/archives" >/dev/null
  done
}

checksum_file() {
  (
    cd "$1"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum ./*.tar.gz | sed 's| \./| |' >checksums.txt
    else
      shasum -a 256 ./*.tar.gz | sed 's| \./| |' >checksums.txt
    fi
  )
}

lay_out_site() {
  port=$1
  site=$WORK/site
  mkdir -p "$site/repos/zion-off/blanc-d1" "$site/dl/v9.9.9" "$site/dl/v9.10.0"
  cp "$WORK"/dist/archives/blanc-store-d1_9.9.9_*.tar.gz "$site/dl/v9.9.9/"
  cp "$WORK"/dist/archives/blanc-store-d1_9.10.0_*.tar.gz "$site/dl/v9.10.0/"
  checksum_file "$site/dl/v9.9.9"
  checksum_file "$site/dl/v9.10.0"
  python3 -I - "$site" "$port" <<'EOF'
import json, os, sys

site, port = sys.argv[1], sys.argv[2]
base = f"http://127.0.0.1:{port}/dl"

def release(tag, prerelease=False):
    directory = os.path.join(site, "dl", tag)
    assets = []
    if os.path.isdir(directory):
        for name in sorted(os.listdir(directory)):
            assets.append({"name": name, "browser_download_url": f"{base}/{tag}/{name}"})
    return {"tag_name": tag, "draft": False, "prerelease": prerelease, "assets": assets}

releases = [
    release("v10.0.0-rc.1", prerelease=True),
    release("v9.9.9"),
    release("v9.10.0"),
]
with open(os.path.join(site, "repos/zion-off/blanc-d1/releases"), "w") as f:
    json.dump(releases, f, indent=2)
EOF
}

start_server() {
  port=$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  lay_out_site "$port"
  python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$WORK/site" >/dev/null 2>&1 &
  SERVER_PID=$!
  API=http://127.0.0.1:$port
  tries=0
  until curl -fsS "$API/repos/zion-off/blanc-d1/releases" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 50 ] || { log "the fixture server did not start"; exit 1; }
    sleep 0.1
  done
  log "serving fixtures on $API"
}

test_fresh_install() {
  CASE="fresh install"
  new_home fresh
  run_install
  expect_status 0
  expect_in "$ERR" "latest release v9.10.0"
  expect_in "$ERR" "Installing blanc-store-d1 9.10.0"
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
  expect_file "$BIN/blanc-store-d1"
  expect_in "$ERR" '.local/bin is not on your PATH'
  expect_equal "$(wc -c <"$OUT" | tr -d ' ')" "0"
}

test_rerun_changes_nothing() {
  CASE="rerun with nothing new"
  run_install
  expect_status 0
  expect_in "$ERR" "blanc-store-d1 9.10.0 is already installed"
  expect_not_in "$ERR" "installed ~/"
}

test_rerun_updates() {
  CASE="rerun updates an older release"
  new_home update
  run_install --release 9.9.9
  expect_status 0
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.9.9"
  run_install
  expect_status 0
  expect_in "$ERR" "Updating blanc-store-d1 9.9.9 -> 9.10.0"
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
}

test_quiet() {
  CASE="--quiet"
  new_home quiet
  run_install -q
  expect_status 0
  expect_not_in "$ERR" "installed ~/"
  expect_not_in "$ERR" "Checking your system"
  expect_in "$ERR" "blanc-store-d1-install: warning:"
  expect_in "$ERR" ".local/bin is not on your PATH"
}

test_verbose() {
  CASE="--verbose"
  new_home verbose
  run_install --verbose
  expect_status 0
  expect_in "$ERR" "GET $API/repos/zion-off/blanc-d1/releases"
}

test_checksum_mismatch() {
  CASE="checksum mismatch"
  new_home tampered
  cp "$WORK/site/dl/v9.10.0/checksums.txt" "$WORK/checksums.saved"
  sed 's/^[0-9a-f]/0/' "$WORK/checksums.saved" >"$WORK/site/dl/v9.10.0/checksums.txt"
  run_install
  cp "$WORK/checksums.saved" "$WORK/site/dl/v9.10.0/checksums.txt"
  expect_status 1
  expect_in "$ERR" "does not match"
  expect_in "$ERR" "Stopped. Fix the problem above"
  expect_no_file "$BIN/blanc-store-d1"
}

test_unknown_release() {
  CASE="unknown release"
  new_home unknown
  run_install --release 0.0.1
  expect_status 1
  expect_in "$ERR" "there is no release v0.0.1"
}

test_unsupported_system() {
  CASE="unsupported system"
  new_home unsupported
  stub=$WORK/stub
  mkdir -p "$stub"
  printf '#!/bin/sh\necho FreeBSD\n' >"$stub/uname"
  chmod +x "$stub/uname"
  STUB_PATH=$stub:$PATH
  run_install
  STUB_PATH=
  expect_status 1
  expect_in "$ERR" "unsupported system FreeBSD"
}

test_unreachable_api() {
  CASE="unreachable release list"
  new_home unreachable
  saved=$API
  API=http://127.0.0.1:1
  run_install
  API=$saved
  expect_status 1
  expect_in "$ERR" "could not read the release list"
}

test_variables_do_not_touch_multibyte_characters() {
  CASE="no variable name is followed by a multi-byte character"
  ERR=$WORK/lint
  if LC_ALL=C grep -nE '\$[A-Za-z_][A-Za-z0-9_]*[^[:print:][:space:]]' "$ROOT/install.sh" >"$ERR"; then
    flunk "$CASE: bash 3.2 reads the first byte as part of the name"
  else
    pass
  fi
}

test_usage() {
  CASE="usage errors and help"
  new_home usage
  run_install --bogus
  expect_status 2
  expect_in "$ERR" "unknown option '--bogus'"
  run_install -yz
  expect_status 2
  run_install --prefix
  expect_status 2
  run_install extra
  expect_status 2
  run_install --help
  expect_status 0
  expect_in "$OUT" "Usage:"
  expect_equal "$(wc -c <"$ERR" | tr -d ' ')" "0"
  expect_no_file "$HOME_DIR/.local"
}

test_prefix() {
  CASE="--prefix"
  new_home prefix
  run_install --prefix "$HOME_DIR/elsewhere"
  expect_status 0
  expect_file "$HOME_DIR/elsewhere/bin/blanc-store-d1"
  expect_no_file "$HOME_DIR/.local"
}

test_interrupt_removes_temporary_files() {
  CASE="interrupt"
  new_home interrupt
  tmp=$WORK/tmp-interrupt
  mkdir -p "$tmp"
  python3 -I - "$WORK/slow.port" <<'EOF' &
import http.server, socket, sys, time

class Slow(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(30)

server = http.server.HTTPServer(("127.0.0.1", 0), Slow)
with open(sys.argv[1], "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
EOF
  slow_pid=$!
  until [ -s "$WORK/slow.port" ]; do sleep 0.1; done
  env -u XDG_CONFIG_HOME HOME="$HOME_DIR" TMPDIR="$tmp" BLANC_D1_API_URL="http://127.0.0.1:$(cat "$WORK/slow.port")" \
    python3 -I -c 'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp(sys.argv[1], sys.argv[1:])' \
    "$INSTALL_SHELL" "$ROOT/install.sh" </dev/null >/dev/null 2>"$WORK/err" &
  installer_pid=$!
  tries=0
  until [ -n "$(find "$tmp" -mindepth 1 2>/dev/null)" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 50 ] || break
    sleep 0.1
  done
  kill -INT "$installer_pid"
  if wait "$installer_pid"; then STATUS=0; else STATUS=$?; fi
  kill "$slow_pid" 2>/dev/null || true
  wait "$slow_pid" 2>/dev/null || true
  ERR=$WORK/err
  expect_status 130
  expect_equal "$(find "$tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"
  expect_no_file "$HOME_DIR/.local/bin"
}

main() {
  command -v go >/dev/null 2>&1 || { log "go is required to build the archives"; exit 1; }
  command -v python3 >/dev/null 2>&1 || { log "python3 is required to serve the fixtures"; exit 1; }
  build_archives
  start_server
  test_fresh_install
  test_rerun_changes_nothing
  test_rerun_updates
  test_quiet
  test_verbose
  test_checksum_mismatch
  test_unknown_release
  test_unsupported_system
  test_unreachable_api
  test_variables_do_not_touch_multibyte_characters
  test_usage
  test_prefix
  test_interrupt_removes_temporary_files
  if [ "$FAILURES" -gt 0 ]; then
    log "$FAILURES of $CHECKS checks failed"
    exit 1
  fi
  log "all $CHECKS checks passed"
}

main
