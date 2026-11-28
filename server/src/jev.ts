import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";

/**
 * The Jev call module (issue #127, ADR 0005): one TypeSafe System One call, run through TypeSafe's
 * official Python SDK as one subprocess per call. The server runs `TYPESAFE_PYTHON -I
 * judge/system_one.py`, writes one JSON request on its stdin, and reads one JSON line back. The
 * script and this module are the two ends of that contract, so the contract is a type here: the
 * request, the reply, and the failure kinds.
 *
 * The call never throws to its callers: every way it can go wrong answers as a failure the risk
 * judge can put in a note — an HTTP status with TypeSafe's own `detail`, a timeout, a connection
 * error, or "the SDK is not installed / did not run".
 *
 * The token travels on stdin, never in the environment or in argv. The child's environment is the
 * server's with `WORKBENCH_MASTER_KEY` and every `TYPESAFE_*` variable removed, so the judge's
 * proxy variables still reach it and only Settings decides where Jev is called and with which key.
 * A cancel (the user's click on a permission card, a stopped run) kills the child at once; the
 * server also kills it at the judge time limit.
 *
 * A passing TypeSafe failure is retried inside that limit (issue #128). `timeoutMs` is the judge
 * time limit and the script uses it twice — as the per-request timeout and as the whole retry
 * budget — so a retried call cannot outlast it. The retry rule itself (which statuses, how many,
 * `retry-after`) is the script's `RetryPolicy`. The server's kill at the limit plus a grace is the
 * backstop when the child ignores both.
 */

/** The script's path is fixed by the server, never by Settings. Isolated mode keeps a planted module out. */
const JUDGE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "judge", "system_one.py");
/** How long past the judge time limit the server waits before it kills the child. */
export const KILL_GRACE_MS = 2_000;

/** One System One question, as the risk judge words it. */
export type NoulQuestion = { type: "noul"; instructions: string; criteria: { true: string; false: string } };

/** What the server writes on the script's stdin. */
export type SystemOneRequest = {
  /** The SDK's base URL: the saved judge URL without its trailing `/v1` (the SDK adds `/v1/systemone`). */
  baseUrl: string;
  /** The saved token for this origin, or nothing: the script then sends its fixed placeholder. */
  apiKey?: string;
  model: string;
  /** The call under judgement, as `stateOf` builds it. */
  state: unknown;
  questions: Record<string, NoulQuestion>;
  /** The judge time limit (`AUTO_APPROVE_TIMEOUT_MS`): the script's per-request timeout and its whole retry budget, and the server's kill at this plus a grace. */
  timeoutMs: number;
};

/** The API's own answers, keyed by question name. */
export type SystemOneAnswers = Record<string, { type?: string; noul?: unknown }>;
/** What a passing call answers: the model that answered, and its answers. */
export type SystemOneResult = { model?: string; answers?: SystemOneAnswers };

/** The failure kinds the script may answer with. One list, so the script, this validator and the
 * note words cannot drift apart. */
export const SYSTEM_ONE_FAILURE_KINDS = ["http", "timeout", "connection", "sdk"] as const;
export type SystemOneFailureKind = (typeof SYSTEM_ONE_FAILURE_KINDS)[number];

/** The one JSON line the script writes on stdout. `status` and `detail` come with an HTTP failure. */
export type SystemOneReply =
  | { ok: true; result: SystemOneResult }
  | { ok: false; kind: SystemOneFailureKind; status?: number; detail?: string; message?: string };

/** How the call went wrong. `aborted` is the server's own kind: a cancel killed the child. */
export type SystemOneFailure = { kind: SystemOneFailureKind | "aborted"; status?: number; detail?: string; message: string };
export type SystemOneCall = { ok: true; result: SystemOneResult } | { ok: false; failure: SystemOneFailure };

/** The saved judge URL's SDK base URL, or nothing when it is not a System One URL.
 * The user types `https://api.typesafe.ai/v1`, and the SDK calls `<base>/v1/systemone`, so the
 * trailing `/v1` (and any trailing slash) comes off here. A URL that does not end in `/v1` would
 * send the call somewhere else than today's client did, so it has no base URL. */
export function sdkBaseUrl(savedUrl: string): string | undefined {
  const url = savedUrl.replace(/\/+$/, "");
  return /\/v1$/i.test(url) ? url.slice(0, -3) : undefined;
}

/** The one reason such a URL is refused, on the card and at Save: it names the path the SDK calls
 * and the fix. (issue #129: Settings → Save refuses it, a saved one is a `failed` verdict.) */
export const sdkUrlNote = (savedUrl: string) => `the TypeSafe SDK calls ${savedUrl.replace(/\/+$/, "")}/v1/systemone; give the URL that ends in /v1`;

/** The judge subprocess's environment: the server's own, with the master key and every `TYPESAFE_*`
 * variable removed. Proxy variables (`HTTPS_PROXY`, `NO_PROXY`) still reach it, and the SDK trusts
 * the system certificate store. */
export function judgeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (name === "WORKBENCH_MASTER_KEY" || name.startsWith("TYPESAFE_")) continue;
    out[name] = value;
  }
  return out;
}

/** The reason a call that never reached the SDK failed. It names the Python, never a key. */
const noSdk = () => `the TypeSafe SDK is not installed at ${config.typesafePython} (or judge/${path.basename(JUDGE_SCRIPT)} did not run)`;

/** The one JSON line, and only one, or nothing. */
function readReply(stdout: string): SystemOneReply | undefined {
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    return undefined;
  }
  const r = parsed as SystemOneReply;
  if (r?.ok === true) return typeof r.result === "object" && r.result !== null ? r : undefined;
  if (r?.ok === false) return (SYSTEM_ONE_FAILURE_KINDS as readonly string[]).includes(r.kind) ? r : undefined;
  return undefined;
}

/** Why a child that answered nothing usable failed. It names what the child did, so a working SDK
 * install is never called missing, and a child that exited says its exit code. */
function unreadableChild(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return `judge/${path.basename(JUDGE_SCRIPT)} was killed by ${signal}`;
  if (code === 0) return `judge/${path.basename(JUDGE_SCRIPT)} answered with nothing the server can read (stdout is not one JSON line)`;
  if (code === null) return noSdk();
  return `${noSdk()} (exit code ${code})`;
}

/** Ask Jev once. Never throws: a failure is the answer. `cancel` kills the child at once. */
export function callSystemOne(request: SystemOneRequest, cancel?: AbortSignal): Promise<SystemOneCall> {
  if (cancel?.aborted) return Promise.resolve({ ok: false, failure: { kind: "aborted", message: "the judge call was cancelled" } });
  return new Promise<SystemOneCall>((resolve) => {
    const done = (call: SystemOneCall) => {
      clearTimeout(timer);
      cancel?.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = call;
      resolve(call);
    };
    let settled: SystemOneCall | undefined;
    let killed: "timeout" | "aborted" | undefined;
    /** Kill the whole child group: a Python that started something else must not outlive the call. */
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const kill = (why: "timeout" | "aborted") => {
      if (settled || killed) return;
      killed = why;
      killGroup();
      // The answer is already known, and its stdout may stay open behind a grandchild: do not wait for it.
      done(why === "aborted" ? { ok: false, failure: { kind: "aborted", message: "the judge call was cancelled" } } : { ok: false, failure: { kind: "timeout", message: "the judge call did not answer in time" } });
    };
    const onAbort = () => kill("aborted");
    const timer = setTimeout(() => kill("timeout"), Math.max(1, request.timeoutMs) + KILL_GRACE_MS);

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(config.typesafePython, ["-I", JUDGE_SCRIPT], { env: judgeChildEnv(), stdio: ["pipe", "pipe", "ignore"], detached: true });
    } catch {
      clearTimeout(timer);
      resolve({ ok: false, failure: { kind: "sdk", message: noSdk() } });
      return;
    }
    cancel?.addEventListener("abort", onAbort, { once: true });

    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stdout.on("error", () => {});
    child.stdin.on("error", () => {});
    child.on("error", () => done({ ok: false, failure: { kind: "sdk", message: noSdk() } }));
    child.on("close", (code, signal) => {
      if (killed) {
        done(killed === "aborted" ? { ok: false, failure: { kind: "aborted", message: "the judge call was cancelled" } } : { ok: false, failure: { kind: "timeout", message: "the judge call did not answer in time" } });
        return;
      }
      const reply = readReply(stdout);
      if (!reply) {
        done({ ok: false, failure: { kind: "sdk", message: unreadableChild(code, signal) } });
        return;
      }
      if (reply.ok) {
        done({ ok: true, result: reply.result });
        return;
      }
      done({ ok: false, failure: { kind: reply.kind, status: reply.status, detail: reply.detail, message: reply.message ?? "" } });
    });

    child.stdin.write(JSON.stringify(request));
    child.stdin.end();
  });
}
