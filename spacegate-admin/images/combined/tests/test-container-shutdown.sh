#!/bin/sh
set -eu

# 复用镜像真实 ENTRYPOINT 和监管脚本，只替换启动业务，验证异步关闭不会被第二次信号打断。
image=${1:?Usage: sh test-container-shutdown.sh IMAGE}
fixture=$(mktemp -d)
container=
cleanup() {
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$fixture"
}
trap cleanup EXIT INT TERM
cat > "$fixture/start.sh" <<'SH'
#!/bin/sh
set -eu
. /usr/local/lib/spacegate-admin/supervisor.sh
node -e '
process.once("SIGTERM", () => {
  process.stdout.write("worker-draining\n");
  setTimeout(() => {
    process.stdout.write("worker-drained\n");
    process.exit(0);
  }, 200);
});
setInterval(() => {}, 1000);
process.stdout.write("worker-ready\n");
' &
supervise "node:$!"
SH
chmod 755 "$fixture/start.sh"
container=$(docker run -d --mount "type=bind,src=$fixture/start.sh,dst=/usr/local/bin/spacegate-admin,readonly" "$image")
attempt=0
until docker logs "$container" 2>&1 | rg -q 'worker-ready'; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 50 ]; then docker logs "$container"; exit 1; fi
  sleep 0.1
done
docker stop --timeout 5 "$container" >/dev/null
docker logs "$container" > "$fixture/output" 2>&1
cat "$fixture/output"
rg -q '^worker-drained$' "$fixture/output"
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
echo 'Container completed asynchronous worker shutdown'
