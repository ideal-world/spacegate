#!/bin/sh

# 所有关键进程同生共死；非预期正常退出也视为失败，避免留下半可用容器。
supervise() {
  admin_children="$*"
  trap 'stop_admin_children; exit 0' INT TERM
  echo 'supervising admin services' >&2
  while :; do
    for child in "$@"; do
      name=${child%%:*}
      pid=${child#*:}
      if ! kill -0 "$pid" 2>/dev/null; then
        if wait "$pid"; then status=1; else status=$?; fi
        echo "critical service exited service=$name status=$status" >&2
        stop_admin_children
        return "$status"
      fi
    done
    sleep 1
  done
}

stop_admin_children() {
  for child in $admin_children; do kill -TERM "${child#*:}" 2>/dev/null || true; done
  for child in $admin_children; do wait "${child#*:}" 2>/dev/null || true; done
}
