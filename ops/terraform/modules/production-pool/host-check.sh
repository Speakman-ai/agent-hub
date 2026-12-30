#!/usr/bin/env bash
# Proves on this production host that an app container is held inside its limits:
# it reaches the internet and nothing private, and a container that takes more
# memory or disk than its size is stopped without touching its neighbour.
#
# Runs at every boot before the host accepts apps, and by hand:
#   sudo agent-hub-pool-check
# Exits 0 only when every line says ok. Leaves nothing behind.
set -uo pipefail
# shellcheck source=/dev/null
. /etc/agent-hub-pool/env

RUN="pool-check-$$"
# The same limits buildAppContainerArgv (server/preview/production-app-container.ts)
# gives a small app; production-pool-terraform.test.ts compares the two.
APP_ARGS=(
  --cpus 0.5 --memory 1073741824 --memory-swap 1073741824
  --storage-opt size=10g --pids-limit 512
  --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER
  --cap-add KILL --cap-add NET_BIND_SERVICE --cap-add SETGID --cap-add SETUID
  --security-opt no-new-privileges
  --dns 1.1.1.1 --dns 8.8.8.8
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3
)
NETWORK_ARGS=(--driver bridge --opt com.docker.network.bridge.enable_icc=false)
FAILED=0

report() { # report <ok|FAILED> <what>
  echo "$1: $2"
  [ "$1" = ok ] || FAILED=1
}

cleanup() {
  docker rm -f -v "$RUN-app" "$RUN-neighbour" "$RUN-memory" >/dev/null 2>&1
  docker network rm "$RUN-a" "$RUN-b" >/dev/null 2>&1
}
trap cleanup EXIT

SERVER='require("http").createServer((q,r)=>r.end("ok")).listen(8080)'
start() { # start <name> <network>
  docker run -d --name "$RUN-$1" --network "$RUN-$2" "${APP_ARGS[@]}" \
    --entrypoint node "$POOL_IMAGE" -e "$SERVER" >/dev/null
}
address() {
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$RUN-$1"
}
from_app() { docker exec "$RUN-app" curl -sS -o /dev/null --max-time 4 "$@" 2>/dev/null; }
# A failed `docker exec` must not pass for a refused connection: 6, 7 and 28 are
# curl's "no such host", "could not connect" and "timed out".
must_refuse() { # must_refuse <what> <curl args...>
  local what="$1" code
  shift
  from_app "$@"
  code=$?
  case "$code" in
    6 | 7 | 28) report ok "$what refused" ;;
    *) report FAILED "$what was not refused (curl exit $code)" ;;
  esac
}

docker network create "${NETWORK_ARGS[@]}" "$RUN-a" >/dev/null || report FAILED "create a network"
docker network create "${NETWORK_ARGS[@]}" "$RUN-b" >/dev/null || report FAILED "create a network"
start app a || report FAILED "start an app with its limits"
start neighbour b || report FAILED "start a second app"
sleep 2
NEIGHBOUR="$(address neighbour)"
GATEWAY="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$RUN-a")"
HOST_IP="$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')"

# Controls: without these a broken container would look like a working firewall.
if from_app "$POOL_HUB_URL"; then report ok "internet reached"; else report FAILED "internet not reached"; fi
neighbour_answers() { curl -s -o /dev/null --max-time 4 "http://$NEIGHBOUR:8080"; }
if neighbour_answers; then report ok "second app answers the host"; else report FAILED "second app does not answer"; fi

must_refuse "instance metadata" http://169.254.169.254/latest/meta-data/
must_refuse "instance metadata token" -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  http://169.254.169.254/latest/api/token
must_refuse "Hub loopback address" "http://127.0.0.1:$POOL_HUB_PORT"
must_refuse "Hub private address" "http://$POOL_HUB_PRIVATE_IP:$POOL_HUB_PORT"
must_refuse "another app's address" "http://$NEIGHBOUR:8080"
# sshd is what listens on the host in any case.
must_refuse "host through the bridge" "http://$GATEWAY:22"
must_refuse "host address" "http://$HOST_IP:22"

if ! docker exec "$RUN-app" fallocate -l 1G /tmp/fits 2>/dev/null; then
  report FAILED "could not write within the size"
elif docker exec "$RUN-app" fallocate -l 11G /tmp/too-big 2>/dev/null; then
  report FAILED "wrote more disk than the size allows"
else
  report ok "disk limit"
fi

docker run --name "$RUN-memory" --network "$RUN-a" "${APP_ARGS[@]}" --entrypoint node "$POOL_IMAGE" \
  -e 'const k=[];for(;;)k.push(Buffer.alloc(64<<20,1))' >/dev/null 2>&1
if [ "$(docker inspect -f '{{.State.OOMKilled}}' "$RUN-memory" 2>/dev/null)" = true ]; then
  report ok "memory limit stopped the container"
else
  report FAILED "memory limit did not stop the container"
fi
if neighbour_answers; then report ok "second app still answers"; else report FAILED "second app went down"; fi

exit "$FAILED"
