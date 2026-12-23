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
  if env -u XDG_CONFIG_HOME -u GITHUB_TOKEN HOME="$HOME_DIR" NO_COLOR=1 BLANC_D1_DOWNLOAD_URL="$SITE" PATH="${STUB_PATH:-$PATH}" \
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
  releases=$WORK/site/zion-off/blanc-d1/releases
  mkdir -p "$releases/download/v9.9.9" "$releases/download/v9.10.0" "$releases/tag"
  cp "$WORK"/dist/archives/blanc-store-d1_9.9.9_*.tar.gz "$releases/download/v9.9.9/"
  cp "$WORK"/dist/archives/blanc-store-d1_9.10.0_*.tar.gz "$releases/download/v9.10.0/"
  checksum_file "$releases/download/v9.9.9"
  checksum_file "$releases/download/v9.10.0"
  : >"$releases/tag/v9.10.0"
}

start_server() {
  lay_out_site
  python3 -I - "$WORK/site" "$WORK/site.port" >/dev/null 2>&1 <<'EOF' &
import functools, http.server, sys

class Releases(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/zion-off/blanc-d1/releases/latest":
            return super().do_GET()
        self.send_response(302)
        self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/zion-off/blanc-d1/releases/tag/v9.10.0")
        self.end_headers()

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Releases, directory=sys.argv[1]))
with open(sys.argv[2], "w") as f:
    f.write(str(server.server_port))
server.serve_forever()
EOF
  SERVER_PID=$!
  tries=0
  until [ -s "$WORK/site.port" ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 50 ] || { log "the fixture server did not start"; exit 1; }
    sleep 0.1
  done
  SITE=http://127.0.0.1:$(cat "$WORK/site.port")
  log "serving fixtures on $SITE"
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
  expect_in "$ERR" "GET $SITE/zion-off/blanc-d1/releases/latest"
}

test_checksum_mismatch() {
  CASE="checksum mismatch"
  new_home tampered
  cp "$WORK/site/zion-off/blanc-d1/releases/download/v9.10.0/checksums.txt" "$WORK/checksums.saved"
  sed 's/^[0-9a-f]/0/' "$WORK/checksums.saved" >"$WORK/site/zion-off/blanc-d1/releases/download/v9.10.0/checksums.txt"
  run_install
  cp "$WORK/checksums.saved" "$WORK/site/zion-off/blanc-d1/releases/download/v9.10.0/checksums.txt"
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
  expect_in "$ERR" "could not download the checksums of release v0.0.1"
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

test_unreachable_site() {
  CASE="unreachable release site"
  new_home unreachable
  saved=$SITE
  SITE=http://127.0.0.1:1
  run_install
  SITE=$saved
  expect_status 1
  expect_in "$ERR" "could not find the latest release"
}

test_wget() {
  CASE="wget without curl"
  if ! command -v wget >/dev/null 2>&1; then
    log "skipping '$CASE': wget is not installed"
    return 0
  fi
  new_home wget
  tools=$WORK/wget-only
  mkdir -p "$tools"
  for tool in sh "$INSTALL_SHELL" wget tar gzip awk sed sort head mktemp install uname sha256sum shasum cat mkdir rm; do
    found=$(command -v "$tool") || continue
    ln -sf "$found" "$tools/$tool"
  done
  STUB_PATH=$tools
  run_install
  STUB_PATH=
  expect_status 0
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
}

write_gh_stubs() {
  stubs=$WORK/gh-stubs
  mkdir -p "$stubs"
  cat >"$stubs/gh" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$STUB_LOG"
case "$1 $2" in
  "auth token") [ "$STUB_GH" != signed-out ] ;;
  "release view")
    [ "$STUB_GH" != broken ] || { echo "HTTP 401: Bad credentials" >&2; exit 1; }
    echo v9.10.0 ;;
  "release download")
    tag=$3
    shift 3
    while [ $# -gt 0 ]; do
      case $1 in
        --pattern) name=$2; shift ;;
        --output) out=$2; shift ;;
      esac
      shift
    done
    cp "$STUB_RELEASES/download/$tag/$name" "$out" ;;
  *) exit 1 ;;
esac
EOF
  cat >"$stubs/curl" <<'EOF'
#!/bin/sh
for arg; do
  shift
  case $arg in
    https://github.com/*) arg=$STUB_SITE/${arg#https://github.com/} ;;
  esac
  set -- "$@" "$arg"
done
exec "$REAL_CURL" "$@"
EOF
  chmod +x "$stubs/gh" "$stubs/curl"
}

run_install_with_gh() {
  write_gh_stubs
  OUT=$WORK/out
  ERR=$WORK/err
  : >"$WORK/stub.log"
  if env -u XDG_CONFIG_HOME -u BLANC_D1_DOWNLOAD_URL HOME="$HOME_DIR" NO_COLOR=1 PATH="$WORK/gh-stubs:$PATH" \
    STUB_GH="$1" STUB_LOG="$WORK/stub.log" STUB_SITE="$SITE" STUB_RELEASES="$WORK/site/zion-off/blanc-d1/releases" \
    REAL_CURL="$(command -v curl)" "$INSTALL_SHELL" "$ROOT/install.sh" --verbose </dev/null >"$OUT" 2>"$ERR"; then
    STATUS=0
  else
    STATUS=$?
  fi
}

test_signed_in_uses_gh() {
  CASE="signed in with gh"
  new_home gh
  run_install_with_gh signed-in
  expect_status 0
  expect_in "$ERR" "using your gh sign-in"
  expect_not_in "$ERR" "GET "
  expect_in "$WORK/stub.log" "release download v9.10.0"
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
}

test_signed_out_downloads_without_auth() {
  CASE="signed out of gh"
  new_home gh-out
  run_install_with_gh signed-out
  expect_status 0
  expect_not_in "$ERR" "using your gh sign-in"
  expect_not_in "$WORK/stub.log" "release"
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
}

test_broken_gh_falls_back() {
  CASE="gh fails"
  new_home gh-broken
  run_install_with_gh broken
  expect_status 0
  expect_in "$ERR" "gh failed: HTTP 401: Bad credentials"
  expect_not_in "$WORK/stub.log" "release download"
  expect_equal "$("$BIN/blanc-store-d1" --version)" "9.10.0"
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
  env -u XDG_CONFIG_HOME HOME="$HOME_DIR" TMPDIR="$tmp" BLANC_D1_DOWNLOAD_URL="http://127.0.0.1:$(cat "$WORK/slow.port")" \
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
  test_unreachable_site
  test_wget
  test_signed_in_uses_gh
  test_signed_out_downloads_without_auth
  test_broken_gh_falls_back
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
