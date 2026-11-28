import { spawnSync } from "node:child_process";
import { config } from "../src/config.ts";

/**
 * The judge Python probe for the tests (issue #126). The Risk judge's System One call runs the
 * TypeSafe SDK in a subprocess (ADR 0005), so a test that reaches a System One judge needs the SDK
 * installed at `TYPESAFE_PYTHON`. Like the e2e tests' `pi CLI not found`, every such test skips with
 * this reason when it is not there; the OpenAI-compatible and "local" judge tests never skip for it.
 */

/** The skip reason a test states when the Python at TYPESAFE_PYTHON cannot import the SDK. */
export const TYPESAFE_PYTHON_SKIP = "TypeSafe SDK not found at TYPESAFE_PYTHON";

/** Can this Python import the TypeSafe SDK? Probed in isolated mode (`-I`), as the judge runs it:
 * no module in the working directory and nothing on PYTHONPATH can stand in for the SDK. */
export function hasTypesafeSdk(python: string = config.typesafePython, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): boolean {
  return spawnSync(python, ["-I", "-c", "import typesafe_sdk"], { cwd: opts.cwd, env: opts.env }).status === 0;
}

/** The `test()` skip option for a test that needs the SDK: the reason, or nothing when it can run. */
export function typesafeSdkSkip(python: string = config.typesafePython): string | undefined {
  return hasTypesafeSdk(python) ? undefined : TYPESAFE_PYTHON_SKIP;
}
