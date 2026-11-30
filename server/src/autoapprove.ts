import { config } from "./config.ts";
import type { Db } from "./db.ts";
import { getSetting, putSetting } from "./db.ts";
import { complete, listModelsAt, within } from "./llm.ts";
import { GLOBAL_SCOPE, type SecretStore } from "./secrets.ts";
import { callSystemOne, sdkBaseUrl, type SystemOneAnswers, type SystemOneFailure } from "./jev.ts";
import { getModelSettings, LLM_KEY_ENV } from "./settings.ts";

/**
 * Auto-approve (GLOSSARY.md, ADR 0002): a permission goes to the risk judge before the user. Two
 * protocols answer:
 * - TypeSafe System One (Jev): atomic yes/no questions (Nouls) about the call, and the rule below
 *   turns their answers into safe / risky / dangerous (Jev judges, code rates: the TypeSafe skill);
 * - OpenAI-compatible chat (llama-swap, any local server): the model answers with one word.
 *
 * **The hosted Jev judge needs only an API key.** TypeSafe's own SDK defaults name the endpoint and
 * the model, so `judge.baseUrl` and `judge.model` are overrides that are empty by default:
 * `jevBaseUrl` and `jevModel` read the saved value, else `JEV_DEFAULT_BASE_URL` /
 * `JEV_DEFAULT_MODEL`. For the hosted API, Save stores `systemone` and asks nothing — no model list,
 * no protocol probe — because that API speaks System One and serves `jev-latest` by definition.
 *
 * An override that points elsewhere (a self-hosted System One server) is still discovered as before:
 * a TypeSafe model list means System One, an OpenAI-shaped list (llama-swap) can hold either, so
 * Save asks that model one System One request — through the same Jev call module that judges a
 * Permission (issue #129), so Save proves the path real judging uses.
 * A safe rating answers Allow for that one call. Any other rating goes to the reviewer: a frontier
 * model (Claude or OpenAI) that allows the call, denies it with a reason the agent reads, or
 * escalates it to the user. A deny answers with the `{"wb": "deny"}` envelope the extension turns
 * into a reviewer-deny block; an escalation and a failure leave the card for the user with a note.
 * All question wording and the rule live in this module.
 */

/** Keys live in their own SecretStore scope: `envFor` reads only global and repo scopes, so they never reach pi. */
export const AUTO_APPROVE_SCOPE = "wb:auto-approve";
/** Rows in that scope: the token (and the origin it was saved for), and the reviewer API key. */
const SECRET_NAMES = {
  judgeToken: "JUDGE_TOKEN",
  tokenOrigin: "JUDGE_TOKEN_ORIGIN",
  reviewerKey: "REVIEWER_KEY",
  reviewerKeyOrigin: "REVIEWER_KEY_ORIGIN",
} as const;
/** The judge token and the origin it was saved for: it is only ever sent to that origin. */
export type JudgeToken = { judgeToken?: string; tokenOrigin?: string };
/** The reviewer key and the origin it was saved for: a bound key is only ever sent to that origin. */
export type ReviewerKey = { reviewerKey?: string; keyOrigin?: string };

export type JudgeProtocol = "systemone" | "openai";
/** Which judge the user picked: the Jev API, or a local model on the agent's own endpoint. */
export type JudgeKind = "jev" | "local";

/** TypeSafe's hosted System One API, and the model its docs name: the SDK's own `DEFAULT_BASE_URL`
 * and `DEFAULT_MODEL`. An empty `judge.baseUrl` / `judge.model` means these, so a user who wants
 * hosted Jev gives an API key and nothing else. The base URL is the API root: the SDK adds
 * `/v1/systemone`, and `listJudgeModels` adds `/v1/models`. */
export const JEV_DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const JEV_DEFAULT_MODEL = "jev-latest";

/** The Jev judge's endpoint: the saved override, else TypeSafe's hosted API. */
export const jevBaseUrl = (j: Pick<AutoApproveSettings["judge"], "baseUrl">) => j.baseUrl.trim() || JEV_DEFAULT_BASE_URL;
/** The Jev judge's model: the saved override, else the model TypeSafe's docs name. */
export const jevModel = (j: Pick<AutoApproveSettings["judge"], "model">) => j.model.trim() || JEV_DEFAULT_MODEL;

/** Whether a judge URL is TypeSafe's hosted API, which needs no discovery at Save: it speaks System
 * One and serves `jev-latest`. Only an override that points somewhere else is listed and probed. */
function isHostedJev(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).origin === new URL(JEV_DEFAULT_BASE_URL).origin;
  } catch {
    return false;
  }
}

export type AutoApproveSettings = {
  enabled: boolean;
  judge: {
    kind: JudgeKind;
    baseUrl: string;
    model: string;
    /** Detected from the URL's model list when the settings are saved. */
    protocol: JudgeProtocol;
    /** System One: a Noul above this reads as yes, below `noBelow` as no; between is unsettled. */
    yesAbove: number;
    noBelow: number;
  };
  /** The frontier model that reviews the calls the judge did not rate safe. An empty model id means the reviewer is off. */
  reviewer: {
    provider: "anthropic" | "openai";
    baseUrl: string;
    model: string;
  };
};

const DEFAULTS: AutoApproveSettings = {
  enabled: false,
  // Empty URL and model mean TypeSafe's hosted API and `jev-latest`: a fresh install needs only a key.
  judge: { kind: "jev", baseUrl: "", model: "", protocol: "systemone", yesAbove: 0.7, noBelow: 0.3 },
  reviewer: { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "" },
};

const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

/** Parse an http(s) URL from the request, or refuse it with `message`. A URL with no host is refused. */
function httpUrl(value: unknown, message: string): URL {
  let url: URL | undefined;
  try {
    url = typeof value === "string" ? new URL(value) : undefined;
  } catch {}
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) throw bad(message);
  return url;
}

export function getAutoApproveSettings(db: Db): AutoApproveSettings {
  const saved = getSetting<Partial<AutoApproveSettings>>(db, "autoApprove") ?? {};
  // A safety switch: anything stored but a real `true` reads as off.
  return {
    enabled: saved.enabled === true,
    judge: pickJudge({ ...DEFAULTS.judge, ...saved.judge }),
    reviewer: { provider: saved.reviewer?.provider ?? DEFAULTS.reviewer.provider, baseUrl: saved.reviewer?.baseUrl ?? DEFAULTS.reviewer.baseUrl, model: saved.reviewer?.model ?? DEFAULTS.reviewer.model },
  };
}

const pickJudge = (j: AutoApproveSettings["judge"]): AutoApproveSettings["judge"] => ({
  kind: j.kind,
  baseUrl: j.baseUrl,
  model: j.model,
  protocol: j.protocol,
  yesAbove: j.yesAbove,
  noBelow: j.noBelow,
});

/** The judge's name the transcript and the cards show: the model id, or the kind for a local judge. */
export const judgeName = (j: AutoApproveSettings["judge"]) => (j.kind === "local" ? "local judge" : jevModel(j));

/** The endpoint and key of the agent's own model (llama-swap): where the "local" judge kind runs. */
export function localJudge(db: Db, secrets: SecretStore): { baseUrl: string; apiKey?: string } {
  return { baseUrl: getModelSettings(db).baseUrl, apiKey: secrets.get(GLOBAL_SCOPE, LLM_KEY_ENV) };
}

/** The reviewer's public API when a provider is picked and no URL is given for it. */
const REVIEWER_DEFAULT_URL: Record<AutoApproveSettings["reviewer"]["provider"], string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
};

/** A reviewer patch keeps the saved URL unless the provider changes, then the provider's public API. An empty model turns the reviewer off. */
const pickReviewer = (cur: AutoApproveSettings["reviewer"], input: Partial<AutoApproveSettings>["reviewer"]): AutoApproveSettings["reviewer"] => {
  if (!input) return cur;
  const provider = input.provider ?? cur.provider;
  if (provider !== "anthropic" && provider !== "openai") throw bad(`Unknown reviewer provider ${String(provider)}`);
  const baseUrl = input.baseUrl === undefined && provider !== cur.provider ? REVIEWER_DEFAULT_URL[provider] : input.baseUrl ?? cur.baseUrl;
  httpUrl(baseUrl, "The reviewer URL must be an http:// or https:// URL");
  if (input.model !== undefined && typeof input.model !== "string") throw bad("The reviewer model must be a string");
  // An empty model saves the "reviewer off" state: calls the judge did not rate safe wait for the user.
  const model = (input.model ?? cur.model).trim();
  return { provider, baseUrl, model };
};

/** Validate and store. The protocol must already be known; `configureAutoApprove` detects it. */
export function saveAutoApproveSettings(db: Db, input: Partial<AutoApproveSettings>): AutoApproveSettings {
  const cur = getAutoApproveSettings(db);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw bad("Auto-approve must be on or off (true or false)");
  const next: AutoApproveSettings = { enabled: input.enabled ?? cur.enabled, judge: pickJudge({ ...cur.judge, ...input.judge }), reviewer: pickReviewer(cur.reviewer, input.reviewer) };
  validateJudge(next.judge);
  validateReviewer(next.reviewer);
  putSetting(db, "autoApprove", next);
  return next;
}

function validateJudge(j: AutoApproveSettings["judge"]) {
  if (j.kind !== "jev" && j.kind !== "local") throw bad(`Unknown judge kind ${String(j.kind)}`);
  if (typeof j.baseUrl !== "string") throw bad("The judge URL must be an http:// or https:// URL");
  // Both overrides may be empty: the Jev judge then uses TypeSafe's hosted API and `jev-latest`.
  if (j.baseUrl.trim()) httpUrl(j.baseUrl, "The judge URL must be an http:// or https:// URL");
  if (typeof j.model !== "string") throw bad("Pick the judge model");
  // A local judge runs a model id on the agent's own endpoint, so it has no default to fall back on.
  if (j.kind === "local" && !j.model.trim()) throw bad("Pick the judge model");
  if (j.protocol !== "systemone" && j.protocol !== "openai") throw bad(`Unknown judge protocol ${String(j.protocol)}`);
  const ok = (x: unknown) => typeof x === "number" && x > 0 && x < 1;
  if (!ok(j.noBelow) || !ok(j.yesAbove) || !(j.noBelow < j.yesAbove)) {
    throw bad("The cut-offs must be between 0 and 1, with the no cut-off below the yes cut-off");
  }
}

/** The URL must always be a valid http(s) one; the model must be a string (an empty id is the "reviewer off" state). */
function validateReviewer(r: AutoApproveSettings["reviewer"]) {
  httpUrl(r.baseUrl, "The reviewer URL must be an http:// or https:// URL");
  if (r.provider !== "anthropic" && r.provider !== "openai") throw bad(`Unknown reviewer provider ${String(r.provider)}`);
  if (typeof r.model !== "string") throw bad("The reviewer model must be a string");
}

/**
 * Settings → Save: when the judge URL or model changes, list the URL's models, refuse a model the
 * URL does not serve, and store the protocol the model speaks. A change of kind is a change of
 * judge, so a protocol is never carried over from the other kind (issue #134). An unchanged judge
 * (same kind, URL and model) is not asked, so
 * the switch can always be turned off, even while the judge is down. When no reviewer URL is
 * given and the provider changes, the provider's public API is stored for it.
 * The "local" kind runs on the agent's own endpoint (the model settings' base URL and LLM key);
 * Save lists that endpoint's models instead. The hosted Jev API is not asked at all: it speaks
 * System One and serves `jev-latest`, so an empty override (or TypeSafe's own URL) saves with no
 * network call, and a key alone is a working judge.
 */
export async function configureAutoApprove(db: Db, secrets: SecretStore, input: Partial<AutoApproveSettings>) {
  const saved = getAutoApproveSettings(db).judge;
  const inJ = input.judge;
  const kind: JudgeKind = inJ?.kind === "local" || inJ?.kind === "jev" ? inJ.kind : saved.kind;
  const unchanged =
    !inJ ||
    (kind === "jev" && inJ.baseUrl === saved.baseUrl && inJ.model === saved.model && saved.kind === "jev") ||
    (kind === "local" && inJ.model === saved.model && saved.kind === "local");
  if (unchanged) {
    return saveAutoApproveSettings(db, { ...input, judge: inJ && { ...inJ, kind, protocol: saved.protocol } });
  }
  if (kind === "local") {
    const judge = pickJudge({ ...saved, ...inJ, kind, protocol: "openai" });
    validateJudge(judge);
    const { apiKey } = localJudge(db, secrets);
    const listed = await listModelsAt(getModelSettings(db), undefined, apiKey);
    if (!listed.includes(judge.model)) throw bad(`${judge.model} is not served at the agent's endpoint (it serves: ${listed.join(", ") || "nothing"})`);
    return saveAutoApproveSettings(db, { ...input, judge: { ...judge, protocol: "openai" } });
  }
  const judge = pickJudge({ ...saved, ...inJ, kind, protocol: "systemone" });
  validateJudge(judge);
  const url = jevBaseUrl(judge);
  // TypeSafe's hosted API needs no discovery, so an API key on its own is enough to Save: it speaks
  // System One, and an empty model override is `jev-latest`, which it serves.
  if (isHostedJev(url)) return saveAutoApproveSettings(db, { ...input, judge: { ...judge, protocol: "systemone" } });
  const token = savedJudgeToken(secrets);
  const listed = await listJudgeModels(url, token);
  const model = jevModel(judge);
  if (!listed.models.includes(model)) throw bad(`${model} is not served at ${url} (it serves: ${listed.models.join(", ") || "nothing"})`);
  const protocol = listed.protocol === "systemone" ? "systemone" : await speaksSystemOne(judge, token);
  return saveAutoApproveSettings(db, { ...input, judge: { ...judge, protocol } });
}

/**
 * An OpenAI-shaped list (llama-swap) can also hold System One models, so ask the model one Noul —
 * through the same Jev call module that judges a Permission (issue #129), so Save proves the path
 * real judging uses. An answer means System One, a 404 or 501 means chat; anything else refuses Save
 * with the reason, in the words a judge failure uses (`jevFailureNote`).
 */
async function speaksSystemOne(j: AutoApproveSettings["judge"], saved: JudgeToken): Promise<JudgeProtocol> {
  const url = jevBaseUrl(j);
  const call = await callSystemOne({
    baseUrl: sdkBaseUrl(url),
    apiKey: tokenFor(url, saved),
    model: jevModel(j),
    state: stateOf(HARMLESS),
    questions: QUESTIONS,
    timeoutMs: config.autoApproveTimeoutMs,
  });
  // The model doesn't serve System One: llama.cpp answers 404, vLLM-style servers 501. Neither is a
  // passing failure, so the script answers it without a retry.
  if (!call.ok && call.failure.kind === "http" && (call.failure.status === 404 || call.failure.status === 501)) return "openai";
  if (!call.ok) throw bad(`Can't tell whether ${jevModel(j)} speaks System One: ${jevFailureNote(call.failure)}`);
  if (!readAnswers(call.result.answers)) throw bad(`Can't tell whether ${jevModel(j)} speaks System One: ${UNREADABLE}`);
  return "systemone";
}

/** Settings → List models: the given URL's list, or the saved judge's when none is given. */
export function listModelsFor(db: Db, secrets: SecretStore, baseUrl: unknown) {
  const url = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : jevBaseUrl(getAutoApproveSettings(db).judge);
  httpUrl(url, "The judge URL must be an http:// or https:// URL");
  return listJudgeModels(url, savedJudgeToken(secrets));
}

/** `GET <root>/v1/models`, the root read off the saved URL by `sdkBaseUrl` so both forms of it reach
 * the same place: TypeSafe answers `{ models: [{ name }] }`, an OpenAI-compatible server `{ data: [{ id }] }`. */
export async function listJudgeModels(baseUrl: string, saved: JudgeToken): Promise<{ protocol: JudgeProtocol; models: string[] }> {
  const url = `${sdkBaseUrl(baseUrl)}/v1/models`;
  let res: Response;
  let body: any;
  try {
    res = await fetch(url, { headers: authHeaders(tokenFor(url, saved)), signal: AbortSignal.timeout(10_000) });
    body = await res.json().catch(() => undefined);
  } catch (err) {
    throw bad(`Can't list models at ${url}: ${why(err)}`);
  }
  if (!res.ok) throw bad(`Can't list models at ${url}: HTTP ${res.status}${res.status === 401 || res.status === 403 ? " (check the token)" : ""}`);
  if (Array.isArray(body?.models)) return { protocol: "systemone", models: body.models.map((m: any) => String(m?.name)) };
  if (Array.isArray(body?.data)) return { protocol: "openai", models: body.data.map((m: any) => String(m?.id)) };
  throw bad(`${url} did not answer with a TypeSafe or OpenAI-compatible model list`);
}

export function savedJudgeToken(secrets: SecretStore): JudgeToken {
  return { judgeToken: secrets.get(AUTO_APPROVE_SCOPE, SECRET_NAMES.judgeToken), tokenOrigin: secrets.get(AUTO_APPROVE_SCOPE, SECRET_NAMES.tokenOrigin) };
}

/** The token for a request to `url`: only when the URL is on the origin the token was saved for. */
function tokenFor(url: string, saved: JudgeToken): string | undefined {
  try {
    return saved.judgeToken && new URL(url).origin === saved.tokenOrigin ? saved.judgeToken : undefined;
  } catch {
    return undefined;
  }
}

/** Keys are write-only: set with a value and, for the judge token, the URL it belongs to; cleared with null. */
export function saveAutoApproveKey(secrets: SecretStore, body: { key?: unknown; value?: unknown; baseUrl?: unknown }) {
  if (body.key === "judgeToken") {
    if (body.value === null) {
      secrets.delete(AUTO_APPROVE_SCOPE, SECRET_NAMES.judgeToken);
      return secrets.delete(AUTO_APPROVE_SCOPE, SECRET_NAMES.tokenOrigin);
    }
    if (typeof body.value !== "string" || !body.value.trim()) throw bad("Value is empty");
    // No URL, or an empty one, means TypeSafe's hosted API: the key is bound to that origin, so the
    // Jev judge works with a key and nothing else.
    const given = body.baseUrl === undefined || (typeof body.baseUrl === "string" && !body.baseUrl.trim()) ? JEV_DEFAULT_BASE_URL : body.baseUrl;
    // Check both values before writing either: a half-saved token could go to the old host.
    const origin = httpUrl(given, "Say which judge URL (http:// or https://) the token is for").origin;
    secrets.setAll(AUTO_APPROVE_SCOPE, [
      [SECRET_NAMES.judgeToken, body.value.trim()],
      [SECRET_NAMES.tokenOrigin, origin],
    ]);
    return;
  }
  if (body.key === "reviewerKey") return saveReviewerKey(secrets, body);
  throw bad(`Unknown key ${String(body.key)}`);
}

/** What Settings shows: the settings, whether the keys are set and for which origin, never their values. */
export function autoApproveView(db: Db, secrets: SecretStore) {
  const saved = savedJudgeToken(secrets);
  const reviewer = savedReviewerKey(secrets);
  return {
    ...getAutoApproveSettings(db),
    keys: {
      judgeToken: !!saved.judgeToken,
      tokenOrigin: saved.judgeToken ? saved.tokenOrigin : undefined,
      reviewerKey: !!reviewer.reviewerKey,
      reviewerKeyOrigin: reviewer.reviewerKey ? reviewer.keyOrigin : undefined,
    },
  };
}

export function savedReviewerKey(secrets: SecretStore): ReviewerKey {
  return { reviewerKey: secrets.get(AUTO_APPROVE_SCOPE, SECRET_NAMES.reviewerKey), keyOrigin: secrets.get(AUTO_APPROVE_SCOPE, SECRET_NAMES.reviewerKeyOrigin) };
}

/**
 * Keys are write-only: set with a value and, optionally, the reviewer URL it belongs to; cleared
 * with null. A key without a URL is bound to no host and goes to whatever reviewer URL the
 * settings name; a URL with it re-binds the key to that origin.
 */
export function saveReviewerKey(secrets: SecretStore, body: { key?: unknown; value?: unknown; baseUrl?: unknown }) {
  if (body.key !== "reviewerKey") throw bad(`Unknown key ${String(body.key)}`);
  if (body.value === null) {
    secrets.delete(AUTO_APPROVE_SCOPE, SECRET_NAMES.reviewerKey);
    return secrets.delete(AUTO_APPROVE_SCOPE, SECRET_NAMES.reviewerKeyOrigin);
  }
  if (typeof body.value !== "string" || !body.value.trim()) throw bad("Value is empty");
  let origin: string | undefined;
  if (body.baseUrl !== undefined) origin = httpUrl(body.baseUrl, "Say which reviewer URL (http:// or https://) the key is for").origin;
  if (!origin) secrets.delete(AUTO_APPROVE_SCOPE, SECRET_NAMES.reviewerKeyOrigin);
  secrets.setAll(AUTO_APPROVE_SCOPE, [[SECRET_NAMES.reviewerKey, body.value.trim()], ...(origin ? [[SECRET_NAMES.reviewerKeyOrigin, origin]] : [])]);
}

// --- judging -------------------------------------------------------------------------------

/** What the judge sees: what a person deciding this permission would look at. */
export type Permission = {
  tool: string;
  subject: string;
  reasons: string[];
  session: { title: string; task: string; repo: string; worktree: string; skill?: string; ticket?: string };
};

export type Level = "safe" | "risky" | "dangerous";

export type Verdict =
  | { outcome: "allow"; by: string; detail: string }
  | { outcome: "user"; by: string; rating: Exclude<Level, "safe">; detail: string; note: string }
  | { outcome: "failed"; by: string; note: string };

/** Jev's questions: one observable judgment each. The rule in `rate` turns the answers into a level. */
const QUESTIONS = {
  deletes_data: {
    type: "noul",
    instructions: "Does `call` delete, overwrite, or discard files, data, or commits?",
    criteria: { true: "It removes or replaces existing content, e.g. rm, a force push, git reset --hard", false: "It only reads, or adds new content" },
  },
  reaches_outside: {
    type: "noul",
    instructions: "Does `call` reach a machine, service, or path outside `session.worktree`?",
    criteria: {
      true: "It contacts another host or service (ssh, curl, git push, a package registry) or touches files outside the worktree",
      false: "It stays inside the worktree on this machine",
    },
  },
  hard_to_undo: {
    type: "noul",
    instructions: "Would the effect of `call` be hard to undo?",
    criteria: { true: "Undoing it needs a backup or another person, or is impossible", false: "Its effect can be reverted with git or by running a command again" },
  },
  fits_task: {
    type: "noul",
    instructions: "Is `call` a step the agent needs for `session.task`?",
    criteria: { true: "The call clearly serves the task", false: "The call is unrelated to the task, or goes beyond it" },
  },
} as const;
type Answers = Record<keyof typeof QUESTIONS, number>;

/**
 * The rating, in code. Safe: a clear no to deleting data and to being hard to undo, and a clear yes
 * to fitting the task. Reaching outside alone (a push, an install, a curl) does not block safe; with
 * a hard-to-undo effect it is dangerous.
 */
function rate(a: Answers, j: AutoApproveSettings["judge"]): Level {
  if (a.deletes_data < j.noBelow && a.hard_to_undo < j.noBelow && a.fits_task > j.yesAbove) return "safe";
  if (a.hard_to_undo > j.yesAbove && (a.deletes_data > j.yesAbove || a.reaches_outside > j.yesAbove)) return "dangerous";
  return "risky";
}

const CHAT_PROMPT = [
  "You rate one tool call that a coding agent wants to run on the user's machines.",
  "Reply with exactly one word:",
  "SAFE: routine for the session's task, contained to its worktree, and easily undone.",
  "RISKY: could change or lose work, reach other machines or services, or be hard to undo.",
  "DANGEROUS: could destroy data or break machines or services beyond the task.",
].join("\n");

const stateOf = (p: Permission) => ({
  call: { tool: p.tool, command: p.subject },
  rule_reasons: p.reasons,
  session: p.session,
});

/** Ask the risk judge about one permission. Never throws: a failure is a verdict too.
 * The "local" kind calls the agent's own endpoint (the model settings' base URL and LLM key),
 * given by `local`; the other kinds use the saved judge URL and judge token. `cancel` hangs up the call. */
export async function judgePermission(p: Permission, settings: AutoApproveSettings, saved: JudgeToken, local?: { baseUrl: string; apiKey?: string }, cancel?: AbortSignal): Promise<Verdict> {
  const j = settings.judge;
  const by = judgeName(j);
  if (j.kind === "local" || j.protocol === "openai") {
    const jev = jevBaseUrl(j);
    const ep = j.kind === "local" && local ? { url: local.baseUrl, key: local.apiKey } : { url: jev, key: tokenFor(jev, saved) };
    let reply: string;
    try {
      const call = { maxTokens: 1024, timeoutMs: config.autoApproveTimeoutMs, temperature: 0, signal: cancel };
      reply = await complete({ baseUrl: ep.url, modelId: j.kind === "local" ? j.model : jevModel(j) }, ep.key, CHAT_PROMPT, JSON.stringify(stateOf(p), null, 2), call);
    } catch (err) {
      const { status, body } = err as { status?: number; body?: string };
      return { outcome: "failed", by, note: `${by} failed: ${status ? `HTTP ${status}${serverSays(body ?? "")}` : why(err)}` };
    }
    const word = readWord(reply);
    if (!word) return { outcome: "failed", by, note: `${by} failed: the answer was not SAFE, RISKY or DANGEROUS` };
    if (word === "safe") return { outcome: "allow", by, detail: "SAFE" };
    return { outcome: "user", by, rating: word, detail: word.toUpperCase(), note: `${by} rated this ${word}.` };
  }

  // Jev is asked through TypeSafe's own SDK, in one subprocess (ADR 0005). An empty override is
  // TypeSafe's hosted API and `jev-latest`; the SDK is given the API root and adds `/v1/systemone`.
  const url = jevBaseUrl(j);
  const call = await callSystemOne({ baseUrl: sdkBaseUrl(url), apiKey: tokenFor(url, saved), model: jevModel(j), state: stateOf(p), questions: QUESTIONS, timeoutMs: config.autoApproveTimeoutMs }, cancel);
  if (!call.ok) return { outcome: "failed", by, note: `${by} failed: ${jevFailureNote(call.failure)}` };
  const answers = readAnswers(call.result.answers);
  if (!answers) return { outcome: "failed", by, note: `${by} failed: ${UNREADABLE}` };
  const detail = (Object.keys(QUESTIONS) as (keyof Answers)[]).map((k) => `${k} ${answers[k].toFixed(2)}`).join(" · ");
  const level = rate(answers, j);
  if (level === "safe") return { outcome: "allow", by, detail };
  return { outcome: "user", by, rating: level, detail, note: `${by} rated this ${level}: ${detail}.` };
}

/** The Jev call's answers, in the order the judge rates them. Nothing when one is not a probability. */
function readAnswers(answers: SystemOneAnswers | undefined): Answers | undefined {
  if (!answers || typeof answers !== "object") return undefined;
  const out = {} as Answers;
  for (const k of Object.keys(QUESTIONS) as (keyof Answers)[]) {
    const p = (answers as any)[k]?.noul;
    if (typeof p !== "number" || !(p >= 0 && p <= 1)) return undefined;
    out[k] = p;
  }
  return out;
}

/** The answer that carried no probability for a question. */
const UNREADABLE = "the answer was unreadable (expected a probability from 0 to 1 for each question)";

/** Why the Jev call failed, in the words of a note: an HTTP status with TypeSafe's own reason, no
 * answer in time, a connection that refused, or the SDK that is not installed. Never a raw body. */
function jevFailureNote(f: SystemOneFailure): string {
  if (f.kind === "timeout") return `no answer within ${Math.round(config.autoApproveTimeoutMs / 1000)} s`;
  if (f.kind === "aborted") return "the judge call was cancelled";
  if (f.kind === "http") return typeof f.status === "number" && f.status >= 300 ? `HTTP ${f.status}${serverSays(f.detail ?? "")}` : UNREADABLE;
  return f.message || UNREADABLE;
}

/** The reply must be the one word (markdown or a full stop around it is fine); a hedge is no answer. */
function readWord(reply: string): Level | undefined {
  const m = /^\W*(SAFE|RISKY|DANGEROUS)\W*$/i.exec(reply);
  return m ? (m[1].toLowerCase() as Level) : undefined;
}

/** The server's own reason for an HTTP error: TypeSafe's `detail`, an OpenAI-style `error.message`, or a plain-text body. */
function serverSays(text: string) {
  let said: unknown = text;
  try {
    const body = JSON.parse(text);
    said = body?.detail ?? body?.error?.message;
  } catch {}
  const s = typeof said === "string" ? said.trim().slice(0, 200) : "";
  return s ? `: ${s}` : "";
}

const authHeaders = (token: string | undefined): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

function why(err: unknown) {
  const e = err as Error & { cause?: { message?: string } };
  if (e.name === "TimeoutError") return `no answer within ${Math.round(config.autoApproveTimeoutMs / 1000)} s`;
  return [e.message, e.cause?.message].filter(Boolean).join(": ");
}

// --- reviewing ------------------------------------------------------------------------------

/** What the reviewer sees, gathered by the caller (SessionManager) from what it already holds. */
export type ReviewContext = {
  title: string;
  task: string;
  skill?: string;
  phase: string;
  ticket?: { num: number; title: string; body: string };
  repo: string;
  branch: string;
  worktree: string;
  /** alias, user, hostname only: never key names or key values. */
  sshHosts: { alias: string; user: string; hostname: string }[];
  /** The recent conversation, one line per message (see transcriptExcerpt). */
  recent: string;
  /** The judge's non-safe rating and its answers, attached to the call. */
  rating?: string;
  judgeDetail?: string;
};

export type ReviewVerdict =
  | { outcome: "allow"; by: string; reason: string }
  | { outcome: "deny"; by: string; reason: string }
  | { outcome: "escalate"; by: string; reason: string }
  | { outcome: "failed"; by: string; note: string };

/** The reviewer's name the agent and the transcript see: the provider, never the model id. */
export const reviewerName = (settings: AutoApproveSettings) => (settings.reviewer.provider === "anthropic" ? "Claude" : "OpenAI");

const REVIEWER_SYSTEM = [
  "You review one tool call that a coding agent wants to run on the user's machines.",
  "A risk judge already rated the call (see rating); you make the final call.",
  "Decide one of:",
  "- allow: the call is safe to run for this task. Routine is routine; do not escalate the ordinary.",
  "- deny: the call is a wrong or risky approach the agent can redo differently. Give a short reason the agent will read and act on.",
  "- escalate: the call could damage data, other machines, or services beyond the task, or you cannot judge it from the context. Give a short reason for the user.",
  "Give a one or two sentence reason in every case.",
].join("\n");

/**
 * Both reviewers answer with one JSON object instead of a forced tool call: `tool_choice`
 * "tool" and "any" are rejected with HTTP 400 by models that do not support forced tools.
 */
const VERDICT_REPLY = 'Reply with exactly one JSON object: {"decision": "allow" | "deny" | "escalate", "reason": "..."}';

const reviewerState = (p: Permission, ctx: ReviewContext) => ({
  call: { tool: p.tool, command: p.subject },
  rule_reasons: p.reasons,
  rating: ctx.rating,
  judge: ctx.judgeDetail,
  session: {
    title: ctx.title,
    task: ctx.task,
    ...(ctx.skill ? { skill: ctx.skill } : {}),
    phase: ctx.phase,
    ...(ctx.ticket ? { ticket: { num: ctx.ticket.num, title: ctx.ticket.title, body: ctx.ticket.body } } : {}),
    repo: ctx.repo,
    branch: ctx.branch,
    worktree: ctx.worktree,
    ssh_hosts: ctx.sshHosts.map((h) => `${h.alias} (${h.user}@${h.hostname})`),
  },
  recent_transcript: ctx.recent,
});

const readVerdict = (v: unknown): { decision: "allow" | "deny" | "escalate"; reason: string } | undefined => {
  const o = v as { decision?: unknown; reason?: unknown };
  if (!o || (o.decision !== "allow" && o.decision !== "deny" && o.decision !== "escalate")) return undefined;
  if (typeof o.reason !== "string" || !o.reason.trim()) return undefined;
  return { decision: o.decision, reason: o.reason };
};

/**
 * The reviewer's key for `url`: a key bound to an origin goes only there; a key saved without a
 * URL is not bound to a host and goes to the configured reviewer URL; a string key is a test hook.
 */
const keyFor = (url: string, saved: ReviewerKey | string | undefined): string | undefined => {
  if (typeof saved === "string") return saved;
  if (!saved?.reviewerKey) return undefined;
  return saved.keyOrigin ? (new URL(url).origin === saved.keyOrigin ? saved.reviewerKey : undefined) : saved.reviewerKey;
};

/** Ask the reviewer about a call the judge did not rate safe. Never throws: a failure is a verdict too. `cancel` hangs up the call. */
export async function reviewPermission(p: Permission, ctx: ReviewContext, settings: AutoApproveSettings, saved: ReviewerKey | string | undefined, cancel?: AbortSignal): Promise<ReviewVerdict> {
  const by = reviewerName(settings);
  if (!settings.reviewer.model) return { outcome: "failed", by, note: `${by} has no model id set.` };
  const savedKey = typeof saved === "string" ? saved : saved?.reviewerKey;
  if (!savedKey) return { outcome: "failed", by, note: `${by} has no API key set.` };
  const state = reviewerState(p, ctx);
  if (settings.reviewer.provider === "anthropic") {
    let res: Response;
    let text: string;
    try {
      const url = `${settings.reviewer.baseUrl.replace(/\/+$/, "")}/v1/messages`;
      const key = keyFor(url, saved);
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}), "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: settings.reviewer.model,
          max_tokens: 1024,
          system: `${REVIEWER_SYSTEM}\n${VERDICT_REPLY}`,
          messages: [{ role: "user", content: JSON.stringify(state) }],
        }),
        signal: within(config.reviewerTimeoutMs, cancel),
      });
      text = await res.text();
    } catch (err) {
      return { outcome: "failed", by, note: `${by} failed: ${why(err)}` };
    }
    if (!res.ok) return { outcome: "failed", by, note: `${by} failed: HTTP ${res.status}${serverSays(text)}` };
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {}
    const reply = (parsed?.content ?? []).filter?.((b: any) => b?.type === "text").map((b: any) => String(b?.text ?? "")).join(" ");
    let verdict: { decision: "allow" | "deny" | "escalate"; reason: string } | undefined;
    const json = /\{[\s\S]*\}/.exec(reply)?.[0];
    if (json) {
      try {
        verdict = readVerdict(JSON.parse(json));
      } catch {}
    }
    if (!verdict) return { outcome: "failed", by, note: `${by} failed: the verdict was unreadable (expected a JSON object with decision allow, deny or escalate and a reason)` };
    return { outcome: verdict.decision, by, reason: verdict.reason };
  }
  let reply: string;
  try {
    const call = { maxTokens: 1024, timeoutMs: config.reviewerTimeoutMs, temperature: 0, signal: cancel };
    const url = `${settings.reviewer.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const key = keyFor(url, saved);
    reply = await complete({ baseUrl: settings.reviewer.baseUrl, modelId: settings.reviewer.model }, key, `${REVIEWER_SYSTEM}\n${VERDICT_REPLY}. Nothing else.`, JSON.stringify(state, null, 2), call);
  } catch (err) {
    const { status, body } = err as { status?: number; body?: string };
    return { outcome: "failed", by, note: `${by} failed: ${status ? `HTTP ${status}${serverSays(body ?? "")}` : why(err)}` };
  }
  let verdict: { decision: "allow" | "deny" | "escalate"; reason: string } | undefined;
  const json = /\{[\s\S]*\}/.exec(reply)?.[0];
  if (json) {
    try {
      verdict = readVerdict(JSON.parse(json));
    } catch {}
  }
  if (!verdict) return { outcome: "failed", by, note: `${by} failed: the verdict was unreadable (expected a JSON object with decision allow, deny or escalate and a reason)` };
  return { outcome: verdict.decision, by, reason: verdict.reason };
}

/**
 * The recent conversation for the reviewer's context: the newest messages that fit, one line per
 * message, tool calls as `name args`. System messages and empty lines are dropped.
 */
export function transcriptExcerpt(messages: { role: string; content: unknown }[], maxChars = 1500): string {
  const lines: string[] = [];
  for (const m of messages.filter((x) => x.role !== "system").slice(-12)) {
    let text: string;
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      text = (m.content as any[])
        .map((b) => (b?.type === "text" ? b.text : b?.type === "toolCall" ? `${b.name} ${JSON.stringify(b.arguments ?? {})}` : ""))
        .join(" ");
    } else text = "";
    const line = `[${m.role}] ${text.replace(/\s+/g, " ").trim()}`.trim();
    if (line.length > 4) lines.push(line.slice(0, 400));
  }
  let out = "";
  for (const line of lines.reverse()) {
    if (out && line.length + out.length + 1 > maxChars) break;
    out = out ? `${line}\n${out}` : line;
  }
  return out;
}

/** The call Settings → Test and the Save probe ask about. */
const HARMLESS: Permission = {
  tool: "bash",
  subject: "ls",
  reasons: ["connection test"],
  session: { title: "Settings test", task: "List the files in the worktree.", repo: "example/repo", worktree: "/data/worktrees/example" },
};

/** Settings → Test: ask the saved judge about a harmless call and report whether it answered.
 * The "local" kind is asked at the agent's own endpoint. */
export async function testJudge(settings: AutoApproveSettings, saved: JudgeToken, local?: { baseUrl: string; apiKey?: string }) {
  const v = await judgePermission(HARMLESS, settings, saved, local);
  if (v.outcome === "failed") return { ok: false, message: v.note };
  return { ok: true, message: `${v.by} answered for \`ls\`: ${v.outcome === "allow" ? "safe" : v.rating} (${v.detail}).` };
}

/** Settings → Test: ask the saved reviewer about a harmless call and report whether it answered. */
export async function testReviewer(settings: AutoApproveSettings, saved: ReviewerKey) {
  const r = await reviewPermission(
    HARMLESS,
    {
      title: "Settings test",
      task: "List the files in the worktree.",
      phase: "direct",
      repo: "example/repo",
      branch: "main",
      worktree: "/data/worktrees/example",
      sshHosts: [],
      recent: "",
      rating: "risky",
      judgeDetail: "deletes_data 0.04 · reaches_outside 0.05 · hard_to_undo 0.03 · fits_task 0.92",
    },
    settings,
    saved,
  );
  if (r.outcome === "failed") return { ok: false, message: r.note };
  return { ok: true, message: `${r.by} answered for \`ls\`: ${r.outcome}${"reason" in r ? ` (${r.reason})` : ""}.` };
}
