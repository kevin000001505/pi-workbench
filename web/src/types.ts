import { waitsOnUser } from "../../shared/pending.ts";
import type { AttachPoint } from "../../shared/attach.ts";

export type SessionStatus = "stopped" | "starting" | "running" | "waiting" | "idle" | "error";

export type UiRequest = {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  kind: "permission" | "decision" | "generic";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  tool?: string;
  subject?: string;
  reasons?: string[];
  /** permission under auto-approve: the risk judge's rating, then why it still waits for the user. */
  judge?: { state: "judging" | "waiting" | "failed"; by: string; rating?: string; note?: string };
  /** permission under auto-approve: the reviewer's pass over a call the judge did not rate safe. */
  review?: { state: "reviewing" | "escalated" | "failed"; by?: string; note?: string };
  /** permission under auto-approve: compatibility shape used by newer cards/tests. */
  reviewer?: { state: "reviewing" | "waiting" | "failed"; by: string; note?: string };
  createdAt: number;
};

/** The session's requests that wait on the user (see shared/pending.ts). */
export const waitingOn = (s: { pending: UiRequest[] }) => s.pending.filter(waitsOnUser);

export type AutoApproveSettings = {
  enabled: boolean;
  /** `baseUrl` and `model` are overrides: empty means TypeSafe's hosted API and `jev-latest`, so the
   * Jev judge needs only an API key. See `JEV_DEFAULT_BASE_URL` / `JEV_DEFAULT_MODEL` below. */
  judge: { kind: JudgeKind; baseUrl: string; model: string; protocol: JudgeProtocol; yesAbove: number; noBelow: number };
  reviewer: ReviewerSettings;
  /** Whether the write-only keys are set (their values never come back), and the judge host it is bound to. */
  keys: { judgeToken: boolean; tokenOrigin?: string; reviewerKey: boolean; reviewerKeyOrigin?: string };
};

/** The frontier reviewer for the calls the judge does not rate safe. */
export type ReviewerProvider = "anthropic" | "openai";
export type ReviewerSettings = { provider: ReviewerProvider; model: string; baseUrl: string };

/** The public APIs a base URL defaults to, per provider. */
export const REVIEWER_DEFAULT_URL: Record<ReviewerProvider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
};

/** What the judge URL speaks, read from its model list: TypeSafe System One or OpenAI-compatible chat. */
export type JudgeProtocol = "systemone" | "openai";
export type JudgeModels = { protocol: JudgeProtocol; models: string[] };

/** Which risk judge: the Jev API, or a local model on the agent's own endpoint. */
export type JudgeKind = "jev" | "local";

/** What an empty judge URL and an empty judge model mean: TypeSafe's hosted System One API and the
 * model its docs name. The same two values the server's `autoapprove.ts` keeps; here they are the
 * placeholders the Advanced fields show, so the form states what it will use when they stay empty. */
export const JEV_DEFAULT_BASE_URL = "https://api.typesafe.ai";
export const JEV_DEFAULT_MODEL = "jev-latest";

export type SessionSummary = {
  id: string;
  repoId: string;
  title: string;
  branch: string;
  baseBranch: string;
  status: SessionStatus;
  activity: string;
  pending: UiRequest[];
  heldPrompt: string | null;
  setupRunning: boolean;
  contextTokens: number;
  contextWindow: number;
  prNumber: number | null;
  prUrl: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  mode: "pipeline" | "direct";
  phase: Phase;
  attention: string | null;
  grillSummary: string | null;
  spec: string | null;
  specRef: string | null;
  /** finish_review's note from the last review run. */
  reviewNote: string | null;
  doneAt: number | null;
  issueRef: string | null;
  /** The ticket Solve one ticket runs now; null for a card running every ticket (Solve all) or none. */
  soloTicket: number | null;
  /** The session's own auto-approve setting, and whether auto-approve is in effect for it now. */
  autoApprove: AutoApproveMode;
  autoApproveActive: boolean;
  /** Whether the session loads the TypeSafe skill, and whether that skill is missing from this install. */
  typesafeSkill: boolean;
  typesafeSkillMissing: boolean;
  tickets: Ticket[];
  activeRun: string;
  runs: { id: string; label: string }[];
};

/** A session's auto-approve: follow the global switch in Settings, or override it. */
export type AutoApproveMode = "inherit" | "on" | "off";

export type Phase = "setup" | "grill" | "spec" | "tickets" | "ready" | "implement" | "review" | "retro" | "pr" | "done" | "direct";

export type Ticket = {
  num: number;
  title: string;
  body: string;
  blockedBy: number[];
  trackerRef: string | null;
  status: "ready" | "running" | "done" | "blocked";
  note: string | null;
  runId: string | null;
  /** The rescue of a ticket the stop rule stopped. */
  rescueState: "diagnosing" | "fixing" | "rescued" | "failed" | null;
  rescueRunId: string | null;
  fixRunId: string | null;
  /** The library ids of the skills this ticket's runs must load (its Ticket skill tags); empty when it carries none. */
  skills: string[];
  /** Those tags as the names the user reads, in the ticket's own order; empty with no tags. */
  skillTags: string[];
};

export type RepoSetupState = "set_up" | "not_set_up" | "in_progress";
export type Repo = { id: string; owner: string; name: string; defaultBranch: string; private: boolean; setup: RepoSetupState };

export type GhRepo = {
  id: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  pushedAt: string | null;
};

export type GhIssueSummary = { number: number; title: string; labels: string[]; updatedAt: string; htmlUrl: string; subIssueTotal?: number };
export type GhIssueDetail = GhIssueSummary & { body: string | null; assignees: string[] };
export type GhIssueComment = { id: number; author: string; body: string | null; createdAt: string };
/** The issue-detail route response: the detail plus up to 100 comments. */
export type GhIssueWithComments = GhIssueDetail & { comments: GhIssueComment[] };
/** A spec issue and its open ticket sub-issues, from the /tickets endpoint of the detail route. */
export type GhTicketSeed = {
  spec: { number: number; title: string; body: string | null; htmlUrl: string };
  subIssues: { number: number; title: string; body: string | null; url: string; blockedBy: number[] }[];
};

/** The spec and its open ticket sub-issues, from GET /api/repos/:owner/:name/issues/:number/tickets. */
export type UnclaimedSpecTickets = {
  spec: { number: number; title: string; url: string };
  subIssues: { number: number; title: string; url: string; blockedBy: number[] }[];
};

export type Skill = {
  name: string;
  description: string;
  /** "global": an image skill, "repo": a repo skill, "installed": a skill library install,
   * "optional": the built-in skill only the sessions that pick it load (the TypeSafe skill). */
  source: "global" | "repo" | "installed" | "optional";
  manualOnly: boolean;
};

/** One installed skill: a SKILL.md a Skill source brought (GET /api/skill-sources). */
export type InstalledSkill = {
  id: string;
  sourceId: string;
  name: string;
  description: string;
  /** The server's directory for it; the page never shows it. */
  dir: string;
  files: string[];
  /** The on/off switch: an off skill reaches no run, and its attach points stay as they are. */
  enabled: boolean;
  /** The pipeline places it is attached to, in the pipeline's order (shared/attach.ts). */
  attach: AttachPoint[];
};

/** A Skill source the user added with Add skill: what it was cloned from, and what it installed. */
export type SkillSource = {
  id: string;
  url: string;
  ref: string | null;
  subpath: string | null;
  /** The commit the clone pinned: what every run of this source loads. */
  commit: string;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
  /** Why the last Update of this source failed, or null when nothing is failing (issue #122). */
  lastError: string | null;
  skills: InstalledSkill[];
};

export type ModelSettings = {
  baseUrl: string;
  modelId: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  thinkingFormat: string;
};

export type ApprovalRule = { id: string; tool: string; pattern: string; label: string; enabled: boolean };
export type ApprovalSettings = { rules: ApprovalRule[]; outsideWorktree: boolean };

/** The stop-rule limits for runs in the implement phase: time limit, repeat limit, tool-call limit. */
export type PipelineSettings = { timeLimitMinutes: number; repeatLimit: number; toolCallLimit: number };

export type SecretMeta = { scope: string; name: string; updatedAt: number };

export type SshKeyMeta = { name: string; updatedAt: number };
export type SshHost = { alias: string; user: string; hostname: string; port?: number; keyName: string };
export type SshHostView = SshHost & { keyMissing: boolean };
export type SshView = { keys: SshKeyMeta[]; hosts: SshHostView[] };

export type Changes = {
  log: string;
  committed: string;
  uncommitted: string;
  dirty: boolean;
  changedFiles: number;
  ahead: number;
};

export type PrDraft = Changes & { title: string; body: string; drafted: boolean; error: string | null };

export type PrStatus = {
  state: string;
  draft: boolean;
  mergeableState: string;
  url: string;
  comments: number;
  checks: { total: number; pending: number; failed: number; passed: number };
};

export type ProbeResult = {
  ok: boolean;
  models: string[];
  checks: { name: string; url: string; ok: boolean; status?: number; contentType?: string; excerpt?: string; hint?: string; ms: number }[];
};

/** The server's note after a resolved merge conflict; shared/board.ts builds and matches it. */
export { isResolvedNote } from "../../shared/board.ts";
