#!/bin/bash
# Run script as user-data writes it today (agent-hub-user-data.tftpl, ECR-pull
# path), with the comments trimmed. push-image-workflow.test.ts patches it with
# the rollout step.
set -e
IMAGE_URI="public.ecr.aws/h9t4v7h0/agent-hub:main"
RUNNER_IMAGE_URI="public.ecr.aws/h9t4v7h0/agent-hub-finalize-runner:main"
DESKTOP_IMAGE_URI="public.ecr.aws/h9t4v7h0/agent-hub-desktop:main"
# Fallback when the deploy tag has no desktop build (releases can skip it).
DESKTOP_DEFAULT_URI="public.ecr.aws/h9t4v7h0/agent-hub-desktop:main"
REPO_DIR="/home/agenthub/agent-hub"
DATA_ROOT="/var/lib/agent-hub"
APP_PORT="3051"

# CI / manual deploy writes the moving tag here before systemctl restart.
# Override the baked-in image URI so pull-on-start tracks the tag that was
# just published rather than whatever tag was embedded at host bootstrap.
if [ -f /etc/agent-hub/image-tag ]; then
  DEPLOY_TAG="$(tr -d '[:space:]' < /etc/agent-hub/image-tag)"
  if [ -n "$DEPLOY_TAG" ]; then
    IMAGE_BASE="public.ecr.aws/h9t4v7h0/agent-hub"
    IMAGE_URI="$IMAGE_BASE:$DEPLOY_TAG"
    if [ -n "$RUNNER_IMAGE_URI" ]; then
      RUNNER_BASE="public.ecr.aws/h9t4v7h0/agent-hub-finalize-runner"
      RUNNER_IMAGE_URI="$RUNNER_BASE:$DEPLOY_TAG"
    fi
    if [ -n "$DESKTOP_IMAGE_URI" ]; then
      DESKTOP_BASE="public.ecr.aws/h9t4v7h0/agent-hub-desktop"
      DESKTOP_IMAGE_URI="$DESKTOP_BASE:$DEPLOY_TAG"
    fi
  fi
fi

PULL_OK=0
for i in 1 2 3; do
  if docker pull --quiet "$IMAGE_URI"; then
    PULL_OK=1
    break
  fi
  echo "docker pull failed (attempt $i); retrying in 10s..." >&2
  sleep 10
done
if [ "$PULL_OK" != "1" ]; then
  echo "FATAL: docker pull $IMAGE_URI failed after 3 attempts. Refusing to start with stale local image." >&2
  echo "       Check disk space (df -h /var/lib/docker) and ECR connectivity." >&2
  exit 1
fi

if [ -n "$RUNNER_IMAGE_URI" ]; then
  RUNNER_PULL_OK=0
  for i in 1 2 3; do
    if docker pull --quiet "$RUNNER_IMAGE_URI"; then
      RUNNER_PULL_OK=1
      break
    fi
    echo "finalize runner pull failed (attempt $i); retrying in 10s..." >&2
    sleep 10
  done
  if [ "$RUNNER_PULL_OK" != "1" ]; then
    # The finalize runner image is OPTIONAL (in-box Finalize CI only). Never let a
    # missing/unpublished runner image block the server — that would restart-loop
    # the whole Hub. Warn, drop the image, and start the server without it;
    # remote-fleet CI is unaffected.
    echo "WARN: docker pull $RUNNER_IMAGE_URI failed after 3 attempts — starting WITHOUT the in-box finalize runner image." >&2
    RUNNER_IMAGE_URI=""
  fi
fi

if [ -n "$DESKTOP_IMAGE_URI" ]; then
  DESKTOP_PULL_OK=0
  for DESKTOP_CANDIDATE in "$DESKTOP_IMAGE_URI" "$DESKTOP_DEFAULT_URI"; do
    for i in 1 2 3; do
      if docker pull --quiet "$DESKTOP_CANDIDATE"; then
        DESKTOP_PULL_OK=1
        break
      fi
      echo "desktop image pull failed for $DESKTOP_CANDIDATE (attempt $i); retrying in 10s..." >&2
      sleep 10
    done
    if [ "$DESKTOP_PULL_OK" = "1" ]; then
      DESKTOP_IMAGE_URI="$DESKTOP_CANDIDATE"
      break
    fi
    [ "$DESKTOP_CANDIDATE" = "$DESKTOP_DEFAULT_URI" ] && break
  done
  if [ "$DESKTOP_PULL_OK" != "1" ]; then
    # Optional like the runner image: the computer tool reports the desktop
    # image as unavailable and everything else keeps working.
    echo "WARN: docker pull $DESKTOP_IMAGE_URI failed after 3 attempts — starting WITHOUT the agent desktop image." >&2
    DESKTOP_IMAGE_URI=""
  fi
fi

docker rm -f agenthub-server 2>/dev/null || true
DOCKER_GID=
DOCKER_GROUP_ARG=""
if [ -n "$DOCKER_GID" ]; then
  DOCKER_GROUP_ARG="--group-add $DOCKER_GID"
fi
MEM_TOTAL_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
HUB_MEM_PCT="${AGENT_HUB_CONTAINER_MEMORY_PCT:-75}"
HUB_MEM_ARGS=""
if [ -n "$MEM_TOTAL_KB" ] && [ "$HUB_MEM_PCT" -gt 0 ] 2>/dev/null; then
  HUB_MEM_KB=$(( MEM_TOTAL_KB * HUB_MEM_PCT / 100 ))
  HUB_MEM_ARGS="--memory ${HUB_MEM_KB}k --memory-swap ${HUB_MEM_KB}k"
fi
exec docker run --rm --name agenthub-server   -p "$APP_PORT:3051"   $HUB_MEM_ARGS   --ulimit core=0   -v "$DATA_ROOT/data:/data" -v "$DATA_ROOT/uploads:/app/uploads"   -v "$DATA_ROOT/projects:/home/node/projects"   -v "$DATA_ROOT/workspaces:/home/node/.agent-hub/workspaces"   -v "$DATA_ROOT/projects:$DATA_ROOT/projects"   -v "$DATA_ROOT/workspaces:$DATA_ROOT/workspaces"   -v /var/run/docker.sock:/var/run/docker.sock   --add-host=host.docker.internal:host-gateway   $DOCKER_GROUP_ARG   -e "AGENT_HUB_HOST_PROJECTS_DIR=$DATA_ROOT/projects"   -e "AGENT_HUB_HOST_WORKSPACES_DIR=$DATA_ROOT/workspaces"   -e "AGENT_HUB_CONTAINER_PROJECTS_DIR=/home/node/projects"   -e "AGENT_HUB_CONTAINER_WORKSPACES_DIR=/home/node/.agent-hub/workspaces"   -e "AGENT_HUB_PREVIEW_HEALTH_HOST=host.docker.internal"   ${RUNNER_IMAGE_URI:+-e "FINALIZE_RUNNER_IMAGE_UBUNTU_24_04=$RUNNER_IMAGE_URI"}   ${DESKTOP_IMAGE_URI:+-e "AGENT_HUB_DESKTOP_IMAGE=$DESKTOP_IMAGE_URI"}   --env-file "$REPO_DIR/.env"   "$IMAGE_URI"
