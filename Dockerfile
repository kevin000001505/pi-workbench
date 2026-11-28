# syntax=docker/dockerfile:1

# uv at a pinned exact version: the judge venv is built with it (issue #126), and the same pinned
# binaries ride into the runtime image for the agents (issue #130).
ARG UV_VERSION=0.13.10

# --- web UI ---------------------------------------------------------------------------------
FROM node:24-bookworm-slim AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY shared/ /app/shared/
COPY web/ ./
RUN npm run build

# --- Matt Pocock's skills at a pinned commit --------------------------------------------------
FROM node:24-bookworm-slim AS skills
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
ARG MATT_SKILLS_REF=a496f5513d4a4cf889bc48e189e579f4b0bdf6aa
RUN git init -q /src && cd /src \
 && git remote add origin https://github.com/mattpocock/skills.git \
 && git fetch -q --depth 1 origin "$MATT_SKILLS_REF" && git checkout -q FETCH_HEAD \
 && mkdir -p /skills && cp -r skills/engineering skills/productivity /skills/

# --- TypeSafe's skill (typesafe-ai/skills, MIT) at a pinned commit (tag v0.6.2) ------------------
# Kept out of the skills dir pi scans: only sessions created with the TypeSafe box load it.
FROM node:24-bookworm-slim AS typesafe-skill
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
ARG TYPESAFE_SKILLS_REF=302eea662c54bca6730873fe245bec1d69ebc23d
RUN git init -q /src && cd /src \
 && git remote add origin https://github.com/typesafe-ai/skills.git \
 && git fetch -q --depth 1 origin "$TYPESAFE_SKILLS_REF" && git checkout -q FETCH_HEAD \
 && mkdir -p /optional-skills && cp -r skills/typesafe-ai /optional-skills/

# --- the Risk judge's Python venv (typesafe-sdk, locked) ------------------------------------
# Built from the judge/ uv project with uv at the pinned exact version. The venv is not a skills
# directory and is on no pi process's path. The uv binary itself also goes to the runtime image, for
# the agents (issue #130); these UV_* settings belong to this stage only.
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv
FROM node:24-bookworm-slim AS judge-venv
COPY --from=uv /uv /usr/local/bin/uv
# The same interpreter the runtime image gets from apt (Debian bookworm's python3, 3.11): the venv's
# bin/python points at /usr/bin/python3, so it resolves in the runtime image too.
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/*
# The system interpreter only, and copies instead of cache hardlinks: the venv must be a tree to copy.
ENV UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PYTHON_PREFERENCE=only-system \
    UV_PROJECT_ENVIRONMENT=/opt/workbench/judge-venv
WORKDIR /judge
COPY judge/pyproject.toml judge/uv.lock ./
# --locked installs exactly what uv.lock pins, with its hashes; --no-dev keeps dev groups out.
# Built as root, and stripped of group/other write: the node user and the agents can read it, not change it.
RUN uv sync --locked --no-dev \
 && chmod -R go-w /opt/workbench/judge-venv \
 && /opt/workbench/judge-venv/bin/python -I -c "import typesafe_sdk"

# --- runtime --------------------------------------------------------------------------------
FROM node:24-bookworm-slim
ARG PI_VERSION=1.4.0

# Tools the agent works with: git + gh for GitHub, ripgrep for search, and common build toolchains.
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates curl ripgrep jq less procps openssh-client \
      python3 python3-venv python3-pip build-essential \
 && mkdir -p -m 755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*

# uv and uvx for the agents (issue #130): the same pinned binaries the judge venv was built with, on
# the PATH beside apt's python3, python3-venv and python3-pip, which stay so a pip-based repo works.
# Read-only to the node user, and no UV_* is set here: an agent's `uv sync` writes in its own worktree,
# never in the judge's venv. `uv add` and `uv pip install` read as package installs to the approval
# rules; `uvx`, `uv run --with`, `uv tool install` and `uv sync` are left as `npx` and `npm ci` are.
COPY --from=uv /uv /uvx /usr/local/bin/

RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}"

# Every git command in the container (the agent's too) authenticates to github.com with GITHUB_TOKEN.
RUN git config --system credential.https://github.com.helper \
      '!f() { test "$1" = get && echo username=x-access-token && echo "password=${GITHUB_TOKEN:-$GH_TOKEN}"; }; f' \
 && git config --system init.defaultBranch main \
 && git config --system --add safe.directory '*'

WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev
COPY shared/ ./shared/
COPY server/src/ ./server/src/
COPY pi-extension/ ./pi-extension/
COPY --from=web /app/web/dist ./web/dist
COPY --from=skills /skills /opt/workbench/skills
# Workbench-bundled skills (asd-ste100, resolving-merge-conflicts), merged into the same dir pi scans.
COPY skills/ /opt/workbench/skills/
COPY --from=typesafe-skill /optional-skills /opt/workbench/optional-skills
# The Risk judge's venv, owned by root and read-only to the node user (issue #126). The server runs
# its Python in isolated mode with the judge script below, one subprocess per Jev call (ADR 0005).
COPY --from=judge-venv /opt/workbench/judge-venv /opt/workbench/judge-venv
# The judge script the server runs (server/src/jev.ts names it beside the venv's Python).
COPY judge/system_one.py ./judge/

RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8787 \
    SKILLS_DIR=/opt/workbench/skills \
    OPTIONAL_SKILLS_DIR=/opt/workbench/optional-skills \
    PI_EXTENSION=/app/pi-extension/workbench.ts \
    WEB_DIR=/app/web/dist \
    TYPESAFE_PYTHON=/opt/workbench/judge-venv/bin/python
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/main.ts"]
