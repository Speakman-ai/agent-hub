#!/usr/bin/env bash
# Proves on this production host that an app container is held inside its limits:
# it reaches the internet and nothing private, and a container that takes more
# memory or disk than its size is stopped without touching its neighbour.
#
# Runs at every boot before the host accepts apps, and by hand:
#   sudo agent-hub-pool-check
# Exits 0 only when every line says ok. Leaves nothing behind.
#
# By hand, for an app the Hub runs on this host (needs a second app beside it):
#   sudo agent-hub-pool-check app <instance id> [--use-up-memory]
# checks its own containers instead: their settings, and what they reach from
# inside. With the last option it also uses up the memory of each one, which can
# restart it, and expects every other app to go on.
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
HOST_IP="$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')"
# In the range the Hub gives apps (server/preview/production-app-ports.ts).
EDGE_PORT=29999
start() { # start <name> <network> [docker run args...]
  local name="$1" network="$2"
  shift 2
  docker run -d --name "$RUN-$name" --network "$RUN-$network" "${APP_ARGS[@]}" "$@" \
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

INSTANCE_LABEL=agent-hub.app.instance

check_app() { # check_app <instance id> [--use-up-memory]
  local id="$1" c other others settings before after code
  local mine
  mine="$(docker ps -q --filter "label=$INSTANCE_LABEL=$id")"
  [ -n "$mine" ] || { report FAILED "app $id runs on this host"; return; }
  others="$(comm -13 <(sort <<<"$mine") <(docker ps -q --filter "label=$INSTANCE_LABEL" | sort))"
  [ -n "$others" ] || report FAILED "a second app runs on this host to compare with"

  for c in $mine; do
    settings="$(docker inspect -f '{{.HostConfig.Privileged}}|{{len .HostConfig.Binds}}|{{len .HostConfig.Devices}}|{{range .HostConfig.PortBindings}}{{range .}}{{.HostIp}}:{{.HostPort}} {{end}}{{end}}|{{.HostConfig.PidMode}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}' "$c")"
    # At most the one port for the edge, on the private address.
    if [[ "$settings" =~ ^false\|0\|0\|("$HOST_IP":2[0-9]{4}\ )?\|\|\[\"ALL\"\]\|\[\"no-new-privileges\"\]$ ]]; then
      report ok "$c has no way to the host"
    else
      report FAILED "$c has no way to the host ($settings)"
    fi
    if [ "$(docker inspect -f '{{and (gt .HostConfig.Memory 0) (eq .HostConfig.Memory .HostConfig.MemorySwap) (gt .HostConfig.NanoCpus 0)}}' "$c")" = true ]; then
      report ok "$c is limited in memory and CPU"
    else
      report FAILED "$c is limited in memory and CPU"
    fi
    # The app's image may have no curl, so another container joins its network.
    from_app() {
      docker run --rm --network "container:$c" --cap-drop ALL --entrypoint curl "$POOL_IMAGE" \
        -sS -o /dev/null --max-time 4 "$@" 2>/dev/null
    }
    if from_app "$POOL_HUB_URL"; then report ok "$c reaches the internet"; else report FAILED "$c reaches the internet"; fi
    must_refuse "$c: instance metadata" http://169.254.169.254/latest/meta-data/
    must_refuse "$c: Hub loopback address" "http://127.0.0.1:$POOL_HUB_PORT"
    must_refuse "$c: Hub private address" "http://$POOL_HUB_PRIVATE_IP:$POOL_HUB_PORT"
    for other in $others; do
      must_refuse "$c: another app ($other)" \
        "http://$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$other"):$(
          docker inspect -f "{{index .Config.Labels \"agent-hub.app.health\"}}" "$other" |
            sed -n 's/.*"port":\([0-9]*\).*/\1/p' | grep . || echo 80
        )"
    done
  done

  [ "${2:-}" = --use-up-memory ] || return
  state() { for other in $others; do docker inspect -f '{{.Id}} {{.State.Running}} {{.State.StartedAt}}' "$other"; done; }
  before="$(state)"
  for c in $mine; do
    docker exec "$c" sh -c 'tail /dev/zero' >/dev/null 2>&1
    code=$?
    # 137: killed, by the memory limit.
    if [ "$code" = 137 ]; then report ok "$c is stopped at its memory limit"; else report FAILED "$c is stopped at its memory limit (exit $code)"; fi
  done
  after="$(state)"
  if [ "$before" = "$after" ]; then report ok "the other apps kept running"; else report FAILED "the other apps kept running"; fi
}

if [ "${1:-}" = app ]; then
  check_app "${2:?instance id}" "${3:-}"
  exit "$FAILED"
fi

docker network create "${NETWORK_ARGS[@]}" "$RUN-a" >/dev/null || report FAILED "create a network"
docker network create "${NETWORK_ARGS[@]}" "$RUN-b" >/dev/null || report FAILED "create a network"
start app a || report FAILED "start an app with its limits"
start neighbour b --publish "$HOST_IP:$EDGE_PORT:8080/tcp" || report FAILED "start a second app"
sleep 2
NEIGHBOUR="$(address neighbour)"
GATEWAY="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$RUN-a")"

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
must_refuse "another app's port on this host" "http://$HOST_IP:$EDGE_PORT"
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
