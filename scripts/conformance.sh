#!/bin/sh
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
check=${BLANC_STORE_CHECK:-blanc-store-check}
backend=${BLANC_STORE_D1:-$root/bin/blanc-store-d1}
# Every case of blanc-store-check except ties, which writes ranks directly and
# so is skipped for an external store; the Worker's own tests cover ties.
cases=${CASES:-$("$check" --list | grep -vx ties)}
if [ -z "$cases" ]; then
  echo "$check --list named no cases" >&2
  exit 1
fi
port=${PORT:-8791}

work=$(mktemp -d)
token=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
worker_pid=""

stop_worker() {
  if [ -n "$worker_pid" ]; then
    kill -- "-$worker_pid" 2>/dev/null || true
    wait "$worker_pid" 2>/dev/null || true
    worker_pid=""
    tries=0
    while curl -s -o /dev/null "http://127.0.0.1:$port/v1/health" && [ "$tries" -lt 50 ]; do
      tries=$((tries + 1))
      sleep 0.2
    done
  fi
}

cleanup() {
  stop_worker
  rm -rf "$work"
}
trap cleanup EXIT INT TERM

start_worker() {
  (cd "$root/worker" && CI=1 WRANGLER_SEND_METRICS=false npx wrangler d1 migrations apply DB --local --persist-to "$work/$1" >"$work/$1.migrations.log" 2>&1) || {
    echo "the migrations failed; see their log:" >&2
    cat "$work/$1.migrations.log" >&2
    return 1
  }
  (cd "$root/worker" && exec setsid npx wrangler dev --port "$port" --persist-to "$work/$1" --var "TOKEN:$token" >"$work/$1.log" 2>&1) &
  worker_pid=$!
  tries=0
  until curl -s -o /dev/null "http://127.0.0.1:$port/v1/health"; do
    tries=$((tries + 1))
    if [ "$tries" -gt 60 ]; then
      echo "the Worker did not start; see its log:" >&2
      cat "$work/$1.log" >&2
      return 1
    fi
    sleep 1
  done
}

failed=0
for name in $cases; do
  echo "== $name"
  start_worker "$name"
  if ! "$check" --run "^$name\$" --option "url=http://127.0.0.1:$port" --option "token=$token" "$backend"; then
    failed=1
  fi
  stop_worker
done

exit "$failed"
