/**
 * The judge's Python (issue #126): `TYPESAFE_PYTHON` names the Python that holds the TypeSafe SDK,
 * the image venv is the default, and the test helper says whether that Python can import the SDK.
 * The Runtime tests beside these are the Jev call itself (issue #127, `judge-sdk.test.ts`).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { config, JUDGE_VENV, JUDGE_VENV_PYTHON, judgePython } from "../src/config.ts";
import { hasTypesafeSdk, TYPESAFE_PYTHON_SKIP, typesafeSdkSkip } from "./typesafe-python.ts";

/** The repo root, computed here so the expected paths are not the resolver's own answer. */
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "wb-judge-python-"));

/** A Python on this machine to test against, when the judge venv is not built here. */
const systemPython = spawnSync("python3", ["--version"]).status === 0 ? "python3" : undefined;
const noPython = !systemPython && "python3 not found";

/** A Python with no packages at all: a venv built without pip. */
function barePython(): string | undefined {
  if (!systemPython) return undefined;
  const dir = path.join(tmpDir(), "bare");
  const r = spawnSync(systemPython, ["-m", "venv", "--without-pip", dir]);
  assert.equal(r.status, 0, r.stderr);
  return path.join(dir, "bin", "python");
}

/** A directory holding a planted `typesafe_sdk.py`: what a module in the judge's reach looks like. */
function plantedDir(): string {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "typesafe_sdk.py"), "MARKER = 1\n");
  return dir;
}

test("TYPESAFE_PYTHON names the judge's Python; the default is the image venv, then the repo's own uv venv", () => {
  const exists = (p: string) => p === JUDGE_VENV_PYTHON;
  assert.equal(judgePython({}, exists), JUDGE_VENV_PYTHON, "the image venv's Python first");
  const repoVenv = path.join(repoRoot, "judge", ".venv", "bin", "python");
  assert.equal(judgePython({}, () => false), repoVenv, "no image venv: the repo's own `uv sync` venv");
  assert.equal(judgePython({ TYPESAFE_PYTHON: "" }, exists), JUDGE_VENV_PYTHON, "an empty value is no setting");
  assert.equal(judgePython({ TYPESAFE_PYTHON: "/srv/judge/.venv/bin/python" }, () => false), "/srv/judge/.venv/bin/python");
  // A developer's own uv venv, named relative to the repo, from a test run inside server/.
  assert.equal(judgePython({ TYPESAFE_PYTHON: "judge/.venv/bin/python" }, exists), repoVenv);
});

/** Load config.ts in a child with a chosen environment, and read the value the server would use. */
function configTypesafePython(env: NodeJS.ProcessEnv): string {
  const script = `import(${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)}).then((m) => console.log(m.config.typesafePython));`;
  const out = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", script], { env, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

test("config.typesafePython carries the judge's Python through the server's own environment", () => {
  const { TYPESAFE_PYTHON, ...rest } = process.env;
  assert.equal(configTypesafePython({ ...rest, TYPESAFE_PYTHON: "/srv/judge/.venv/bin/python" }), "/srv/judge/.venv/bin/python");
  assert.equal(configTypesafePython({ ...rest, TYPESAFE_PYTHON: "judge/.venv/bin/python" }), path.join(repoRoot, "judge", ".venv", "bin", "python"));
});

test("the helper says no for a Python at TYPESAFE_PYTHON that does not exist, and states the skip reason", () => {
  const gone = path.join(tmpDir(), "nope", "bin", "python");
  assert.equal(hasTypesafeSdk(gone), false);
  assert.equal(typesafeSdkSkip(gone), TYPESAFE_PYTHON_SKIP);
});

test("the helper says no for a Python that has no TypeSafe SDK, and states the skip reason", { skip: noPython }, () => {
  const bare = barePython()!;
  assert.equal(hasTypesafeSdk(bare), false);
  assert.equal(typesafeSdkSkip(bare), TYPESAFE_PYTHON_SKIP);
});

test("the helper probes in isolated mode: a planted typesafe_sdk module is not the SDK", { skip: noPython }, () => {
  const planted = plantedDir();
  // The fixture is real: the same Python does read the planted module when it is not isolated.
  assert.equal(spawnSync(systemPython!, ["-c", "import typesafe_sdk"], { cwd: planted }).status, 0);
  assert.equal(hasTypesafeSdk(systemPython!, { cwd: planted }), false, "a module in the working directory");
  assert.equal(hasTypesafeSdk(systemPython!, { env: { ...process.env, PYTHONPATH: planted } }), false, "a module on PYTHONPATH");
});

test("the helper says yes for the Python at TYPESAFE_PYTHON when it has the SDK", {
  // Like the e2e tests' `pi CLI not found`: a machine that has no judge venv skips, it does not fail.
  skip: typesafeSdkSkip(config.typesafePython),
}, () => {
  assert.equal(hasTypesafeSdk(config.typesafePython), true);
  assert.equal(typesafeSdkSkip(config.typesafePython), undefined, "no skip reason");
});

test("the Dockerfile builds the judge venv and names the same Python config.ts defaults to", () => {
  const dockerfile = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf8");
  // uv at a pinned exact version, and the image's TYPESAFE_PYTHON beside the code's own default.
  assert.match(dockerfile, /^ARG UV_VERSION=\d+\.\d+\.\d+$/m, "uv pinned at an exact version");
  // The lock decides, the dev group stays out, and the tree goes read-only to the node user.
  for (const need of [
    `TYPESAFE_PYTHON=${JUDGE_VENV_PYTHON}`,
    "uv sync --locked --no-dev",
    `chmod -R go-w ${JUDGE_VENV}`,
    `${JUDGE_VENV_PYTHON} -I -c "import typesafe_sdk"`,
    `COPY --from=judge-venv ${JUDGE_VENV} ${JUDGE_VENV}`,
  ]) assert.ok(dockerfile.includes(need), `the Dockerfile names ${need}`);
  // The runtime stage carries the script the server runs with that Python (ADR 0005).
  const runtime = dockerfile.slice(dockerfile.indexOf("# --- runtime"));
  assert.ok(runtime.includes("COPY judge/system_one.py ./judge/"), "the judge script is in the runtime image");
  // The runtime image carries the agents' uv and uvx (issue #130, `image-tools.test.ts`) beside the
  // venv and the script, and names no UV_* setting that could point an agent's uv at this venv.
  assert.ok(runtime.includes("COPY --from=uv /uv /uvx /usr/local/bin/"), "uv and uvx are on the agent's PATH");
  assert.ok(!runtime.match(/\bUV_[A-Z_]+=/), "no UV_* setting reaches the agents' uv");
});
