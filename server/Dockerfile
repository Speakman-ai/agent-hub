# ─── Build stage: native modules (better-sqlite3) ───────────────────────────
FROM node:22-slim AS build

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-packaging python3-setuptools make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild better-sqlite3

COPY server/package.json server/package-lock.json ./server/
# `--ignore-scripts` speeds up the install and avoids arbitrary code from
# transitive deps, but we still need the native bindings. Rebuild exactly the
# packages that ship a native addon — each fetches a prebuilt binary for the
# current Node version, or compiles from source using python3/make/g++ above:
#   - better-sqlite3: without it, runtime crashes with "Could not locate the
#     bindings file" (Node resolves it from /app/server/node_modules first).
#   - node-pty (Terminal PTY): the npm package ships prebuilds for darwin/win32
#     ONLY. On Linux its `install` script (node-gyp) must compile pty.node, but
#     `--ignore-scripts` skips it — so without an explicit rebuild the Terminal
#     fails at runtime with "Failed to load native module: pty.node".
RUN cd server && npm ci --ignore-scripts && npm rebuild better-sqlite3 node-pty

# Copy application sources only — never host `server/node_modules` (macOS
# better-sqlite3 .node files break Linux runtime with "invalid ELF header").
COPY server/ ./server/
RUN rm -rf ./server/node_modules && cd server && npm ci --ignore-scripts && npm rebuild better-sqlite3 node-pty
# A failed node-pty build is silent (optional dependency); stop the image build.
COPY scripts/check-native-modules.mjs ./scripts/
RUN AGENT_HUB_REQUIRE_NODE_PTY=1 node scripts/check-native-modules.mjs
# Local embeddings (@huggingface/transformers): onnxruntime-node ships its
# prebuilt binaries for every OS/CPU inside the npm package, so it needs no
# rebuild. Keep only this image's platform (amd64 or arm64 per build) and drop
# the browser-only onnxruntime-web. The model itself downloads at first use
# into the data dir, never into the image.
RUN node server/scripts/prune-onnxruntime.mjs server/node_modules
COPY shared/ ./shared/

# ─── Client build stage ─────────────────────────────────────────────────────
FROM node:22-slim AS client-build

WORKDIR /app

COPY client/package.json client/package-lock.json ./client/
RUN cd client && npm ci

# vite.config.js reads the canonical app version from the repo-root
# package.json (the only one that release-all.yml bumps). Without this COPY
# the build falls back to client/package.json (stuck at 1.2.1) — or, with
# the loud-fail resolver, fails outright. Copy it before `vite build` so
# the bundle's VITE_APP_VERSION matches the released version.
COPY package.json ./
COPY client/ ./client/
COPY shared/ ./shared/
# Vendor control-plane endpoints (build-time; inlined by Vite). Empty by default
# so a self-hosted / fork build never phones home — the first-party release must
# pass these as --build-arg (the ECR publish workflow sources them from GitHub
# repo Variables). VITE_REPLAY_INGEST_ENDPOINT derives from the bug-report origin
# when unset. See .env.example + client/Dockerfile for the same contract.
ARG VITE_BUG_REPORT_ENDPOINT=""
ARG VITE_REPLAY_INGEST_ENDPOINT=""
ARG VITE_RELEASE_BUCKET_BASE=""
RUN cd client && VITE_API_PORT="" \
    VITE_BUG_REPORT_ENDPOINT="${VITE_BUG_REPORT_ENDPOINT}" \
    VITE_REPLAY_INGEST_ENDPOINT="${VITE_REPLAY_INGEST_ENDPOINT}" \
    VITE_RELEASE_BUCKET_BASE="${VITE_RELEASE_BUCKET_BASE}" \
    npm run build

# ─── gitleaks stage ─────────────────────────────────────────────────────────
# The secrets scanner, for both the runtime and the preview image. An exact
# version, checked against the sha256 published on its GitHub release.
FROM node:22-slim AS gitleaks
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu \
 && arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) gl_arch=x64; gl_sha="$GITLEAKS_SHA256_AMD64" ;; \
      arm64) gl_arch=arm64; gl_sha="$GITLEAKS_SHA256_ARM64" ;; \
      *) echo "gitleaks: unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
 && tmp="$(mktemp -d)" \
 && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${gl_arch}.tar.gz" -o "$tmp/gitleaks.tar.gz" \
 && echo "${gl_sha}  $tmp/gitleaks.tar.gz" | sha256sum -c - \
 && tar -xzf "$tmp/gitleaks.tar.gz" -C "$tmp" gitleaks \
 && install -m 0755 "$tmp/gitleaks" /usr/local/bin/gitleaks \
 && rm -rf "$tmp" \
 && gitleaks --version

# ─── Preview stage ──────────────────────────────────────────────────────────
# Booted by docker-compose.preview.yml: the built client and server with fixture
# data. Leaves out the agent CLIs and the other scanners the runtime image
# carries, so it builds fast from an empty cache and cannot run a real agent.
# gitleaks is in, so that the Secrets scan runs on the fixture's repository.
FROM node:22-slim AS preview

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    ripgrep \
 && rm -rf /var/lib/apt/lists/*

# The fixture records its QA runs in a real browser (preview-fixture/qa-videos.ts).
# Only the pinned Playwright is copied, so source changes keep this layer cached.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=build /app/server/node_modules/playwright-core /opt/playwright-core
RUN node /opt/playwright-core/cli.js install --with-deps --no-shell chromium \
 && rm -rf /var/lib/apt/lists/*

COPY --from=gitleaks /usr/local/bin/gitleaks /usr/local/bin/gitleaks

# `node` writes the database to /data and git metadata to /app. The instance
# backup looks for agent workspaces beside the data folder, and the fixture puts
# some there (preview-fixture/agent-workspaces.ts).
RUN install -d -o node -g node /app /data /workspaces
WORKDIR /app

COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/server ./server
COPY --chown=node:node --from=build /app/shared ./shared
COPY --chown=node:node --from=build /app/package.json ./
# Served by /api/docs.
COPY --chown=node:node docs/api/openapi.yaml ./docs/api/openapi.yaml
COPY --chown=node:node --from=client-build /app/client/dist ./client/dist
# Part of the fixture's repository; the Secrets scan can take its allowlist.
COPY --chown=node:node .gitignore .gitleaks.toml ./

USER node
# The fixture project points at /app, and sessions branch worktrees from it. The
# build context has no .git, so give it a history of one commit.
RUN git config --global user.name 'Agent Hub Preview' \
 && git config --global user.email 'preview@agent-hub.invalid' \
 && git init -q -b main \
 && git add -A \
 && git commit -q -m 'Preview checkout'

ENV NODE_ENV=production
ENV AGENT_HUB_DATA_DIR=/data
ENV AGENT_HUB_HOST=0.0.0.0
# Otherwise /api/health reports the commit made above as the build.
ENV AGENT_HUB_GIT_HASH=preview

WORKDIR /app/server
EXPOSE 3051
CMD ["node_modules/.bin/tsx", "index.ts"]

# ─── Runtime stage ───────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

# OS packages the server shells out to or links against.
# Git 2.35+ "dubious ownership": bind mounts and mixed UIDs make git refuse
# the repo; lint-staged / husky pre-commit then fail. Trust all paths in this
# single-tenant agent image.
#
# Python 3 (+ venv + pip + packaging/setuptools) so agents can run Python
# scripts and, under PEP 668, create a venv to pip-install ad-hoc deps.
# `python3-packaging` is required by node-gyp 10+ (`from packaging.version
# import Version`) when a session compiles native addons such as node-pty.
# The build stage already installs python3 to compile better-sqlite3, but
# that stage is discarded, so we install it again here for the runtime
# container.
#
# `imagemagick` brings the MagickWand shared library that the Python `wand`
# package loads at import time (project test suites import it). Use the
# metapackage, not `libmagickwand-6.q16-6`: the versioned library name differs
# between Debian releases and `node:22-slim` is not pinned to one.
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    openssh-client \
    ca-certificates \
    curl \
    unzip \
    openssl \
    bash \
    jq \
    ripgrep \
    tini \
    gnupg \
    python3 \
    python3-venv \
    python3-pip \
    python3-packaging \
    python3-setuptools \
    imagemagick \
 && git config --system --add safe.directory '*' \
 && rm -rf /var/lib/apt/lists/*

# Chromium runtime system libs are NOT hand-maintained here. They are installed
# later via Playwright's own `install-deps` (after server/node_modules is copied)
# so the dep set always matches the *pinned* Chromium build and can't silently
# drift — a stale hand-list is exactly what makes Chromium launch then crash,
# which surfaces to Stagehand as a CDP ECONNREFUSED. See the
# PLAYWRIGHT_BROWSERS_PATH block in the runtime stage below.

# Python 3 + pip — required for any project whose `commands.install` shells
# out to `pip` / `python` during the pre-commit dependency-install step
# (`server/auto-git.ts` → `ensureSessionWorktreeDependenciesInstalled`).
# Without these, projects like webapp (Django backend, `pip install -r
# requirements.txt` in their install command) crash with `pip: not found`,
# write the sticky `.agent-hub-dependency-install-failed` marker into the
# session worktree, and every subsequent commit short-circuits with a 422.
#
# `python-is-python3` provides /usr/bin/python → python3 for projects that
# call `python` directly. Debian 12's `python3-pip` only ships `pip3`, so
# we symlink `pip → pip3` so commands like `pip install -r requirements.txt`
# work without modification.
#
# PEP 668 (enforced on Debian 12 + Python 3.11+) marks system Python as
# externally-managed and refuses `pip install` outside a venv. Since the
# Agent Hub container IS the isolation boundary for every spawned session,
# we opt out at the env level so projects' install commands don't have to
# learn about `--break-system-packages` to run.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv python3-packaging python3-setuptools python-is-python3 \
 && ln -sf /usr/bin/pip3 /usr/local/bin/pip \
 && rm -rf /var/lib/apt/lists/*
ENV PIP_BREAK_SYSTEM_PACKAGES=1

# GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | gpg --dearmor -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] \
      https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# 1Password CLI (`op`), for users who connect a Service Account token in
# Settings → Account → Connections. Official apt repo plus debsig policy, per
# https://www.1password.dev/cli/get-started/. Service accounts need op >= 2.18.
RUN curl -fsSL https://downloads.1password.com/linux/keys/1password.asc \
      | gpg --dearmor -o /usr/share/keyrings/1password-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] \
      https://downloads.1password.com/linux/debian/$(dpkg --print-architecture) stable main" \
      > /etc/apt/sources.list.d/1password.list \
 && mkdir -p /etc/debsig/policies/AC2D62742012EA22 /usr/share/debsig/keyrings/AC2D62742012EA22 \
 && curl -fsSL https://downloads.1password.com/linux/debian/debsig/1password.pol \
      -o /etc/debsig/policies/AC2D62742012EA22/1password.pol \
 && curl -fsSL https://downloads.1password.com/linux/keys/1password.asc \
      | gpg --dearmor -o /usr/share/debsig/keyrings/AC2D62742012EA22/debsig.gpg \
 && apt-get update && apt-get install -y --no-install-recommends 1password-cli \
 && rm -rf /var/lib/apt/lists/* \
 && op --version

# AWS CLI v2 (bundled installer; maps dpkg arch to AWS's x86_64/aarch64 zips).
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) aws_arch=x86_64 ;; \
      arm64) aws_arch=aarch64 ;; \
      *) echo "aws-cli: unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${aws_arch}.zip" -o /tmp/awscliv2.zip \
 && unzip -q /tmp/awscliv2.zip -d /tmp \
 && /tmp/aws/install \
 && rm -rf /tmp/aws /tmp/awscliv2.zip

# AWS Session Manager plugin (required for `aws ssm start-session` — SSM shell
# sessions and port forwarding). The AWS CLI shells out to this binary, so the
# CLI alone is not enough. Official .deb packages map dpkg arch to AWS's
# ubuntu_64bit / ubuntu_arm64 builds.
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) smp_arch=ubuntu_64bit ;; \
      arm64) smp_arch=ubuntu_arm64 ;; \
      *) echo "session-manager-plugin: unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://s3.amazonaws.com/session-manager-downloads/plugin/latest/${smp_arch}/session-manager-plugin.deb" \
      -o /tmp/session-manager-plugin.deb \
 && dpkg -i /tmp/session-manager-plugin.deb \
 && rm -f /tmp/session-manager-plugin.deb

# Docker CLI + Compose v2 plugin (no daemon, no buildx). The runtime
# container talks to the *host* docker daemon over a bind-mounted
# /var/run/docker.sock so PR-env orchestration (legacy; removed by
# PR-Env Removal #4) could spin up per-PR preview containers on the
# host. Worktree previews are the supported preview surface now; the
# docker CLI stays in the image for scaffold-builder and any future
# host-side container ops.
#
# We install only the CLI + compose plugin — buildx and the daemon
# would just bloat the image. The CLI's wire protocol is
# version-skew tolerant against a slightly newer/older host daemon, so
# we don't pin a specific major. Source from the official Docker apt
# repo (matches the host's install source on AL2023 / Ubuntu / Debian).
#
# WARNING: a mounted docker socket grants the agent-hub container
# root-equivalent control of the host. The launch script
# (/usr/local/bin/agenthub-server-run.sh) is what actually performs the
# bind-mount + group-add; this layer just supplies the binaries needed
# to use it. Acceptable only for trusted single-tenant Hub deployments.
RUN install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg \
      | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
 && chmod a+r /etc/apt/keyrings/docker.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
      https://download.docker.com/linux/debian $(. /etc/os-release && echo \"$VERSION_CODENAME\") stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update && apt-get install -y --no-install-recommends \
      docker-ce-cli docker-compose-plugin \
 && rm -rf /var/lib/apt/lists/*

# PostgreSQL client tools and Amazon's certificates, for the databases of production
# apps (server/preview/production-database-server.ts). pg_dump must not be older than
# the server, which is version 17 (ops/terraform/production-database.tf); Debian's is.
RUN curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      | gpg --dearmor -o /usr/share/keyrings/postgresql-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/postgresql-archive-keyring.gpg] \
      https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-17 \
 && rm -rf /var/lib/apt/lists/* \
 && install -d /usr/local/share/agent-hub \
 && curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
      -o /usr/local/share/agent-hub/rds-global-bundle.pem \
 && pg_dump --version | grep -q ' 17\.'

# Claude Code CLI
# Pin an exact version. Unpinned installs are frozen by Docker layer caching at
# whatever was latest when the layer first built (and never refresh), which
# stranded prod on 2.1.243 — too old for newer models ("version 2.1.251 or
# newer is required"). Bumping this literal busts the cache and forces a real
# reinstall. Update deliberately when a newer CLI is needed.
RUN npm install -g @anthropic-ai/claude-code@2.1.325

# Gemini CLI — lets agents run the `gemini-cli` engine.
# See https://geminicli.com/docs/ for install + auth details.
RUN npm install -g @google/gemini-cli

# OpenAI Codex CLI. Pinning makes model support auditable and ensures a version
# bump invalidates Docker's cached install layer.
RUN npm install -g @openai/codex@0.156.1

# Security scanner engines (secrets, SAST, IaC, GitHub Actions workflows). Exact versions, each checked
# against the sha256 published on its GitHub release; never `latest`, never an
# install script. Trivy 0.69.4-0.69.6 were compromised (GHSA-69fq-xp46-6x23),
# so stay off that range when bumping. gitleaks comes from its own stage.
COPY --from=gitleaks /usr/local/bin/gitleaks /usr/local/bin/gitleaks
ARG OPENGREP_VERSION=2.1.0
ARG OPENGREP_SHA256_AMD64=d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974
ARG OPENGREP_SHA256_ARM64=3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092
ARG TRIVY_VERSION=0.76.2
ARG TRIVY_SHA256_AMD64=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf
ARG TRIVY_SHA256_ARM64=ab9d51f86e6a5fb936f605faff6b593ac51bc378fff4d3e8b9d58358b9c367c3
# GitHub Actions workflow auditor (MIT). No static musl build is published;
# the gnu builds need only libc, libm and libgcc_s from the base image.
ARG ZIZMOR_VERSION=1.33.1
ARG ZIZMOR_SHA256_AMD64=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
ARG ZIZMOR_SHA256_ARM64=aa487c792a7cbbe86e4f8dccd3b66de33b3b51813c090aaa0842d7ea08a3fc35
# Trivy's misconfiguration checks bundle, pinned by OCI digest and baked into
# TRIVY_CACHE_DIR so IaC scans run with --skip-check-update and no network.
ARG TRIVY_CHECKS_BUNDLE=mirror.gcr.io/aquasec/trivy-checks@sha256:b591e9190cff4aa4e385b1a25bccfd9ecf178d3c77fd194e1410b7ce7e1df058
ENV TRIVY_CACHE_DIR=/opt/trivy-cache
RUN set -eu \
 && arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) og_asset=opengrep_linux_x86; og_sha="$OPENGREP_SHA256_AMD64"; tv_arch=64bit; tv_sha="$TRIVY_SHA256_AMD64"; zz_arch=x86_64; zz_sha="$ZIZMOR_SHA256_AMD64" ;; \
      arm64) og_asset=opengrep_linux_aarch64; og_sha="$OPENGREP_SHA256_ARM64"; tv_arch=ARM64; tv_sha="$TRIVY_SHA256_ARM64"; zz_arch=aarch64; zz_sha="$ZIZMOR_SHA256_ARM64" ;; \
      *) echo "security scanners: unsupported architecture: $arch" >&2; exit 1 ;; \
    esac \
 && tmp="$(mktemp -d)" \
 && curl -fsSL "https://github.com/opengrep/opengrep/releases/download/v${OPENGREP_VERSION}/${og_asset}" -o "$tmp/opengrep" \
 && echo "${og_sha}  $tmp/opengrep" | sha256sum -c - \
 && install -m 0755 "$tmp/opengrep" /usr/local/bin/opengrep \
 && curl -fsSL "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-${tv_arch}.tar.gz" -o "$tmp/trivy.tar.gz" \
 && echo "${tv_sha}  $tmp/trivy.tar.gz" | sha256sum -c - \
 && tar -xzf "$tmp/trivy.tar.gz" -C "$tmp" trivy \
 && install -m 0755 "$tmp/trivy" /usr/local/bin/trivy \
 && curl -fsSL "https://github.com/zizmorcore/zizmor/releases/download/v${ZIZMOR_VERSION}/zizmor-${zz_arch}-unknown-linux-gnu.tar.gz" -o "$tmp/zizmor.tar.gz" \
 && echo "${zz_sha}  $tmp/zizmor.tar.gz" | sha256sum -c - \
 && tar -xzf "$tmp/zizmor.tar.gz" -C "$tmp" zizmor \
 && install -m 0755 "$tmp/zizmor" /usr/local/bin/zizmor \
 && mkdir -p "$tmp/empty" "$TRIVY_CACHE_DIR" \
 && trivy config --quiet --skip-version-check --disable-telemetry \
      --cache-dir "$TRIVY_CACHE_DIR" --checks-bundle-repository "$TRIVY_CHECKS_BUNDLE" "$tmp/empty" \
 && test -f "$TRIVY_CACHE_DIR/policy/metadata.json" \
 && chmod -R a+rX "$TRIVY_CACHE_DIR" \
 && rm -rf "$tmp" \
 && gitleaks --version && opengrep --version && trivy --version && zizmor --version

WORKDIR /app

# Own app files at copy time. A recursive chown over ./node_modules alone can take
# many minutes on Docker Desktop; COPY --chown avoids that walk entirely.
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/server ./server
COPY --chown=node:node --from=build /app/shared ./shared
COPY --chown=node:node --from=build /app/package.json ./
# Served by /api/docs.
COPY --chown=node:node docs/api/openapi.yaml ./docs/api/openapi.yaml

# Copy client dist for serving the web UI
COPY --chown=node:node --from=client-build /app/client/dist ./client/dist

# Writable mount points only (not all of /app).
# Pre-create /home/node/.agent-hub (and its projects/workspaces children) owned by
# node. Without this, docker auto-creates the parent as ROOT when the run script
# bind-mounts .agent-hub/workspaces, so the node user (uid 1000) then can't mkdir
# .agent-hub/projects/<id> at project-onboarding time (EACCES at projects.ts).
RUN mkdir -p /data /app/uploads /home/node/.agent-hub/projects /home/node/.agent-hub/workspaces \
    && chown node:node /data /app/uploads \
    && chown -R node:node /home/node/.agent-hub

# Playwright Chromium — system deps + fixed install location.
#
# PLAYWRIGHT_BROWSERS_PATH decouples the browser install dir from $HOME/user, so
# `chromium.executablePath()` resolves to the SAME path at build time (root) and
# at run time (the node user) regardless of which HOME the server runs under —
# the old default (~/.cache/ms-playwright) silently breaks if those differ.
#
# `playwright install-deps chromium` (root/apt) installs the exact system
# libraries the *pinned* playwright in server/node_modules needs, replacing the
# hand-maintained apt list that could drift from the installed Chromium build.
# A drifted/incomplete lib set lets Chromium spawn and then crash, which the
# Stagehand CDP handshake reports as ECONNREFUSED — the failure mode we're
# closing here. The browser binary itself is downloaded below as the node user.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN mkdir -p /ms-playwright \
    && chown node:node /ms-playwright \
    && cd /app/server && npx playwright install-deps chromium \
    && rm -rf /var/lib/apt/lists/*

# chromedriver + `chromium` shim, matched to the SAME pinned Playwright Chromium.
#
# Agent sessions run inside this container, so a project whose e2e suite is
# Selenium/WebDriver-based (chromedriver on PATH, no Selenium Manager) has no
# driver to launch — Playwright and Stagehand drive Chromium over CDP and never
# needed one. The version is read from playwright-core's browsers.json, so a
# Playwright bump re-resolves the driver on the next build; the shared installer
# (server/docker/install-chromedriver.sh, also used by the Finalize runner image)
# refuses to cross the browser's major line. `chromium` / `chromium-browser` on
# PATH point at Playwright's binary so chromedriver's default browser lookup
# finds it without a per-project `binary_location`. Runs as root (writes to
# /usr/local/bin); the symlink target is filled by the Chromium download step
# below. No-op on arm64, where CfT publishes no Linux driver.
RUN cd /app/server \
    && chromium_version="$(jq -r '.browsers[] | select(.name == "chromium") | .browserVersion' node_modules/playwright-core/browsers.json)" \
    && /app/server/docker/install-chromedriver.sh "$chromium_version" \
    && chromium_bin="$(node -e 'process.stdout.write(require("playwright").chromium.executablePath())')" \
    && ln -sfn "$chromium_bin" /usr/local/bin/chromium \
    && ln -sfn "$chromium_bin" /usr/local/bin/chromium-browser

# Cursor Agent CLI — official installer drops the `agent` symlink at
# ~/.local/bin/agent; config.ts defaults cursorBin there for HOME=/home/node so
# Settings auth flows work without manual path overrides. Install URL:
# https://cursor.com/docs/cli/installation
USER node
RUN curl -fsSL https://cursor.com/install | bash

# Grok installs under ~/.grok/bin; also expose it on the server's PATH.
# Pin the release so cached image builds carry the verified CLI update.
ARG GROK_CLI_VERSION=1.0.40
RUN curl -fsSL https://x.ai/cli/install.sh | bash -s -- "$GROK_CLI_VERSION" \
    && ln -sfn "$HOME/.grok/bin/grok" "$HOME/.local/bin/grok"

# Muse Code (Meta). Pinned binary with a manifest checksum check instead of the
# self-updating launcher; lands at ~/.local/bin/muse, the museBin default.
ARG MUSE_CLI_VERSION=1.4.6-R6000.1
RUN /app/server/docker/install-muse.sh "$MUSE_CLI_VERSION"

# Download Playwright's Chromium as the node user using the PINNED playwright in
# server/node_modules (note `cd /app/server` + bare `npx playwright`, NOT
# `npx --yes playwright`). `npx --yes` at /app cannot resolve the local pinned
# playwright, so it fetches the LATEST playwright and a Chromium revision that
# won't match the runtime lib — leaving chromium.executablePath() pointing at a
# build that isn't there. Installs into PLAYWRIGHT_BROWSERS_PATH (set above).
RUN cd /app/server && npx playwright install chromium

ENV AGENT_HUB_DATA_DIR=/data
ENV AGENT_HUB_HOST=0.0.0.0
ENV NODE_ENV=production
# PEP 668: this Debian Bookworm runtime marks the system Python as
# "externally managed", so `pip install ...` outside a venv fails with
# `error: externally-managed-environment`. The same opt-out is set on the
# per-spawn install env in server/worktree.ts; setting it on the image
# means agent-driven shells (e.g. `pip install` from a skill or user
# instruction) also work without per-call --break-system-packages flags.
# Operators who want PEP 668 enforcement back can set
# PIP_REQUIRE_VIRTUALENV=1, which pip honours over PIP_BREAK_SYSTEM_PACKAGES.
ENV PIP_BREAK_SYSTEM_PACKAGES=1

WORKDIR /app/server

VOLUME /data
EXPOSE 3051

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node_modules/.bin/tsx", "index.ts"]
