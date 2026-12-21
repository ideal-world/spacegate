#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$SCRIPT_DIR/../supervisor.sh"
output=$(mktemp)
trap 'rm -f "$output"' EXIT

sleep 30 &
healthy=$!
sh -c 'exit 23' &
failed=$!
if supervise "healthy:$healthy" "failed:$failed" >"$output" 2>&1; then status=0; else status=$?; fi
[ "$status" -eq 23 ]
! kill -0 "$healthy" 2>/dev/null
grep -q 'service=failed.*status=23' "$output"

sh -c 'exit 0' &
unexpected=$!
if supervise "unexpected:$unexpected" >/dev/null 2>&1; then status=0; else status=$?; fi
[ "$status" -eq 1 ]

# SIGTERM 到达监管进程后，所有关键子进程必须退出。
sh -c '. "$1"; sleep 30 & child=$!; echo "$child"; supervise "child:$child"' sh "$SCRIPT_DIR/../supervisor.sh" >"$output" 2>&1 &
supervisor=$!
for attempt in 1 2 3 4 5; do grep -q 'supervising admin services' "$output" && break; sleep 1; done
child=$(head -n 1 "$output")
kill -TERM "$supervisor"
wait "$supervisor"
! kill -0 "$child" 2>/dev/null
echo 'supervisor: failure, unexpected success and SIGTERM cleanup passed'
