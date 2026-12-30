#!/usr/bin/env bash
# Runs the Hub's runner agent on a production host. The agent polls the Hub, so
# nothing connects to this host. It holds the Docker socket; apps never do.
set -euo pipefail
. /etc/agent-hub-pool/env

[ "$(docker info -f '{{.Driver}}')" = overlay2 ] || {
  echo "Docker must use overlay2, the only driver here that limits disk per container" >&2
  exit 1
}
docker pull -q "$POOL_IMAGE"

# Once per boot. The host is ready for apps when its agent registers, so one that
# fails the check never gets an app.
if [ ! -e /run/agent-hub-pool-checked ]; then
  /usr/local/sbin/agent-hub-pool-check
  touch /run/agent-hub-pool-checked
fi

imds="$(curl -sf -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' http://169.254.169.254/latest/api/token)"
instance_id="$(curl -sf -H "X-aws-ec2-metadata-token: $imds" http://169.254.169.254/latest/meta-data/instance-id)"
address="$(curl -sf -H "X-aws-ec2-metadata-token: $imds" http://169.254.169.254/latest/meta-data/local-ipv4)"

umask 077
aws secretsmanager get-secret-value --region "$POOL_REGION" --secret-id "$POOL_TOKEN_SECRET" \
  --query SecretString --output text > /run/agent-hub-pool-token
chown 1000:1000 /run/agent-hub-pool-token

docker rm -f agent-hub-pool-agent >/dev/null 2>&1 || true
exec docker run --rm --name agent-hub-pool-agent \
  --network host --cpus 0.5 --memory 512m \
  --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /run/agent-hub-pool-token:/run/pool-token:ro \
  -e FINALIZE_RUNNER_HUB_URL="$POOL_HUB_URL" \
  -e FINALIZE_RUNNER_CLASS="production-$instance_id" \
  -e AGENT_HUB_PRODUCTION_HOST_CAPACITY="$POOL_CAPACITY" \
  -e AGENT_HUB_PRODUCTION_HOST_ADDRESS="$address" \
  -e FINALIZE_RUNNER_FLEET_TOKEN_FILE=/run/pool-token \
  "$POOL_IMAGE" agent
