/**
 * The agent's toolchain in the runtime image (issue #130): uv and uvx at the pinned version, on the
 * PATH beside apt's python3, python3-venv and python3-pip, which stay so a pip-based repo still works.
 * These tests read the Dockerfile; the acceptance in the built image is checked with a real build
 * (AGENTS.md "Checks"). The approval rule for `uv add` / `uv pip install` is the `pkg` rule in
 * `unit.test.ts`: the new binaries change no rule.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const dockerfile = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");

/** The runtime stage: everything after its `FROM`, which is the image the agent works in. */
function runtimeStage(): string {
  return dockerfile.slice(dockerfile.indexOf("# --- runtime"));
}

test("uv and uvx ride into the runtime image from the uv stage pinned at an exact version", () => {
  // The source: the official uv image, at one exact version (the same uv the judge venv is built with).
  assert.match(dockerfile, /^ARG UV_VERSION=\d+\.\d+\.\d+$/m, "uv pinned at an exact version");
  assert.ok(dockerfile.includes("FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv"), "the official uv image at that pin");
  // Both binaries, on the PATH the agent's shell reads.
  const runtime = runtimeStage();
  assert.ok(runtime.includes("COPY --from=uv /uv /uvx /usr/local/bin/"), "uv and uvx copied into the runtime image");
});

test("apt python3, python3-pip and python3-venv stay, so a pip-based repo still works", () => {
  const apt = runtimeStage().split("RUN npm install")[0];
  for (const need of ["python3 ", "python3-venv", "python3-pip"]) assert.ok(apt.includes(need), `apt installs ${need.trim()}`);
});

test("the runtime image names no shared uv environment: an agent's uv writes in its own worktree", () => {
  // UV_PROJECT_ENVIRONMENT in the runtime image would point every agent's `uv sync` at one venv,
  // including the judge's read-only one. The build stage keeps its own settings; the runtime keeps none.
  assert.ok(!/\bUV_[A-Z_]+=/.test(runtimeStage()), `no UV_* setting in the runtime stage: ${runtimeStage().match(/\bUV_[A-Z_]+/g)}`);
});
