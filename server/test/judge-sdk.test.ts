/**
 * The Risk judge's System One call (issue #127, ADR 0005): Jev is asked through TypeSafe's official
 * Python SDK, run by the server as one subprocess per call. The tests are the risk judge's public
 * functions against `mock-judge.ts` over HTTP, with the real SDK subprocess in between: no mock of
 * the subprocess, no Python test runner. Every test that reaches a System One judge skips when
 * `TYPESAFE_PYTHON` has no SDK (AGENTS.md "Checks"); the OpenAI-compatible and local judge tests in
 * the other files never skip for it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { DANGEROUS, RISKY, SAFE, startMockJudge } from "./mock-judge.ts";
import { typesafeSdkSkip } from "./typesafe-python.ts";
import { configureAutoApprove, getAutoApproveSettings, JEV_DEFAULT_BASE_URL, JEV_DEFAULT_MODEL, jevBaseUrl, jevModel, judgeName, judgePermission, listModelsFor, saveAutoApproveKey, saveAutoApproveSettings, savedJudgeToken, testJudge } from "../src/autoapprove.ts";
import { callSystemOne, judgeChildEnv, KILL_GRACE_MS } from "../src/jev.ts";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { SecretStore } from "../src/secrets.ts";

const TOKEN = "jev-secret-token";
const skip = typesafeSdkSkip();

const tmpDb = () => openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-jev-")), "t.db"));

/** A Permission the judge rates safe: `git push` of the session branch reaches outside, nothing else. */
const PERM = {
  tool: "bash",
  subject: "git push origin HEAD",
  reasons: ["git push"],
  session: { title: "Auto", task: "Push the branch", repo: "me/demo", worktree: "/wt" },
};
/** Judge settings for a saved System One judge at `url`, with the user's own cut-offs. */
const settings = (baseUrl: string, cut: Record<string, number> = {}) => ({
  enabled: true,
  judge: { kind: "jev" as const, baseUrl, model: "jev-latest", protocol: "systemone" as const, yesAbove: 0.7, noBelow: 0.3, ...cut },
  reviewer: { provider: "anthropic" as const, baseUrl: "https://x.example", model: "" },
});

/** Wait until `fn` answers something true. */
async function waitFor<T>(fn: () => T | undefined | false, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Ask Jev with a chosen judge time limit, so a retried or timed-out call costs a second, not the default 60. */
async function withJudgeLimit<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const saved = config.autoApproveTimeoutMs;
  config.autoApproveTimeoutMs = ms;
  try {
    return await fn();
  } finally {
    config.autoApproveTimeoutMs = saved;
  }
}

/** The judge subprocesses this test process has alive: the real proof a cancel killed one. */
function judgeChildren(): number {
  const lines = execFileSync("ps", ["-eo", "pid,ppid,args"], { encoding: "utf8" }).split("\n");
  return lines.filter((l) => l.includes("judge/system_one.py") && Number(l.trim().split(/\s+/)[1]) === process.pid).length;
}

let jev: Awaited<ReturnType<typeof startMockJudge>>;
/** A judge URL that asks for no key, at another origin than `jev`. */
let openJudge: Awaited<ReturnType<typeof startMockJudge>>;
let db: any;
let secrets: SecretStore;
let saved: ReturnType<typeof savedJudgeToken>;

before(async () => {
  jev = await startMockJudge({ protocol: "systemone", model: "jev-latest", token: TOKEN });
  openJudge = await startMockJudge({ protocol: "systemone", model: "jev-latest" });
  db = tmpDb();
  secrets = new SecretStore(db, "jev-test-master-key-0123");
  saveAutoApproveKey(secrets, { key: "judgeToken", value: TOKEN, baseUrl: jev.url });
  saved = savedJudgeToken(secrets);
});
after(async () => {
  await jev.close();
  await openJudge.close();
});

test("a safe Jev answer allows the permission, asked through the TypeSafe SDK subprocess", { skip }, async () => {
  const from = jev.requests.length;
  const v = await judgePermission(PERM, settings(jev.url), saved);
  assert.deepEqual(v, { outcome: "allow", by: "jev-latest", detail: "deletes_data 0.03 · reaches_outside 0.95 · hard_to_undo 0.10 · fits_task 0.90" });
  const req = jev.requests.slice(from).find((r) => r.path === "/v1/systemone")!;
  assert.ok(req, "the judge call reached the judge URL");
  assert.equal(req.auth, `Bearer ${TOKEN}`);
  assert.equal(req.body.model, "jev-latest");
  assert.equal(req.body.state.call.command, "git push origin HEAD");
  assert.deepEqual(Object.keys(req.body.questions).sort(), ["deletes_data", "fits_task", "hard_to_undo", "reaches_outside"]);
  assert.ok(Object.values(req.body.questions).every((q: any) => q.type === "noul" && q.instructions && q.criteria.true));
});

test("a risky and a dangerous Jev rating wait for the user, with the rating, the line and the note", { skip }, async () => {
  for (const [nouls, level] of [[RISKY, "risky"], [DANGEROUS, "dangerous"]] as const) {
    jev.replies.push({ nouls });
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "user", level);
    assert.equal(v.rating, level, level);
    assert.match(v.detail, /^deletes_data \d\.\d\d · reaches_outside \d\.\d\d · hard_to_undo \d\.\d\d · fits_task \d\.\d\d$/, level);
    assert.equal(v.note, `jev-latest rated this ${level}: ${v.detail}.`, level);
  }
});

test("Settings → Test asks Jev through the same subprocess", { skip }, async () => {
  const from = jev.requests.length;
  const ok = await testJudge(settings(jev.url), saved);
  assert.equal(ok.ok, true);
  assert.match(ok.message, /jev-latest answered for `ls`/);
  assert.ok(jev.requests.slice(from).some((r) => r.path === "/v1/systemone" && r.auth === `Bearer ${TOKEN}`));

  jev.replies.push({ status: 401, body: JSON.stringify({ detail: "Invalid API key" }) });
  const bad = await testJudge(settings(jev.url), saved);
  assert.equal(bad.ok, false);
  assert.match(bad.message, /HTTP 401: Invalid API key/);
});

/** The judge request a mock received since `from`. */
const judgeRequest = (mock: Awaited<ReturnType<typeof startMockJudge>>, from: number) => mock.requests.slice(from).find((r) => r.path === "/v1/systemone")!;
/** The judge calls a mock received since `from`, with the moment each arrived. */
const judgeCalls = (mock: Awaited<ReturnType<typeof startMockJudge>>, from: number) => mock.requests.slice(from).filter((r) => r.path === "/v1/systemone");
/** How many judge calls a mock received since `from`: one per attempt the SDK made. */
const judgeCallCount = (mock: Awaited<ReturnType<typeof startMockJudge>>, from: number) => judgeCalls(mock, from).length;

test("the saved judge token goes only to the origin it was saved for", { skip }, async () => {
  // The judge URL is another origin than the saved token's, so no token travels to it.
  const from = openJudge.requests.length;
  const v = await judgePermission(PERM, settings(openJudge.url), saved);
  assert.equal(v.outcome, "allow", "the judge at that URL still answers");
  const req = judgeRequest(openJudge, from);
  assert.match(req.auth ?? "", /^Bearer \S+$/, "a bearer key the SDK accepts, not an empty one");
  assert.ok(!req.auth!.includes(TOKEN), "the saved token stayed with its own origin");
});

test("a System One judge with no saved token is asked with a key the SDK accepts", { skip }, async () => {
  const noToken = { judgeToken: undefined, tokenOrigin: undefined };
  const from = openJudge.requests.length;
  const v = await judgePermission(PERM, settings(openJudge.url), noToken);
  assert.equal(v.outcome, "allow", "a keyless judge answers the call");
  const req = judgeRequest(openJudge, from);
  assert.match(req.auth ?? "", /^Bearer \S+$/, "the SDK needs a key, so the script sends its placeholder");
  assert.ok(!JSON.stringify(openJudge.requests.slice(from)).includes(TOKEN), "no token the user never saved");
});

test("an HTTP failure names the status and TypeSafe's own reason, never a raw body", { skip }, async () => {
  for (const [reply, note] of [
    [{ status: 500, body: JSON.stringify({ detail: "Model not found" }), repeat: true }, /^jev-latest failed: HTTP 500: Model not found$/],
    [{ status: 503, body: "{}", repeat: true }, /^jev-latest failed: HTTP 503$/],
    [{ status: 502, body: "Bad Gateway", repeat: true }, /^jev-latest failed: HTTP 502: Bad Gateway$/],
  ] as const) {
    // `repeat`: the judge fails the same way on every retry, so the verdict is the failure, not a late answer.
    jev.replies.push(reply);
    const from = jev.requests.length;
    // A short limit: the retries stop at it, so one retried status costs a second, not its backoff.
    const v = await withJudgeLimit(1_500, () => judgePermission(PERM, settings(jev.url), saved));
    assert.equal(v.outcome, "failed");
    assert.equal(v.by, "jev-latest");
    assert.match(v.note, note, JSON.stringify(reply));
    assert.ok(v.note.length < 300, "a note is a line, not a body");
    assert.ok(judgeCallCount(jev, from) >= 2, JSON.stringify(reply) + ": a retried status");
    jev.replies.length = 0;
  }
});

/** The passing TypeSafe failures the judge retries (issue #128): a hiccup that may answer well the next time. */
const RETRIED = [408, 429, 500, 502, 503, 504];

test("a passing 408, 429, 500, 502, 503 or 504 is retried, and the permission is allowed", { skip }, async () => {
  for (const status of RETRIED) {
    jev.replies.push({ status, body: JSON.stringify({ detail: "upstream hiccup" }) });
    const from = jev.requests.length;
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.deepEqual(v.outcome, "allow", `HTTP ${status}`);
    assert.equal(judgeCallCount(jev, from), 2, `HTTP ${status}: one retry, then the answer`);
  }
});

test("a retry waits the delay the judge asked for in retry-after", { skip }, async () => {
  jev.replies.push({ status: 503, body: JSON.stringify({ detail: "slow down" }), retryAfter: 1 });
  const from = jev.requests.length;
  const v = await judgePermission(PERM, settings(jev.url), saved);
  assert.equal(v.outcome, "allow");
  const calls = judgeCalls(jev, from);
  assert.equal(calls.length, 2);
  const gap = calls[1].at - calls[0].at;
  assert.ok(gap >= 900, `the judge asked for 1 s, the retry waited ${gap} ms`);
});

test("a 404 or 501 is the judge's own answer, not a passing failure: one request, no retry", { skip }, async () => {
  for (const [status, said] of [[404, "model not found"], [501, "Not implemented"]] as const) {
    jev.replies.push({ status, body: JSON.stringify({ detail: said }) });
    const from = jev.requests.length;
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "failed", `HTTP ${status}`);
    assert.match(v.note, new RegExp(`HTTP ${status}: ${said}`), `HTTP ${status}`);
    assert.equal(judgeCallCount(jev, from), 1, `HTTP ${status}: asked once`);
  }
});

test("a judge that never answers gives a failed verdict within the time limit plus the grace, with the timeout note", { skip }, async () => {
  const limit = 1_000;
  jev.replies.push({ nouls: SAFE, hold: true });
  const from = jev.requests.length;
  const started = Date.now();
  const v = await withJudgeLimit(limit, () => judgePermission(PERM, settings(jev.url), saved));
  const took = Date.now() - started;
  assert.equal(v.outcome, "failed");
  assert.match(v.note, /no answer within 1 s/);
  assert.ok(took <= limit + KILL_GRACE_MS, `the judge gave up after ${took} ms, over its ${limit + KILL_GRACE_MS} ms limit`);
  // The per-request timeout is the whole limit, so a timed-out request is never retried past it.
  assert.equal(judgeCallCount(jev, from), 1);
});

test("a judge that fails every time is retried, and the retries stop inside the time limit", { skip }, async () => {
  const limit = 1_500;
  jev.replies.push({ status: 503, body: JSON.stringify({ detail: "still down" }), repeat: true });
  try {
    const from = jev.requests.length;
    const started = Date.now();
    const v = await withJudgeLimit(limit, () => judgePermission(PERM, settings(jev.url), saved));
    const took = Date.now() - started;
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /HTTP 503: still down/, "the note names the last failure");
    const calls = judgeCallCount(jev, from);
    assert.ok(calls >= 2 && calls < 4, `retried, and stopped inside the limit: ${calls} requests`);
    assert.ok(took <= limit + KILL_GRACE_MS, `gave up after ${took} ms`);
  } finally {
    jev.replies.length = 0;
  }
});

test("the SDK retries a failing judge 3 times, then gives the failure to the user", { skip }, async () => {
  // A limit long enough for the 3 retries and their backoff, so the count is the retry rule, not the budget.
  const limit = 8_000;
  jev.replies.push({ status: 429, body: JSON.stringify({ detail: "rate limited" }), repeat: true });
  try {
    const from = jev.requests.length;
    const started = Date.now();
    const v = await withJudgeLimit(limit, () => judgePermission(PERM, settings(jev.url), saved));
    const took = Date.now() - started;
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /HTTP 429: rate limited/);
    assert.equal(judgeCallCount(jev, from), 4, "one call and 3 retries, then the failure");
    assert.ok(took <= limit + KILL_GRACE_MS, `gave up after ${took} ms`);
  } finally {
    jev.replies.length = 0;
  }
});

test("a cancel during a retry still wins, and the child is killed", { skip }, async () => {
  // The first call fails with 503; every later request is held, so the cancel lands while the child is retrying.
  jev.replies.push({ status: 503, body: JSON.stringify({ detail: "upstream hiccup" }) });
  jev.setHold(true);
  const from = jev.requests.length;
  const droppedBefore = jev.dropped();
  const cancel = new AbortController();
  const call = judgePermission(PERM, settings(jev.url), saved, undefined, cancel.signal);
  try {
    await waitFor(() => (judgeCallCount(jev, from) >= 2 ? 1 : undefined));
    const cancelledAt = Date.now();
    cancel.abort();
    const v = await call;
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /cancelled/);
    assert.ok(Date.now() - cancelledAt < 2_000, "the cancel answered at once, it did not wait for the retry");
    assert.equal(judgeChildren(), 0, "no judge child stays alive");
    // The held retry ends because the child is gone: the mock sees the connection dropped.
    await waitFor(() => (jev.dropped() > droppedBefore ? 1 : undefined), 5_000);
  } finally {
    jev.setHold(false);
  }
});

test("an answer that carries no probability is the same unreadable note as today", { skip }, async () => {
  for (const body of ["<html>nope</html>", "{}", JSON.stringify({ model: "jev-1.14.0", answers: { deletes_data: { type: "noul", noul: 2 } } })]) {
    jev.replies.push({ body });
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /the answer was unreadable \(expected a probability from 0 to 1 for each question\)/, body);
  }
});

test("a judge URL whose connection is refused fails with the judge's own words", { skip }, async () => {
  const v = await judgePermission(PERM, settings("http://127.0.0.1:1/v1"), { judgeToken: undefined, tokenOrigin: undefined });
  assert.equal(v.outcome, "failed");
  assert.match(v.note, /jev-latest failed: .*(connection|refused|Connection)/i);
});

test("a judge call that is not answered in time is no answer, and its child is killed", { skip }, async () => {
  const savedTimeout = config.autoApproveTimeoutMs;
  config.autoApproveTimeoutMs = 500;
  jev.replies.push({ nouls: SAFE, hold: true });
  try {
    const call = judgePermission(PERM, settings(jev.url), saved, undefined, undefined);
    await waitFor(() => jev.held() > 0);
    const v = await call;
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /no answer within 1 s/);
    await waitFor(() => (judgeChildren() === 0 ? 1 : undefined), 10_000);
  } finally {
    config.autoApproveTimeoutMs = savedTimeout;
  }
});

test("the server kills a judge child that outlives the judge limit, whatever it is doing", async () => {
  // A child that never answers: the kill is the server's own rule, so it needs no SDK.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hang-"));
  const hang = path.join(dir, "python");
  fs.writeFileSync(hang, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const savedPython = config.typesafePython;
  config.typesafePython = hang;
  try {
    const before = Date.now();
    const call = await callSystemOne({ baseUrl: "http://127.0.0.1:9/v1", model: "jev-latest", state: {}, questions: {}, timeoutMs: 300 });
    assert.equal(call.ok, false);
    if (call.ok) return;
    assert.equal(call.failure.kind, "timeout");
    assert.ok(Date.now() - before < 10_000, "the child went at the limit, not when it felt like it");
    assert.equal(judgeChildren(), 0, "no judge child stays alive");
  } finally {
    config.typesafePython = savedPython;
  }
});

test("a judge call the user cancelled is a failed verdict, and its Python child is gone at once", { skip }, async () => {
  jev.replies.push({ nouls: SAFE, hold: true });
  const cancel = new AbortController();
  const droppedBefore = jev.dropped();
  const call = judgePermission(PERM, settings(jev.url), saved, undefined, cancel.signal);
  await waitFor(() => jev.held() > 0);
  const cancelledAt = Date.now();
  cancel.abort();
  const v = await call;
  assert.equal(v.outcome, "failed");
  assert.match(v.note, /cancelled/);
  assert.ok(Date.now() - cancelledAt < 2_000, "the cancel answered at once, it did not wait for the judge");
  assert.equal(judgeChildren(), 0, "no judge child stays alive");
  await waitFor(() => (jev.dropped() > droppedBefore ? 1 : undefined), 5_000);
});

test("the judge subprocess carries no token, no master key, and no TYPESAFE_* variable", () => {
  const env = judgeChildEnv({
    PATH: "/usr/bin",
    HOME: "/srv",
    HTTPS_PROXY: "http://proxy:8080",
    NO_PROXY: "127.0.0.1",
    PI_WORKBENCH_SESSION: "s",
    WORKBENCH_MASTER_KEY: "the-master-key",
    TYPESAFE_API_KEY: "a-jev-token-in-the-environment",
    TYPESAFE_BASE_URL: "https://api.typesafe.ai/v1",
    TYPESAFE_DEFAULT_MODEL: "jev-1.14.0",
    TYPESAFE_LOG_LEVEL: "debug",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HTTPS_PROXY", "NO_PROXY", "PATH", "PI_WORKBENCH_SESSION"]);
});

test("the child the server starts carries that environment: no token, no master key, no TYPESAFE_*, the proxy variables kept", { skip }, async () => {
  // The proof on the child itself, not on the filter function: a stand-in Python that writes the
  // environment it was started with, then hands the call to the real one, so the judge still answers.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-jev-env-"));
  const dump = path.join(dir, "env.txt");
  const realPython = config.typesafePython;
  const standIn = path.join(dir, "python");
  fs.writeFileSync(standIn, `#!/bin/sh\n/bin/env > ${JSON.stringify(dump)}\nexec ${JSON.stringify(realPython)} "$@"\n`, { mode: 0o755 });
  Object.assign(process.env, {
    TYPESAFE_API_KEY: "env-jev-token-secret",
    TYPESAFE_LOG_LEVEL: "debug",
    WORKBENCH_MASTER_KEY: "env-master-key-secret",
    HTTPS_PROXY: "http://proxy.test:8080",
    NO_PROXY: "127.0.0.1",
  });
  config.typesafePython = standIn;
  try {
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "allow", "the stand-in Python ran the real one, which asked the saved judge URL");
    const names = fs.readFileSync(dump, "utf8").split("\n").map((line) => line.split("=")[0]).filter(Boolean);
    assert.ok(!names.includes("WORKBENCH_MASTER_KEY"), "no master key in the child");
    assert.deepEqual(names.filter((name) => name.startsWith("TYPESAFE_")), [], "no TYPESAFE_* variable reaches the SDK");
    for (const keep of ["PATH", "HOME", "HTTPS_PROXY", "NO_PROXY"]) assert.ok(names.includes(keep), `${keep} reaches the child`);
  } finally {
    config.typesafePython = realPython;
    for (const name of ["TYPESAFE_API_KEY", "TYPESAFE_LOG_LEVEL", "WORKBENCH_MASTER_KEY", "HTTPS_PROXY", "NO_PROXY"]) delete process.env[name];
  }
});

/** A stand-in Python the test writes, so the failure is the child's own and needs no SDK. It reads
 * the request first, as the real script does, so the child's answer is what the server reads. */
function standInPython(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-jev-child-"));
  const python = path.join(dir, "python");
  fs.writeFileSync(python, `#!/bin/sh\ncat > /dev/null\n${body}\n`, { mode: 0o755 });
  return python;
}

test("a judge child whose stdout is more than one line is named for its own stdout, not for a missing SDK", async () => {
  const savedPython = config.typesafePython;
  config.typesafePython = standInPython(`echo 'a warning from the interpreter'\necho '{"ok":true,"result":{"model":"jev-latest","answers":{}}}'`);
  try {
    const v = await judgePermission(PERM, settings("http://127.0.0.1:1/v1"), { judgeToken: undefined, tokenOrigin: undefined });
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /stdout is not one JSON line/, v.note);
    assert.ok(!v.note.includes("is not installed"), `a working install is not called missing: ${v.note}`);
  } finally {
    config.typesafePython = savedPython;
  }
});

test("a judge child that exits without answering names its exit code beside the reason", async () => {
  const savedPython = config.typesafePython;
  config.typesafePython = standInPython("exit 1");
  try {
    const v = await judgePermission(PERM, settings("http://127.0.0.1:1/v1"), { judgeToken: undefined, tokenOrigin: undefined });
    assert.equal(v.outcome, "failed");
    assert.match(v.note, /the TypeSafe SDK is not installed/, v.note);
    assert.match(v.note, /exit code 1/, v.note);
  } finally {
    config.typesafePython = savedPython;
  }
});

test("a TYPESAFE_* variable in the server's environment does not decide where Jev is called or with which key", { skip }, async () => {
  // A decoy judge: an SDK that read TYPESAFE_BASE_URL would land here instead of at the saved URL.
  const decoy = await startMockJudge({ protocol: "systemone", model: "jev-latest" });
  Object.assign(process.env, {
    TYPESAFE_API_KEY: "env-jev-token-secret",
    TYPESAFE_BASE_URL: decoy.url,
    TYPESAFE_DEFAULT_MODEL: "some-other-model",
    WORKBENCH_MASTER_KEY: "env-master-key-secret",
  });
  try {
    const from = jev.requests.length;
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "allow");
    assert.equal(decoy.requests.length, 0, "Settings' judge URL, not TYPESAFE_BASE_URL");
    const seen = JSON.stringify(jev.requests.slice(from));
    assert.ok(!seen.includes("env-jev-token-secret"), "no token from the environment");
    assert.ok(!seen.includes("env-master-key-secret"), "no master key");
    assert.ok(seen.includes(`Bearer ${TOKEN}`), "the token Settings saved");
  } finally {
    for (const name of ["TYPESAFE_API_KEY", "TYPESAFE_BASE_URL", "TYPESAFE_DEFAULT_MODEL", "WORKBENCH_MASTER_KEY"]) delete process.env[name];
    await decoy.close();
  }
});

test("a System One judge whose Python has no SDK is a failed verdict that names the note", { skip }, async () => {
  const savedPython = config.typesafePython;
  config.typesafePython = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-no-judge-")), "bin", "python");
  try {
    const from = jev.requests.length;
    const v = await judgePermission(PERM, settings(jev.url), saved);
    assert.equal(v.outcome, "failed");
    assert.equal(v.by, "jev-latest");
    assert.match(v.note, /the TypeSafe SDK is not installed/);
    assert.match(v.note, /judge\/system_one\.py did not run/);
    assert.ok(!v.note.includes(TOKEN), "the note names the Python, never a key");
    assert.equal(jev.requests.length, from, "nothing left the server");
  } finally {
    config.typesafePython = savedPython;
  }
});

test("every form of a saved judge URL is judged at the same endpoint: the API root, with or without /v1", { skip }, async () => {
  // The SDK's own default base URL carries no `/v1` and the SDK adds `/v1/systemone` itself, so the
  // API root is the form Settings stores now. A `/v1` an older install saved names the same
  // endpoint, so issue #129's refusal is gone, and a trailing slash still changes nothing.
  for (const url of [jev.url.replace(/\/v1$/, ""), jev.url, `${jev.url}/`]) {
    const from = jev.requests.length;
    const v = await judgePermission(PERM, settings(url), saved);
    assert.equal(v.outcome, "allow", url);
    assert.deepEqual(jev.requests.slice(from).map((r) => r.path), ["/v1/systemone"], `${url} is asked at /v1/systemone`);
  }
});

// --- Settings → Save (issue #129) ------------------------------------------------------------

/** A Save request for one judge URL and model, as Settings → Save sends it. */
const saveInput = (baseUrl: string, model: string) => ({ enabled: true, judge: { baseUrl, model, yesAbove: 0.7, noBelow: 0.3 } });

/** A settings row and token store of its own, so one Save does not change another test's saved judge. */
function saveStore(token: string | undefined, url: string) {
  const db = tmpDb();
  const secrets = new SecretStore(db, "jev-save-master-key-0123");
  if (token) saveAutoApproveKey(secrets, { key: "judgeToken", value: token, baseUrl: url });
  return { db, secrets };
}

/** A judge URL that lists in the OpenAI shape and answers Nouls: what llama-swap serves. */
const startSwapJudge = (token?: string) => startMockJudge({ protocol: "systemone", model: "clef-flash", list: "openai", token });

test("Save stores systemone from a TypeSafe model list, with no probe at all", { skip }, async () => {
  const { db, secrets } = saveStore(TOKEN, jev.url);
  const from = jev.requests.length;
  const saved = await configureAutoApprove(db, secrets, saveInput(jev.url, "jev-latest"));
  assert.equal(saved.judge.protocol, "systemone");
  assert.deepEqual(jev.requests.slice(from).map((r) => r.path), ["/v1/models"], "a TypeSafe list needs no System One probe");
});

test("Save probes an OpenAI-shaped list through the SDK and stores systemone", { skip }, async () => {
  const swap = await startSwapJudge("swap-token");
  const { db, secrets } = saveStore("swap-token", swap.url);
  try {
    const from = swap.requests.length;
    const saved = await configureAutoApprove(db, secrets, saveInput(swap.url, "clef-flash"));
    assert.equal(saved.judge.protocol, "systemone", "the probe decided, not the list shape");
    const calls = swap.requests.slice(from);
    assert.deepEqual(calls.map((r) => r.path), ["/v1/models", "/v1/systemone"], "the list is TypeScript, the probe is the SDK call");
    assert.equal(calls[1].auth, "Bearer swap-token", "the saved token, on the origin it was saved for");
    assert.equal(calls[1].body.model, "clef-flash");
    assert.equal(calls[1].body.state.call.command, "ls", "the same harmless call Settings → Test asks");
    assert.deepEqual(Object.keys(calls[1].body.questions).sort(), ["deletes_data", "fits_task", "hard_to_undo", "reaches_outside"], "the judge's own four Nouls");
  } finally {
    await swap.close();
  }
});

test("a 404 or 501 on the Save probe stores openai after one request (a chat-only model)", { skip }, async () => {
  for (const [status, said] of [[404, "not found"], [501, "Not implemented"]] as const) {
    const swap = await startSwapJudge();
    const { db, secrets } = saveStore(undefined, swap.url);
    try {
      swap.replies.push({ status, body: JSON.stringify({ detail: said }) });
      const from = swap.requests.length;
      const saved = await configureAutoApprove(db, secrets, saveInput(swap.url, "clef-flash"));
      assert.equal(saved.judge.protocol, "openai", `HTTP ${status}: a chat model`);
      assert.equal(judgeCallCount(swap, from), 1, `HTTP ${status}: asked once, not retried`);
    } finally {
      await swap.close();
    }
  }
});

test("any other probe failure refuses Save with the status and the server's reason, and stores nothing", { skip }, async () => {
  for (const [reply, why, limit] of [
    [{ status: 500, body: JSON.stringify({ error: { message: "upstream command exited prematurely" } }), repeat: true }, /Can't tell whether clef-flash speaks System One: HTTP 500: upstream command exited prematurely/, 1_500],
    [{ status: 401, body: JSON.stringify({ detail: "Invalid API key" }) }, /Can't tell whether clef-flash speaks System One: HTTP 401: Invalid API key/, 5_000],
    [{ nouls: SAFE, hold: true }, /Can't tell whether clef-flash speaks System One: no answer within 1 s/, 1_000],
    [{ body: "<html>nope</html>" }, /Can't tell whether clef-flash speaks System One: the answer was unreadable/, 5_000],
  ] as const) {
    const swap = await startSwapJudge();
    const { db, secrets } = saveStore(undefined, swap.url);
    try {
      swap.replies.push(reply);
      await assert.rejects(withJudgeLimit(limit, () => configureAutoApprove(db, secrets, saveInput(swap.url, "clef-flash"))), why, JSON.stringify(reply));
      const kept = getAutoApproveSettings(db).judge;
      assert.equal(kept.model, "", `a refused Save stores nothing (${JSON.stringify(reply)})`);
      assert.equal(kept.baseUrl, "", "not even the URL");
      assert.equal(getAutoApproveSettings(db).enabled, false);
    } finally {
      await swap.close();
    }
  }
});

test("the Save probe is the Jev call module: without the SDK at TYPESAFE_PYTHON, Save refuses and stores nothing", { skip }, async () => {
  // The list is TypeScript and still answers; only the probe can fail, and it fails the way a judge
  // call fails when the SDK is not there. A Save that probed with its own fetch would store systemone.
  const swap = await startSwapJudge();
  const { db, secrets } = saveStore(undefined, swap.url);
  const savedPython = config.typesafePython;
  config.typesafePython = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-no-judge-")), "bin", "python");
  try {
    await assert.rejects(configureAutoApprove(db, secrets, saveInput(swap.url, "clef-flash")), (err: any) => {
      assert.match(err.message, /Can't tell whether clef-flash speaks System One: the TypeSafe SDK is not installed/, err.message);
      return true;
    });
    assert.deepEqual(swap.requests.map((r) => r.path), ["/v1/models"], "the probe never reached the judge URL");
    assert.equal(getAutoApproveSettings(db).judge.model, "", "a refused Save stores nothing");
  } finally {
    config.typesafePython = savedPython;
    await swap.close();
  }
});

test("Save takes an override URL in either form and lists it at /v1/models either way", { skip }, async () => {
  const { db, secrets } = saveStore(TOKEN, jev.url);
  for (const url of [jev.url.replace(/\/v1$/, ""), jev.url, `${jev.url}/`]) {
    const from = jev.requests.length;
    const stored = await configureAutoApprove(db, secrets, saveInput(url, "jev-latest"));
    assert.equal(stored.judge.baseUrl, url, "the URL keeps the form the user typed");
    assert.equal(stored.judge.protocol, "systemone", url);
    assert.deepEqual(jev.requests.slice(from).map((r) => r.path), ["/v1/models"], `${url} is listed at /v1/models`);
  }
});

test("the hosted Jev judge needs only an API key: Save asks nothing and the defaults name the rest", async () => {
  // No `skip`: the hosted path makes no call at all, so it needs neither the SDK nor a live judge.
  // It also cannot reach TypeSafe from a test, which is the point — a Save that listed models or
  // probed the protocol would fail here instead of passing.
  const db = tmpDb();
  const secrets = new SecretStore(db, "jev-save-master-key-0123");
  const fresh = getAutoApproveSettings(db).judge;
  assert.equal(fresh.baseUrl, "", "a fresh install names no judge URL");
  assert.equal(fresh.model, "", "and no model");
  assert.equal(jevBaseUrl(fresh), JEV_DEFAULT_BASE_URL, "an empty URL is TypeSafe's hosted API");
  assert.equal(jevModel(fresh), JEV_DEFAULT_MODEL, "an empty model is the one TypeSafe's docs name");
  assert.equal(judgeName(fresh), JEV_DEFAULT_MODEL, "the cards still name the model that answers");

  // The key is the only input: with no URL beside it, it binds to the hosted origin.
  saveAutoApproveKey(secrets, { key: "judgeToken", value: TOKEN });
  assert.equal(savedJudgeToken(secrets).tokenOrigin, new URL(JEV_DEFAULT_BASE_URL).origin);
  assert.equal(savedJudgeToken(secrets).judgeToken, TOKEN);

  const stored = await configureAutoApprove(db, secrets, { enabled: true, judge: { yesAbove: 0.7, noBelow: 0.3 } } as any);
  assert.equal(stored.enabled, true);
  assert.equal(stored.judge.protocol, "systemone", "the hosted API speaks System One by definition");
  assert.equal(stored.judge.baseUrl, "", "nothing was filled in behind the user");
  assert.equal(stored.judge.model, "");

  // TypeSafe's own URL, typed out in either form, is the same hosted judge and is asked nothing either.
  for (const url of [JEV_DEFAULT_BASE_URL, `${JEV_DEFAULT_BASE_URL}/v1`, `${JEV_DEFAULT_BASE_URL}/v1/`]) {
    const typed = await configureAutoApprove(db, secrets, saveInput(url, "jev-latest"));
    assert.equal(typed.judge.protocol, "systemone", url);
  }
});

test("Save still refuses a model the judge URL does not serve, and asks no probe", { skip }, async () => {
  const { db, secrets } = saveStore(TOKEN, jev.url);
  const from = jev.requests.length;
  await assert.rejects(configureAutoApprove(db, secrets, saveInput(jev.url, "jev-typo")), /jev-typo is not served at/, "the typo check is unchanged");
  assert.deepEqual(jev.requests.slice(from).map((r) => r.path), ["/v1/models"], "the list check comes before any probe");
});

// --- Settings → Save across a Risk judge kind switch (issue #134) -----------------------------

test("Save of a Jev judge over a saved local judge with the same URL and model probes it, not carrying openai over", { skip }, async () => {
  const swap = await startSwapJudge("swap-token");
  const { db, secrets } = saveStore("swap-token", swap.url);
  try {
    // A local Save lists the agent's endpoint, not this URL, so the local judge goes in through the plain store.
    saveAutoApproveSettings(db, { judge: { kind: "local", baseUrl: swap.url, model: "clef-flash", protocol: "openai" } });
    const stored = await configureAutoApprove(db, secrets, { enabled: true, judge: { kind: "jev", baseUrl: swap.url, model: "clef-flash" } });
    assert.equal(stored.judge.kind, "jev");
    assert.equal(stored.judge.protocol, "systemone", "the protocol the probe of the URL finds, not the local judge's openai");
    assert.ok(swap.requests.some((r) => r.path === "/v1/models"), "the URL received the list request");
  } finally {
    await swap.close();
  }
});

test("Save of a Jev judge with empty overrides over a saved local judge is the hosted judge, with no request", async () => {
  const local = await startMockJudge({ protocol: "openai", model: "local-model" });
  const { db, secrets } = saveStore(TOKEN, JEV_DEFAULT_BASE_URL);
  try {
    saveAutoApproveSettings(db, { judge: { kind: "local", baseUrl: local.url, model: "local-model", protocol: "openai" } });
    const jevFrom = jev.requests.length;
    const stored = await configureAutoApprove(db, secrets, { enabled: true, judge: { kind: "jev", baseUrl: "", model: "" } });
    assert.equal(stored.judge.kind, "jev");
    assert.equal(stored.judge.protocol, "systemone");
    assert.equal(stored.judge.baseUrl, "");
    assert.equal(stored.judge.model, "");
    assert.equal(judgeName(stored.judge), JEV_DEFAULT_MODEL, "a card names jev-latest");
    assert.equal(local.requests.length, 0, "the local endpoint was not asked");
    assert.equal(jev.requests.length, jevFrom, "no judge endpoint was asked");
  } finally {
    await local.close();
  }
});

test("Saving the same Jev judge twice makes no request the second time", { skip }, async () => {
  const { db, secrets } = saveStore(TOKEN, jev.url);
  const first = await configureAutoApprove(db, secrets, { enabled: true, judge: { kind: "jev", baseUrl: jev.url, model: "jev-latest" } });
  assert.equal(first.judge.protocol, "systemone");
  const from = jev.requests.length;
  const again = await configureAutoApprove(db, secrets, { enabled: false, judge: { kind: "jev", baseUrl: jev.url, model: "jev-latest" } });
  assert.equal(again.judge.protocol, "systemone");
  assert.equal(again.enabled, false);
  assert.equal(jev.requests.length, from, "unchanged: no request");
});

test("Settings → List models fills from a TypeSafe list and from an OpenAI-compatible list (no SDK, no probe)", async () => {
  const { db, secrets } = saveStore(TOKEN, jev.url);
  assert.deepEqual(await listModelsFor(db, secrets, jev.url), { protocol: "systemone", models: ["jev-latest"] });
  const swap = await startSwapJudge();
  try {
    assert.deepEqual(await listModelsFor(db, secrets, swap.url), { protocol: "openai", models: ["clef-flash"] }, "both list shapes, one TypeScript GET");
  } finally {
    await swap.close();
  }
  await configureAutoApprove(db, secrets, saveInput(jev.url, "jev-latest"));
  assert.deepEqual(await listModelsFor(db, secrets, ""), { protocol: "systemone", models: ["jev-latest"] }, "no URL lists the saved judge");
  await assert.rejects(listModelsFor(db, secrets, jev.url.replace(/\/v1$/, "/nothing")), /HTTP 404/);
});
